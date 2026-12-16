import { describe, expect, it } from "vitest";

import {
  mergeSheetCell,
  parseSheetPlan,
  SHEET_COLUMNS,
  type SheetCell,
  type SheetGrid,
} from "@/modules/sheets/domain/sheet-plan";
import { formatMoney } from "@/shared/money/money";

const months = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

function text(value: string): SheetCell {
  return { formattedValue: value, userEnteredValue: { stringValue: value } };
}

function money(cents: bigint, formula?: string): SheetCell {
  return {
    formattedValue: formatMoney(cents),
    // This is deliberately unrelated to the value: floating point is not the
    // financial source, and cannot preserve values above 2^53 centavos.
    userEnteredValue: formula ? { formulaValue: formula } : { numberValue: 0 },
  };
}

function fixture(): SheetGrid {
  return {
    sheetId: 7,
    title: "Planejamento fictício",
    rows: [
      ["Meses", ...SHEET_COLUMNS.map(({ label }) => label), "Total de Gastos", "Saldo do Mês"].map(text),
      ...months.map((month, index) => [
        text(month),
        money(500_000n), money(10_000n),
        ...Array.from({ length: 8 }, () => money(1_000n)),
        money(8_000n, `=SUM(D${index + 2}:K${index + 2})`),
        money(502_000n, `=B${index + 2}+C${index + 2}-L${index + 2}`),
      ]),
      [text("Total anual"), text("Esta linha não deve ser importada")],
    ],
  };
}

function setCell(grid: SheetGrid, row: number, column: number, cell: SheetCell) {
  grid.rows[row - 1]![column - 1] = cell;
}

describe("parseSheetPlan", () => {
  it("mapeia os doze meses e dez categorias sem importar os totais como lançamentos", () => {
    const parsed = parseSheetPlan(fixture(), 2027);

    expect(parsed).toHaveLength(12);
    expect(parsed[0]).toMatchObject({
      month: "2027-01", row: 2, incomeCents: 510_000n, expenseCents: 8_000n,
    });
    expect(parsed[11]).toMatchObject({ month: "2027-12", row: 13 });
    expect(parsed[0]!.cells).toHaveLength(10);
    expect(parsed[0]!.cells[0]).toEqual({
      key: "salario", label: "Salário", kind: "income", categoryId: "salario",
      cell: "B2", amountCents: 500_000n, writable: true,
    });
    expect(parsed[11]!.cells[9]).toMatchObject({
      key: "parcela-veiculo", kind: "expense", categoryId: "parcela-veiculo", cell: "K13",
    });
  });

  it("preserva centavos acima de 2^53 e aceita saldo negativo sem ponto flutuante", () => {
    const grid = fixture();
    setCell(grid, 2, 2, money(9_007_199_254_740_993n));
    setCell(grid, 2, 3, money(0n));
    setCell(grid, 2, 4, money(9_007_199_254_740_995n));
    for (let column = 5; column <= 11; column++) setCell(grid, 2, column, money(0n));
    setCell(grid, 2, 12, money(9_007_199_254_740_995n, "=SUM(D2:K2)"));
    setCell(grid, 2, 13, money(-2n, "=B2+C2-L2"));

    expect(parseSheetPlan(grid, 2027)[0]).toMatchObject({
      incomeCents: 9_007_199_254_740_993n,
      expenseCents: 9_007_199_254_740_995n,
    });
  });

  it("normaliza acentos, maiúsculas e espaços sem mudar a impressão digital", () => {
    const grid = fixture();
    const original = parseSheetPlan(grid, 2027);
    grid.rows[0] = grid.rows[0]!.map((cell) => text(
      ` ${cell.formattedValue!.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase()} `,
    ));
    setCell(grid, 4, 1, text(" MARCO "));
    expect(parseSheetPlan(grid, 2027).map(({ fingerprint }) => fingerprint))
      .toEqual(original.map(({ fingerprint }) => fingerprint));
  });

  it("lê fórmulas de entrada pelo cache e as mantém somente leitura", () => {
    const grid = fixture();
    setCell(grid, 2, 2, money(500_000n, "=SUM(OutraAba!B2:B3)"));
    const cell = parseSheetPlan(grid, 2027)[0]!.cells[0];
    expect(cell).toMatchObject({ amountCents: 500_000n, writable: false });
  });

  it("torna células com validação somente leitura", () => {
    const grid = fixture();
    setCell(grid, 2, 4, { ...money(1_000n), dataValidation: { condition: { type: "ONE_OF_LIST" } } });
    expect(parseSheetPlan(grid, 2027)[0]!.cells[2]!.writable).toBe(false);
  });

  it("não executa nem exige texto específico das fórmulas de total", () => {
    const grid = fixture();
    setCell(grid, 2, 12, money(8_000n, "=SOMA(D2:K2)"));
    setCell(grid, 2, 13, money(502_000n, "=SUM(B2:C2)-L2"));
    expect(parseSheetPlan(grid, 2027)[0]!.expenseCents).toBe(8_000n);
  });

  it("aceita totais numéricos com cache e nunca os expõe como células graváveis", () => {
    const grid = fixture();
    setCell(grid, 2, 12, money(8_000n));
    setCell(grid, 2, 13, money(502_000n));
    expect(parseSheetPlan(grid, 2027)[0]!.cells.every(({ cell }) => !/^[LM]/u.test(cell))).toBe(true);
  });

  it("aceita valores zero, espaço não separável e valores sem prefixo monetário", () => {
    const grid = fixture();
    setCell(grid, 2, 2, { formattedValue: "5.000,00", userEnteredValue: { numberValue: 5000 } });
    setCell(grid, 2, 3, { formattedValue: "R$\u202f100,00", userEnteredValue: { numberValue: 100 } });
    setCell(grid, 2, 4, money(0n));
    setCell(grid, 2, 12, money(7_000n));
    setCell(grid, 2, 13, money(503_000n));
    expect(parseSheetPlan(grid, 2027)[0]!.cells[2]!.amountCents).toBe(0n);
  });

  it("ignora a linha anual mesmo quando contém erros e fórmulas", () => {
    const grid = fixture();
    grid.rows[13] = [text("Total anual"), { formattedValue: "#REF!", userEnteredValue: { formulaValue: "=B14" } }];
    expect(parseSheetPlan(grid, 2027)).toHaveLength(12);
  });

  it("gera hash SHA256 estável e muda somente o mês cujo valor foi alterado", () => {
    const grid = fixture();
    const before = parseSheetPlan(grid, 2027);
    expect(before[0]!.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(parseSheetPlan(grid, 2027)).toEqual(before);
    setCell(grid, 2, 2, money(500_001n));
    setCell(grid, 2, 13, money(502_001n));
    const after = parseSheetPlan(grid, 2027);
    expect(after[0]!.fingerprint).not.toBe(before[0]!.fingerprint);
    expect(after[1]!.fingerprint).toBe(before[1]!.fingerprint);
  });

  it("inclui aba, ano e capacidade de escrita na impressão digital", () => {
    const grid = fixture();
    const before = parseSheetPlan(grid, 2027)[0]!.fingerprint;
    expect(parseSheetPlan(grid, 2028)[0]!.fingerprint).not.toBe(before);
    grid.sheetId = 8;
    expect(parseSheetPlan(grid, 2027)[0]!.fingerprint).not.toBe(before);
    grid.sheetId = 7;
    setCell(grid, 2, 2, { ...money(500_000n), dataValidation: {} });
    expect(parseSheetPlan(grid, 2027)[0]!.fingerprint).not.toBe(before);
  });

  it.each([1999, 2101, 2027.5, Number.NaN, Number.POSITIVE_INFINITY])("recusa o ano inválido %s", (year) => {
    expect(() => parseSheetPlan(fixture(), year)).toThrow(expect.objectContaining({ code: "invalid_sheet_year" }));
  });

  it.each([2000, 2100])("aceita o ano limite %s", (year) => {
    expect(parseSheetPlan(fixture(), year)[0]!.month).toBe(`${year}-01`);
  });

  it("recusa cabeçalho movido e categorias desconhecidas", () => {
    const grid = fixture();
    [grid.rows[0]![1], grid.rows[0]![2]] = [grid.rows[0]![2]!, grid.rows[0]![1]!];
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_layout" }));
    grid.rows[0]![1] = text("Outra receita");
    expect(() => parseSheetPlan(grid, 2027)).toThrow();
  });

  it.each(["Janeiro", "", "13", "Fev"])('recusa mês duplicado, ausente ou abreviado: "%s"', (label) => {
    const grid = fixture();
    setCell(grid, 3, 1, text(label));
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_layout" }));
  });

  it("recusa uma linha mensal ausente", () => {
    const grid = fixture();
    grid.rows = grid.rows.slice(0, 12);
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_layout" }));
  });

  it.each(["#REF!", "#DIV/0!", "", "R$ 1.00,00", "1e3", "R$ 10,001", "R$ 10", "10.00", "R$ 01,00"])(
    'recusa dinheiro malformado ou erro de cálculo: "%s"', (formattedValue) => {
      const grid = fixture();
      setCell(grid, 2, 4, { formattedValue, userEnteredValue: { numberValue: 10 } });
      expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_money" }));
    },
  );

  it.each([2, 4, 11])("recusa entrada ou despesa negativa na coluna %s", (column) => {
    const grid = fixture();
    setCell(grid, 2, column, money(-1n));
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_money" }));
  });

  it.each<SheetCell>([
    {},
    { userEnteredValue: { numberValue: 10 } },
    { formattedValue: "R$ 10,00" },
    { formattedValue: "R$ 10,00", userEnteredValue: { stringValue: "10" } },
    { formattedValue: "R$ 10,00", userEnteredValue: { numberValue: Number.NaN } },
    { formattedValue: "R$ 10,00", userEnteredValue: { formulaValue: "" } },
    { formattedValue: "R$ 10,00", userEnteredValue: { formulaValue: "=1", numberValue: 10 } },
    { formattedValue: "R$ 10,00", userEnteredValue: { formulaValue: "", numberValue: 10 } },
  ])("falha fechado quando falta célula, cache ou tipo numérico: %o", (cell) => {
    const grid = fixture();
    setCell(grid, 2, 4, cell);
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_money" }));
  });

  it("recusa uma célula realmente ausente, sem convertê-la em zero", () => {
    const grid = fixture();
    delete grid.rows[1]![3];
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_money" }));
  });

  it("recusa valor acima da capacidade de armazenamento", () => {
    const grid = fixture();
    setCell(grid, 2, 2, money(9_223_372_036_854_775_808n));
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "sheet_money_out_of_range" }));
  });

  it.each([12, 13])("recusa divergência de um centavo no total da coluna %s", (column) => {
    const grid = fixture();
    setCell(grid, 2, column, money(column === 12 ? 8_001n : 502_001n));
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "sheet_totals_mismatch" }));
  });

  it("recusa total de fórmula sem cache em vez de executar a fórmula", () => {
    const grid = fixture();
    setCell(grid, 2, 12, { userEnteredValue: { formulaValue: "=SUM(D2:K2)" } });
    expect(() => parseSheetPlan(grid, 2027)).toThrow(expect.objectContaining({ code: "invalid_sheet_money" }));
  });
});

describe("mergeSheetCell", () => {
  it.each([
    ["100", "100", "100", "same"],
    ["100", "120", "120", "same"],
    ["100", "100", "120", "pull"],
    ["100", "120", "100", "push"],
    ["100", "120", "130", "conflict"],
    [null, "100", "100", "same"],
    [null, "100", "120", "conflict"],
    ["9007199254740993", "9007199254740993", "9007199254740994", "pull"],
  ] as const)("concilia base %s, local %s e remoto %s como %s", (base, local, remote, expected) => {
    expect(mergeSheetCell(base, local, remote)).toBe(expected);
  });
});
