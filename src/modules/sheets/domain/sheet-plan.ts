import { createHash } from "node:crypto";

import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

// Google Sheets stores numeric cells as doubles; writes need a tighter bound than PostgreSQL bigint.
export const MAX_SHEET_WRITE_CENTS = 99_999_999_999_999n;

export type SheetCell = {
  formattedValue?: string;
  userEnteredValue?: {
    formulaValue?: string;
    numberValue?: number;
    stringValue?: string;
  };
  dataValidation?: unknown;
};

export type SheetGrid = {
  sheetId: number;
  title: string;
  rows: SheetCell[][];
};

export const SHEET_COLUMNS = [
  { key: "salario", label: "Salário", column: 2, kind: "income" },
  { key: "ganhos-extras", label: "Ganhos Extras", column: 3, kind: "income" },
  { key: "cartao", label: "Cartão", column: 4, kind: "expense" },
  { key: "agua", label: "Água", column: 5, kind: "expense" },
  { key: "luz", label: "Luz", column: 6, kind: "expense" },
  { key: "internet", label: "Internet", column: 7, kind: "expense" },
  { key: "doacoes", label: "Doações", column: 8, kind: "expense" },
  { key: "tv", label: "TV", column: 9, kind: "expense" },
  { key: "outros", label: "Outros", column: 10, kind: "expense" },
  { key: "parcela-veiculo", label: "Parcela do veículo", column: 11, kind: "expense" },
] as const;

type SheetColumn = (typeof SHEET_COLUMNS)[number];

export type SheetPlanCell = {
  key: SheetColumn["key"];
  label: string;
  kind: SheetColumn["kind"];
  categoryId: SheetColumn["key"];
  cell: string;
  amountCents: bigint;
  writable: boolean;
};

export type SheetMonth = {
  month: string;
  row: number;
  cells: SheetPlanCell[];
  incomeCents: bigint;
  expenseCents: bigint;
  fingerprint: string;
};

const HEADERS = [
  "Meses",
  ...SHEET_COLUMNS.map(({ label }) => label),
  "Total de Gastos",
  "Saldo do Mês",
];

const MONTHS = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

function normalizeLabel(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").trim()
    .replace(/\s+/gu, " ").toLocaleLowerCase("pt-BR");
}

function address(column: number, row: number): string {
  return `${String.fromCharCode(64 + column)}${row}`;
}

function textAt(cell: SheetCell | undefined, coordinate: string): string {
  const entered = cell?.userEnteredValue;
  const value = cell?.formattedValue ?? entered?.stringValue;
  if (typeof value !== "string" || entered?.formulaValue !== undefined
      || entered?.numberValue !== undefined) {
    throw new DomainError("invalid_sheet_layout", `Confira o texto da célula ${coordinate}.`);
  }
  return normalizeLabel(value);
}

function moneyAt(
  cell: SheetCell | undefined,
  coordinate: string,
  allowNegative = false,
): bigint {
  const entered = cell?.userEnteredValue;
  const numeric = typeof entered?.numberValue === "number"
    && Number.isFinite(entered.numberValue);
  const formula = typeof entered?.formulaValue === "string"
    && entered.formulaValue.trim().startsWith("=");
  const enteredTypes = [entered?.numberValue, entered?.formulaValue, entered?.stringValue]
    .filter((value) => value !== undefined).length;
  // The provider's floating-point number is only a type marker. Money comes
  // exclusively from the exact, cached pt-BR display with explicit centavos.
  if ((!numeric && !formula) || enteredTypes !== 1
      || entered?.stringValue !== undefined || typeof cell?.formattedValue !== "string") {
    throw new DomainError("invalid_sheet_money", `A célula ${coordinate} precisa de um valor numérico em reais com centavos.`);
  }
  const displayed = cell.formattedValue.replace(/[\u00a0\u202f]/gu, " ").trim();
  const matched = /^(-)?(?:R\$\s*)?(-)?((?:0|[1-9]\d*|[1-9]\d{0,2}(?:\.\d{3})+)),(\d{2})$/u.exec(displayed);
  if (!matched || (matched[1] && matched[2])) {
    throw new DomainError("invalid_sheet_money", `Confira o valor em reais e centavos da célula ${coordinate}.`);
  }
  const negative = Boolean(matched[1] || matched[2]);
  if (negative && !allowNegative) {
    throw new DomainError("invalid_sheet_money", `A célula ${coordinate} não aceita valor negativo.`);
  }
  const absolute = BigInt(matched[3]!.replace(/\./gu, "")) * 100n + BigInt(matched[4]!);
  if (absolute > MAX_CENTS) {
    throw new DomainError("sheet_money_out_of_range", `O valor da célula ${coordinate} ultrapassa o limite aceito.`);
  }
  return negative ? -absolute : absolute;
}

export function parseSheetPlan(grid: SheetGrid, year: number): SheetMonth[] {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new DomainError("invalid_sheet_year", "Informe um ano entre 2000 e 2100.");
  }
  if (!Number.isInteger(grid.sheetId) || grid.sheetId < 0 || !grid.title.trim()
      || !Array.isArray(grid.rows) || grid.rows.length < 13) {
    throw new DomainError("invalid_sheet_layout", "A aba precisa conter o cabeçalho e os doze meses.");
  }
  const headers = HEADERS.map((expected, index) => {
    const actual = textAt(grid.rows[0]?.[index], address(index + 1, 1));
    if (actual !== normalizeLabel(expected)) {
      throw new DomainError("invalid_sheet_layout", `Confira o cabeçalho ${address(index + 1, 1)}: ${expected}.`);
    }
    return actual;
  });

  const seen = new Set<string>();
  return MONTHS.map((expectedMonth, index) => {
    const row = index + 2;
    const source = grid.rows[row - 1];
    const label = textAt(source?.[0], `A${row}`);
    if (seen.has(label) || label !== normalizeLabel(expectedMonth)) {
      throw new DomainError("invalid_sheet_layout", `Confira o mês da célula A${row}; os doze meses devem aparecer uma vez, em ordem.`);
    }
    seen.add(label);
    const month = `${year}-${String(index + 1).padStart(2, "0")}`;
    const cells: SheetPlanCell[] = SHEET_COLUMNS.map((column) => {
      const coordinate = address(column.column, row);
      const cell = source?.[column.column - 1];
      const amountCents = moneyAt(cell, coordinate);
      return {
        key: column.key,
        label: column.label,
        kind: column.kind,
        categoryId: column.key,
        cell: coordinate,
        amountCents,
        writable: cell?.userEnteredValue?.formulaValue === undefined
          && cell?.dataValidation === undefined,
      };
    });
    const incomeCents = cells.filter(({ kind }) => kind === "income")
      .reduce((total, cell) => total + cell.amountCents, 0n);
    const expenseCents = cells.filter(({ kind }) => kind === "expense")
      .reduce((total, cell) => total + cell.amountCents, 0n);
    const cachedExpense = moneyAt(source?.[11], `L${row}`);
    const cachedBalance = moneyAt(source?.[12], `M${row}`, true);
    if (cachedExpense !== expenseCents || cachedBalance !== incomeCents - expenseCents) {
      throw new DomainError("sheet_totals_mismatch", `Os totais das células L${row}/M${row} divergem dos valores do mês.`);
    }
    const fingerprint = createHash("sha256").update(JSON.stringify({
      sheetId: grid.sheetId,
      headers,
      month,
      row,
      cells: cells.map(({ cell, amountCents, writable }) => ({
        cell, amountCents: amountCents.toString(), writable,
      })),
    })).digest("hex");
    return { month, row, cells, incomeCents, expenseCents, fingerprint };
  });
}

export function mergeSheetCell(
  base: string | null,
  local: string,
  remote: string,
): "same" | "pull" | "push" | "conflict" {
  if (local === remote) return "same";
  if (base === null) return "conflict";
  if (local === base) return "pull";
  if (remote === base) return "push";
  return "conflict";
}
