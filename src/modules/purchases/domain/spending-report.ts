import type { SheetStoredCell } from "@/modules/sheets/application/sheets-repository";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { personalSpendingAmount } from "./purchase-responsibility";
import { CATEGORY_LABELS, EXPENSE_PLAN_KEYS, type DirectExpenseView, type ExpenseCategory,
  type ExpensePlanKey, type PurchaseView, type SpendingWorkspace } from "./purchase";

export type SpendingCoverage = "none" | "partial" | "complete" | "review";
export type SpendingReportRow = {
  key: ExpensePlanKey;
  label: string;
  plannedCents: bigint | null;
  debitCents: bigint;
  creditCents: bigint;
  actualCents: bigint | null;
  coverage: SpendingCoverage;
  varianceCents: bigint | null;
  fingerprint: string;
};
export type SpendingInvoiceTotal = {
  id: string; cardId: string; month: string; amountCents: bigint;
  current: boolean; needsReview: boolean;
  apiBillId?: string | null; manualAmountCents?: bigint | null; revision?: number;
};
export type SpendingReportInput = {
  month: string;
  cells: readonly Pick<SheetStoredCell, "month" | "key" | "kind" | "amountCents" | "state">[];
  workspace: SpendingWorkspace;
  invoiceTotals?: readonly SpendingInvoiceTotal[];
};
export type SpendingReport = {
  month: string;
  rows: SpendingReportRow[];
  plannedTotalCents: bigint | null;
  confirmedDebitCents: bigint;
  confirmedCreditCents: bigint;
  confirmedNetCents: bigint;
  overallCoverage: SpendingCoverage;
  chartCategories: { id: string; label: string; amountCents: bigint }[];
  notices: string[];
};

export const SPENDING_ENVELOPE_LABELS: Record<ExpensePlanKey, string> = {
  cartao: "Cartão", agua: "Água", luz: "Luz", internet: "Internet", doacoes: "Doações",
  tv: "TV", outros: "Outros", "parcela-veiculo": "Parcela do veículo", adicionais: "Contas adicionais",
};
const HASH = /^[a-f0-9]{64}$/u;
function invalid(): never {
  throw new DomainError("spending_report_invalid_data", "Não foi possível conferir os dados de previsto e realizado.");
}
function money(value: bigint, signed = false) {
  if (typeof value !== "bigint" || value > MAX_CENTS || value < (signed ? -MAX_CENTS - 1n : 0n)) invalid();
}
function envelope(value: string): ExpensePlanKey {
  if (!EXPENSE_PLAN_KEYS.some(key => key === value)) invalid();
  return value as ExpensePlanKey;
}
function directKey(value: DirectExpenseView): ExpensePlanKey {
  const key = value.planKey === null ? "adicionais" : envelope(value.planKey);
  if (key === "cartao" || (value.planKey !== null && key === "adicionais")) invalid();
  return key;
}
export function spendingCategoryId(value: string): ExpenseCategory {
  return Object.hasOwn(CATEGORY_LABELS, value) ? value as ExpenseCategory : "sem-categoria";
}
function identity(value: PurchaseView) {
  return JSON.stringify(value.origin === "api" ? ["api", value.sourceId, value.accountId, value.id] : ["manual", value.id]);
}
function purchaseRecords(workspace: SpendingWorkspace): PurchaseView[] {
  const ids = new Set<string>();
  const linkedManualIds = new Set<string>();
  for (const value of workspace.purchases) {
    if (!value.id || !["api", "manual"].includes(value.origin) || ids.has(identity(value))) invalid();
    ids.add(identity(value));
    if (value.amountCents !== null) money(value.amountCents, true);
    if (value.month !== null) parseYearMonth(value.month);
    if (value.origin === "api" && value.linkedManualId !== null) {
      if (!value.linkedManualId || linkedManualIds.has(value.linkedManualId)) invalid();
      linkedManualIds.add(value.linkedManualId);
    }
  }
  return workspace.purchases.filter(value => value.origin !== "manual" || !linkedManualIds.has(value.id));
}
/** Shared with drilldowns: an explicit adjustment can confirm stale data only when
 * the repository has cleared its critical-field review flag. No date inference. */
function isConfirmedGrossPurchase(value: PurchaseView, month: string): boolean {
  return value.month === month && ["official", "manual"].includes(value.monthBasis)
    && value.status === "POSTED" && !value.needsReview
    && (value.origin === "manual" || (Boolean(value.sourceId && value.accountId) && (value.current || value.hasOverride)))
    && typeof value.amountCents === "bigint" && value.amountCents <= MAX_CENTS && value.amountCents >= -MAX_CENTS - 1n
    && ((value.kind === "purchase" && value.amountCents >= 0n) || (value.kind === "refund" && value.amountCents <= 0n));
}
export function isConfirmedSpendingPurchase(value: PurchaseView, month: string): boolean {
  return isConfirmedGrossPurchase(value, month) && !value.responsibility?.needsReview;
}
export function confirmedSpendingPurchases(workspace: SpendingWorkspace): PurchaseView[] {
  parseYearMonth(workspace.month);
  return purchaseRecords(workspace).filter(value => isConfirmedSpendingPurchase(value, workspace.month));
}
export function confirmedDirectExpenses(workspace: SpendingWorkspace): DirectExpenseView[] {
  parseYearMonth(workspace.month);
  return workspace.directExpenses.filter(value => value.month === workspace.month && value.confirmed && !value.linkedToInvoice);
}
/** Opaque authoritative token, produced and checked atomically by the repository.
 * No crypto or database dependency enters this browser-safe calculation module. */
export function spendingCoverageFingerprint(input: SpendingReportInput, key: string): string {
  const token = input.workspace.fingerprints?.[envelope(key)];
  return typeof token === "string" && HASH.test(token) ? token : "";
}

type WorkingRow = SpendingReportRow & { known: number; pending: boolean; review: boolean; linkedPlan: bigint; linkedCount: number };

export function calculateSpendingReport(input: SpendingReportInput): SpendingReport {
  const month = parseYearMonth(input.month);
  if (parseYearMonth(input.workspace.month) !== month) invalid();
  const notices = new Set(input.workspace.notices);
  notices.add("Os valores previstos usam o planejamento atual e os alvos manuais; não representam um orçamento original congelado.");
  const rows = new Map<ExpensePlanKey, WorkingRow>(EXPENSE_PLAN_KEYS.map(key => [key, {
    key, label: SPENDING_ENVELOPE_LABELS[key], plannedCents: key === "adicionais" ? 0n : null,
    debitCents: 0n, creditCents: 0n, actualCents: null, coverage: "none", varianceCents: null,
    fingerprint: spendingCoverageFingerprint(input, key), known: 0, pending: false, review: false, linkedPlan: 0n, linkedCount: 0,
  }]));
  const seenCells = new Set<string>();
  for (const cell of input.workspace.planningCells ?? input.cells) {
    if (cell.month !== month || cell.kind !== "expense") continue;
    const key = envelope(cell.key);
    if (key === "adicionais" || seenCells.has(key)) invalid();
    money(cell.amountCents);
    seenCells.add(key);
    rows.get(key)!.plannedCents = cell.amountCents;
  }
  const categories = new Map<ExpenseCategory, bigint>();
  function categoryDebit(categoryId: string, cents: bigint, row: WorkingRow) {
    const category = spendingCategoryId(categoryId);
    if (category === "sem-categoria") {
      row.review = true;
      notices.add("Há gastos sem categoria. O valor conhecido permanece no subtotal; confira a classificação antes de concluir a comparação.");
    }
    if (cents > 0n) categories.set(category, (categories.get(category) ?? 0n) + cents);
  }
  const records = purchaseRecords(input.workspace);
  const actualPurchases: PurchaseView[] = [];
  const card = rows.get("cartao")!;
  for (const value of records) {
    if (value.kind === "payment" || (value.month !== null && value.month !== month)) continue;
    if (isConfirmedGrossPurchase(value, month)) {
      actualPurchases.push(value);
      const personalAmount = personalSpendingAmount(value);
      if (personalAmount === null) {
        card.review = true;
        notices.add("Há uma parte de terceiro a conferir. O valor bruto permanece na composição da fatura; a parte pessoal incerta não foi tratada como zero.");
        continue;
      }
      card.known += 1;
      if (value.kind === "purchase") {
        card.debitCents += personalAmount;
        categoryDebit(value.categoryId, personalAmount, card);
      } else {
        card.creditCents -= value.amountCents!;
        if (spendingCategoryId(value.categoryId) === "sem-categoria") card.review = true;
      }
    } else if (value.month === month && value.status === "PENDING" && !value.needsReview
      && value.kind !== "unknown" && (value.origin === "manual" || value.current)) {
      card.pending = true;
      notices.add("Compras pendentes não integram o realizado.");
    } else {
      card.review = true;
      notices.add(value.month === null || !["official", "manual"].includes(value.monthBasis)
        ? "Há lançamentos sem mês oficial ou manual confirmado; a data da compra não foi usada para atribuir competência."
        : "Há lançamentos que exigem revisão de valor, origem ou classificação antes de integrar o realizado.");
    }
  }
  const directIds = new Set<string>();
  for (const value of input.workspace.directExpenses) {
    if (!value.billId || directIds.has(value.billId)) invalid();
    directIds.add(value.billId);
    money(value.amountCents);
    if (parseYearMonth(value.month) !== month || value.linkedToInvoice) continue;
    const row = rows.get(directKey(value))!;
    row.linkedPlan += value.amountCents;
    row.linkedCount += 1;
    if (!value.confirmed) { row.pending = true; continue; }
    row.debitCents += value.amountCents;
    row.known += 1;
    categoryDebit(value.categoryId, value.amountCents, row);
  }
  for (const row of rows.values()) {
    if (row.linkedCount > 0 && (row.plannedCents === null || row.linkedPlan > row.plannedCents)) row.plannedCents = row.linkedPlan;
  }
  const targetKeys = new Set<string>();
  for (const target of input.workspace.targets) {
    const key = envelope(target.key);
    if (targetKeys.has(key)) invalid();
    targetKeys.add(key);
    money(target.amountCents);
    if (target.active) rows.get(key)!.plannedCents = target.amountCents;
  }
  const invoiceIds = new Set<string>();
  const invoiceSlots = new Set<string>();
  for (const invoice of input.workspace.invoiceTotals ?? input.invoiceTotals ?? []) {
    if (!invoice.id || invoiceIds.has(invoice.id)) invalid();
    invoiceIds.add(invoice.id);
    money(invoice.amountCents, true);
    if (parseYearMonth(invoice.month) !== month) continue;
    const slot = invoice.cardId + "/" + invoice.month;
    const composition = actualPurchases.filter(value => value.invoiceId === invoice.id
      || (Boolean(invoice.apiBillId) && value.cardId === invoice.cardId && value.apiBillId === invoice.apiBillId))
      .reduce((total, value) => total + value.amountCents!, 0n);
    if (invoiceSlots.has(slot) || invoice.needsReview || (!invoice.current && invoice.manualAmountCents == null)
      || composition !== invoice.amountCents) {
      card.review = true;
      notices.add("Há diferença entre a composição de compras e a fatura. Nenhum gasto residual foi criado; confira os lançamentos.");
    }
    invoiceSlots.add(slot);
  }
  const coverageKeys = new Set<string>();
  const acknowledgements = new Map(input.workspace.coverage.map(value => {
    const key = envelope(value.key);
    if (coverageKeys.has(key)) invalid();
    coverageKeys.add(key);
    return [key, value] as const;
  }));
  let confirmedDebitCents = 0n; let confirmedCreditCents = 0n;
  let plannedTotalCents: bigint | null = 0n;
  const output: SpendingReportRow[] = [];
  for (const row of rows.values()) {
    const ack = acknowledgements.get(row.key);
    const confirmed = Boolean(row.fingerprint && ack?.confirmed && ack.fingerprint === row.fingerprint);
    row.coverage = row.review ? "review" : row.pending ? "partial" : confirmed ? "complete" : row.known > 0 ? "partial" : "none";
    row.actualCents = row.known > 0 || row.coverage === "complete" ? row.debitCents - row.creditCents : null;
    row.varianceCents = row.coverage === "complete" && row.plannedCents !== null && row.actualCents !== null
      ? row.plannedCents - row.actualCents : null;
    confirmedDebitCents += row.debitCents;
    confirmedCreditCents += row.creditCents;
    plannedTotalCents = plannedTotalCents === null || row.plannedCents === null ? null : plannedTotalCents + row.plannedCents;
    output.push({ key: row.key, label: row.label, plannedCents: row.plannedCents, debitCents: row.debitCents,
      creditCents: row.creditCents, actualCents: row.actualCents, coverage: row.coverage,
      varianceCents: row.varianceCents, fingerprint: row.fingerprint });
  }
  const overallCoverage: SpendingCoverage = output.some(row => row.coverage === "review") ? "review"
    : output.every(row => row.coverage === "complete") ? "complete"
    : output.some(row => row.coverage !== "none") ? "partial" : "none";
  if (overallCoverage !== "complete") notices.add("A cobertura dos gastos ainda não é completa para os dados atuais; diferenças e economia não são conclusivas.");
  if (plannedTotalCents === null) notices.add("O planejamento deste mês está incompleto; valores ausentes não foram tratados como orçamento zero.");
  const chartCategories = (Object.keys(CATEGORY_LABELS) as ExpenseCategory[]).flatMap(id => {
    const amountCents = categories.get(id) ?? 0n;
    return amountCents > 0n ? [{ id, label: CATEGORY_LABELS[id], amountCents }] : [];
  });
  return { month, rows: output, plannedTotalCents, confirmedDebitCents, confirmedCreditCents,
    confirmedNetCents: confirmedDebitCents - confirmedCreditCents, overallCoverage, chartCategories, notices: [...notices] };
}
