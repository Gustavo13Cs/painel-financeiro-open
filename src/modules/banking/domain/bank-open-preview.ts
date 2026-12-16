import { DomainError } from "@/shared/domain/domain-error";
import { parseYearMonth } from "@/shared/dates/calendar";
import { reportedDecimalSign, sumObservedAmounts, type BankStatement } from "./bank-statement";
import type { BankPurchase } from "./bank-purchase";

export type BankOpenPreview = {
  accountId: string;
  accountLabel: string;
  periodKey: string;
  totalCents: bigint;
  reportedTotal: string;
  roundedToCents: boolean;
  transactionIds: string[];
  excludedPaymentCount: number;
};
export type BankTransactionBillLink = { transactionId: string; accountId: string; billId: string };
export type BankSnapshot = {
  statements: BankStatement[];
  openPreviews: BankOpenPreview[];
  transactionBillLinks: BankTransactionBillLink[];
  purchases?: BankPurchase[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function fail(code = "bank_preview_invalid_transaction"): never {
  throw new DomainError(code, code === "bank_preview_currency_unsupported"
    ? "O parcial contém lançamentos em outra moeda e precisa de revisão."
    : "Os lançamentos disponíveis não permitem conferir o parcial deste cartão.");
}

function id(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) fail();
  return value.toLowerCase();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A partial of the available transactions, never an official bill or amount due. */
export function buildBankOpenPreviews(
  transactions: readonly Record<string, unknown>[],
  account: { id: string; name: string },
): Pick<BankSnapshot, "openPreviews" | "transactionBillLinks"> {
  const accountId = id(account.id);
  if (typeof account.name !== "string" || !account.name.trim() || account.name.trim().length > 160
    || /[\u0000-\u001f\u007f]/u.test(account.name) || transactions.length > 10_000) fail();
  const groups = new Map<string, { amounts: unknown[]; ids: string[] }>();
  const excluded = new Map<string, number>();
  const seen = new Set<string>();
  const transactionBillLinks: BankTransactionBillLink[] = [];
  for (const transaction of transactions) {
    const transactionId = id(transaction.id);
    if (seen.has(transactionId) || id(transaction.accountId) !== accountId
      || typeof transaction.status !== "string" || !["POSTED", "PENDING"].includes(transaction.status)) fail();
    seen.add(transactionId);
    const metadata = transaction.creditCardMetadata;
    if (metadata !== undefined && metadata !== null && !record(metadata)) fail();
    const details = record(metadata) ? metadata : {};
    const billId = details.billId === undefined || details.billId === null ? null : id(details.billId);
    if (transaction.status === "POSTED") {
      if (billId) transactionBillLinks.push({ transactionId, accountId, billId });
      continue;
    }
    if (transaction.currencyCode !== "BRL") fail("bank_preview_currency_unsupported");
    if (typeof transaction.type !== "string" || !["DEBIT", "CREDIT"].includes(transaction.type)) fail();
    const sign = reportedDecimalSign(transaction.amount);
    if (sign > 0 && transaction.type !== "DEBIT" || sign < 0 && transaction.type !== "CREDIT") fail();
    // A contradictory pending row is not part of an unbilled preview.
    if (billId) continue;
    let periodKey = "unassigned";
    if (details.billForecastDate !== undefined && details.billForecastDate !== null) {
      if (typeof details.billForecastDate !== "string") fail();
      try { periodKey = parseYearMonth(details.billForecastDate); } catch { fail(); }
    }
    if (transaction.operationType !== undefined && transaction.operationType !== null
      && typeof transaction.operationType !== "string") fail();
    if (transaction.operationType === "PAGAMENTO_FATURA") {
      excluded.set(periodKey, (excluded.get(periodKey) ?? 0) + 1);
      continue;
    }
    const group = groups.get(periodKey) ?? { amounts: [], ids: [] };
    group.amounts.push(transaction.amount);
    group.ids.push(transactionId);
    groups.set(periodKey, group);
  }
  const openPreviews = Array.from(groups, ([periodKey, group]): BankOpenPreview => ({
    accountId, accountLabel: account.name.trim(), periodKey,
    ...sumObservedAmounts(group.amounts), transactionIds: group.ids,
    excludedPaymentCount: excluded.get(periodKey) ?? 0,
  }));
  return { openPreviews, transactionBillLinks };
}
