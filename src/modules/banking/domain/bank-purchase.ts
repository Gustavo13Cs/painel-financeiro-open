import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { observedAmount, reportedDecimal, reportedDecimalSign } from "./bank-statement";
import { MAX_CENTS } from "@/shared/money/money";

export type BankPurchase = {
  accountId: string; transactionId: string; description: string | null;
  amountCents: bigint | null; reportedAmount: string | null; roundedToCents: boolean;
  currency: string; status: "POSTED" | "PENDING"; kind: "purchase" | "refund" | "payment" | "unknown";
  purchaseDate: string | null; transactionDate: string | null; billId: string | null; forecastMonth: string | null;
  providerCategory: string | null; providerCategoryId: string | null;
  installmentNumber: number | null; totalInstallments: number | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function fail(): never { throw new DomainError("bank_purchase_invalid", "Não foi possível conferir os lançamentos do cartão."); }
function id(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) fail(); return value.toLowerCase(); }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.trim().length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : null;
}
function date(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(value) || value.startsWith("0001-01-01")) return null;
  try { return parseLocalDate(value.slice(0, 10)); } catch { return null; }
}
function installment(value: unknown): number | null { return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000 ? value : null; }

/** Whitelisted observation only: no card number, participant documents or paymentData. */
export function parseBankPurchase(input: unknown, expectedAccountId: string): BankPurchase {
  if (!record(input) || !["POSTED", "PENDING"].includes(String(input.status))) fail();
  const accountId = id(input.accountId), transactionId = id(input.id);
  if (accountId !== id(expectedAccountId)) fail();
  if (input.creditCardMetadata != null && !record(input.creditCardMetadata)) fail();
  const metadata = record(input.creditCardMetadata) ? input.creditCardMetadata : {};
  const billId = metadata.billId == null ? null : id(metadata.billId);
  const currency = text(input.currencyCode, 12) ?? "UNKNOWN";
  let reportedAmount: string | null = null, amountCents: bigint | null = null, roundedToCents = false;
  if (input.amount != null) {
    reportedAmount = reportedDecimal(input.amount);
    const normalized = observedAmount(input.amount);
    roundedToCents = normalized.roundedToCents;
    const sign = reportedDecimalSign(input.amount);
    const consistent = sign === 0 || sign > 0 && input.type === "DEBIT" || sign < 0 && input.type === "CREDIT";
    if (currency === "BRL" && consistent && ["DEBIT", "CREDIT"].includes(String(input.type))) amountCents = normalized.totalCents;
  }
  const payment = input.operationType === "PAGAMENTO_FATURA";
  const refund = input.operationType === "ESTORNO";
  const kind = payment ? "payment" : refund ? "refund" : input.type === "DEBIT" ? "purchase" : "unknown";
  if (kind === "refund" && amountCents !== null && amountCents > 0n) amountCents = null;
  let forecastMonth: string | null = null;
  if (typeof metadata.billForecastDate === "string") {
    try { forecastMonth = parseYearMonth(metadata.billForecastDate); } catch { /* Missing/invalid period stays unresolved. */ }
  }
  const installmentNumber = installment(metadata.installmentNumber), totalInstallments = installment(metadata.totalInstallments);
  const validInstallments = installmentNumber !== null && totalInstallments !== null && installmentNumber <= totalInstallments;
  return { accountId, transactionId, description: text(input.description, 512), amountCents, reportedAmount, roundedToCents,
    currency, status: input.status as "POSTED" | "PENDING", kind,
    purchaseDate: date(metadata.purchaseDate) ?? date(input.date), transactionDate: date(input.date), billId, forecastMonth,
    providerCategory: text(input.category, 160), providerCategoryId: text(input.categoryId, 100),
    installmentNumber: validInstallments ? installmentNumber : null, totalInstallments: validInstallments ? totalInstallments : null };
}

export function validateBankPurchases(purchases: readonly BankPurchase[]): void {
  if (!Array.isArray(purchases) || purchases.length > 10_000) fail();
  const seen = new Set<string>();
  for (const purchase of purchases) {
    id(purchase.accountId); const transactionId = id(purchase.transactionId);
    if (seen.has(transactionId)) fail();
    seen.add(transactionId);
    if (!["POSTED", "PENDING"].includes(purchase.status) || !["purchase", "refund", "payment", "unknown"].includes(purchase.kind)
      || !text(purchase.currency, 12) || typeof purchase.roundedToCents !== "boolean") fail();
    for (const [value, max] of [[purchase.description, 512], [purchase.providerCategory, 160], [purchase.providerCategoryId, 100]] as const) {
      if (value !== null && text(value, max) !== value) fail();
    }
    if (purchase.reportedAmount !== null) reportedDecimal(purchase.reportedAmount);
    if (purchase.amountCents !== null) {
      if (typeof purchase.amountCents !== "bigint" || purchase.amountCents > MAX_CENTS || purchase.amountCents < -MAX_CENTS - 1n
        || purchase.currency !== "BRL" || purchase.reportedAmount === null) fail();
      const normalized = observedAmount(purchase.reportedAmount);
      if (normalized.totalCents !== purchase.amountCents || normalized.roundedToCents !== purchase.roundedToCents
        || purchase.kind === "purchase" && purchase.amountCents < 0n || purchase.kind === "refund" && purchase.amountCents > 0n) fail();
    }
    if (purchase.purchaseDate !== null) parseLocalDate(purchase.purchaseDate);
    if (purchase.transactionDate !== null) parseLocalDate(purchase.transactionDate);
    if (purchase.billId !== null) id(purchase.billId);
    if (purchase.forecastMonth !== null) parseYearMonth(purchase.forecastMonth);
    if (purchase.installmentNumber !== null && installment(purchase.installmentNumber) !== purchase.installmentNumber
      || purchase.totalInstallments !== null && installment(purchase.totalInstallments) !== purchase.totalInstallments
      || purchase.installmentNumber !== null && purchase.totalInstallments !== null && purchase.installmentNumber > purchase.totalInstallments) fail();
  }
}
