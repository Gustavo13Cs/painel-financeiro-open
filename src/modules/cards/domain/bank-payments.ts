import { createHash } from "node:crypto";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { cardAmount, cardError } from "./card-invoice";

export type BillPaymentEvidence = { id: string; amountCents: bigint; paidOn: string };
export type PaymentCycle = { billId: string; dueDate: string; closingDate: string | null };

export function bankPaymentId(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    cardError("card_bank_payment_invalid");
  }
  return value;
}

/** Parse only the whitelisted persisted evidence; no participant or account data. */
export function storedBillPayments(value: unknown): BillPaymentEvidence[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 1000) cardError("card_bank_payment_invalid");
  return value.map(entry => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) cardError("card_bank_payment_invalid");
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.amountCents !== "string" || row.amountCents.length > 19 || !/^[1-9][0-9]*$/u.test(row.amountCents) || typeof row.paidOn !== "string") {
      cardError("card_bank_payment_invalid");
    }
    const amountCents = cardAmount(BigInt(row.amountCents), true);
    return { id: bankPaymentId(row.id), amountCents, paidOn: parseLocalDate(row.paidOn) };
  });
}

export function bankPaymentHash(reportingBillId: string, payment: BillPaymentEvidence): string {
  return createHash("sha256").update(JSON.stringify([reportingBillId, payment.id, payment.amountCents.toString(), payment.paidOn])).digest("hex");
}

function precedingMonth(month: string): string | null {
  parseYearMonth(month);
  const year = Number(month.slice(0, 4)), number = Number(month.slice(5));
  if (number > 1) return `${month.slice(0, 4)}-${String(number - 1).padStart(2, "0")}`;
  return year === 1 ? null : `${String(year - 1).padStart(4, "0")}-12`;
}

/** Pluggy Bill N+1.payments reports payments made towards N, never N+1 itself.
 * Require adjacent official cycles. Amounts, descriptions and the day number
 * alone do not establish which debt was paid. */
export function paidBillFromCycles(reportingBillId: string, paidOn: string, today: string, cycles: readonly PaymentCycle[]): string | null {
  parseLocalDate(paidOn); parseLocalDate(today);
  if (paidOn > today) return null;
  const reporters = cycles.filter(cycle => cycle.billId === reportingBillId);
  if (reporters.length !== 1) return null;
  const reporting = reporters[0]!;
  const month = precedingMonth(parseLocalDate(reporting.dueDate).slice(0, 7));
  if (month === null) return null;
  if (cycles.filter(cycle => cycle.dueDate.slice(0, 7) === reporting.dueDate.slice(0, 7)).length !== 1) return null;
  const preceding = cycles.filter(cycle => cycle.dueDate.slice(0, 7) === month);
  if (preceding.length !== 1) return null;
  const previous = preceding[0]!;
  parseLocalDate(previous.dueDate);
  if (previous.closingDate === null) return null;
  const closing = parseLocalDate(previous.closingDate);
  const upper = reporting.closingDate === null ? reporting.dueDate : parseLocalDate(reporting.closingDate);
  if (closing >= previous.dueDate || upper > reporting.dueDate || closing >= upper || paidOn <= closing || paidOn > upper) return null;
  return previous.billId;
}

export type PaymentReceipt = { operationKey: string; invoiceId: string; amountCents: bigint; paidOn: string };

/** An exact match is considered only after official invoice identity is known. */
export function equivalentReceipt(payment: Pick<BillPaymentEvidence, "amountCents" | "paidOn">, invoiceId: string, receipts: readonly PaymentReceipt[]): PaymentReceipt | "ambiguous" | null {
  const matches = receipts.filter(receipt => receipt.invoiceId === invoiceId && receipt.amountCents === payment.amountCents && receipt.paidOn === payment.paidOn);
  return matches.length > 1 ? "ambiguous" : matches[0] ?? null;
}
