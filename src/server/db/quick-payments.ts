import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { DomainError } from "@/shared/domain/domain-error";
import type { Database } from "./client";
import { quickPayments } from "./schema";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type QuickPayment = typeof quickPayments.$inferSelect;
type Payment = { amountCents: bigint; paidOn: string; quick?: true };

export function staleQuickPayment(): never {
  throw new DomainError("stale_quick_payment", "O pagamento ou o saldo mudou. Atualize a página e confira o registro.");
}

// Both ledgers and undo commands acquire this lock before locking the obligation.
async function lockPaymentKey(transaction: Transaction, ownerId: string, key: string) {
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"financial-payment:" + ownerId + ":" + key}, 0))`);
  // Legacy bill receipts may have arbitrary, case-sensitive text keys.
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(key)) return;
  const [row] = await transaction.select().from(quickPayments).where(and(
    eq(quickPayments.ownerId, ownerId), eq(quickPayments.operationKey, key),
  ));
  return row;
}

/** A cancelled key stays reserved even though its active receipt no longer exists. */
export async function lockAndReplayQuickPayment(transaction: Transaction, ownerId: string, key: string,
  kind: QuickPayment["kind"], targetId: string, payment: Payment) {
  const prior = await lockPaymentKey(transaction, ownerId, key);
  if (!prior) return false;
  if (prior.undoneAt) {
    throw new DomainError("quick_payment_undone", "Esta marcação já foi desfeita. Atualize a página para registrar um novo pagamento.");
  }
  if (!payment.quick || prior.kind !== kind || prior.targetId !== targetId
    || prior.amountCents !== payment.amountCents || prior.paidOn !== payment.paidOn) {
    throw new DomainError("payment_idempotency_conflict", "Este identificador já foi usado em outro pagamento.");
  }
  return true;
}

/** Repeated undo is harmless, even if the original bill has since been removed. */
export async function undoQuickReceipt(transaction: Transaction, ownerId: string, key: string,
  kind: QuickPayment["kind"], targetId: string, removeReceipt: (payment: QuickPayment) => Promise<void>) {
  const payment = await lockPaymentKey(transaction, ownerId, key);
  if (!payment || payment.kind !== kind || payment.targetId !== targetId) staleQuickPayment();
  if (payment.undoneAt) return;
  await removeReceipt(payment);
  await transaction.update(quickPayments).set({ undoneAt: sql`clock_timestamp()` }).where(and(
    eq(quickPayments.ownerId, ownerId), eq(quickPayments.operationKey, key),
  ));
}
