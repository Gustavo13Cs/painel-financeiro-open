import "server-only";
import { and, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@/server/db/client";
import { cardBankPayments, cardPaymentSignals, paymentCards, quickPayments } from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import type { BillView } from "@/modules/bills/application/bills-service";

export type QuickReceipt = { operationKey: string; amountCents: bigint; paidOn: string };
export type QuickReceipts = Map<string, QuickReceipt>;
export type CardSignal = { markedOn: string };
export type CardPaymentSignals = Map<string, CardSignal>;

const uuidSchema = z.uuid();

/** Only expose a reversal for a settled item in the state in which it was checked. */
export class PgQuickPaymentLookup {
  constructor(private readonly database: Database) {}

  async forList(context: OwnerContext, bills: BillView[], invoices: CardInvoiceView[] = []): Promise<QuickReceipts> {
    const settled = new Map<string, { amountCents: bigint; linkedBillId: string | null }>();
    const targets: string[] = [];
    for (const bill of bills) {
      if (bill.paymentStatus !== "paid") continue;
      targets.push(bill.id);
      settled.set(`bill:${bill.id}`, { amountCents: bill.amountCents, linkedBillId: null });
    }
    for (const invoice of invoices) {
      if (invoice.needsReview || invoice.quickPaymentBlocked || invoice.paymentStatus !== "paid" || invoice.paymentOrigin === "api") continue;
      targets.push(invoice.id);
      settled.set(`invoice:${invoice.id}`, invoice);
    }
    const found: QuickReceipts = new Map();
    if (!targets.length) return found;
    const rows = await this.database.select().from(quickPayments).where(and(
      eq(quickPayments.ownerId, context.ownerId),
      inArray(quickPayments.targetId, targets),
      isNull(quickPayments.undoneAt),
      notExists(this.database.select({ one: sql`1` }).from(cardBankPayments).where(and(
        eq(cardBankPayments.ownerId, context.ownerId),
        sql`${cardBankPayments.manualOperationKey} = ${quickPayments.operationKey}::text`,
      ))),
    )).orderBy(desc(quickPayments.createdAt));
    for (const row of rows) {
      const key = `${row.kind}:${row.targetId}`;
      const target = settled.get(key);
      if (target?.amountCents !== row.totalCents || target.linkedBillId !== row.linkedBillId || found.has(key)) continue;
      found.set(key, { operationKey: row.operationKey, amountCents: row.amountCents, paidOn: row.paidOn });
    }
    return found;
  }

  async cardSignals(context: OwnerContext, pairs: readonly { cardId: string; month: string }[]): Promise<CardPaymentSignals> {
    const found: CardPaymentSignals = new Map();
    const cardIds = [...new Set(pairs.map(pair => pair.cardId).filter(id => uuidSchema.safeParse(id).success))];
    const monthStarts = [...new Set(pairs.map(pair => `${parseYearMonth(pair.month)}-01`))];
    if (!cardIds.length || !monthStarts.length) return found;
    const rows = await this.database.select({
      cardId: cardPaymentSignals.cardId,
      monthStart: cardPaymentSignals.monthStart,
      markedOn: cardPaymentSignals.markedOn,
    }).from(cardPaymentSignals).where(and(
      eq(cardPaymentSignals.ownerId, context.ownerId),
      inArray(cardPaymentSignals.cardId, cardIds),
      inArray(cardPaymentSignals.monthStart, monthStarts),
    ));
    for (const row of rows) {
      found.set(`${row.cardId}:${row.monthStart.slice(0, 7)}`, { markedOn: row.markedOn });
    }
    return found;
  }

  async markCardSignal(context: OwnerContext, input: { cardId: string; month: string; markedOn: string }): Promise<void> {
    if (!uuidSchema.safeParse(input.cardId).success) {
      throw new DomainError("card_not_found", "Cartão não encontrado.");
    }
    const cardId = input.cardId.toLowerCase();
    const monthStart = `${parseYearMonth(input.month)}-01`;
    const markedOn = parseLocalDate(input.markedOn);
    await this.database.transaction(async transaction => {
      const [card] = await transaction.select({ id: paymentCards.id, sourceId: paymentCards.sourceId })
        .from(paymentCards)
        .where(and(eq(paymentCards.ownerId, context.ownerId), eq(paymentCards.id, cardId)));
      if (!card) throw new DomainError("card_not_found", "Cartão não encontrado.");
      if (card.sourceId === null) {
        throw new DomainError("card_not_api_connected", "Esta marcação visual vale apenas para cartões ligados à API.");
      }
      await transaction.insert(cardPaymentSignals)
        .values({ ownerId: context.ownerId, cardId, monthStart, markedOn })
        .onConflictDoNothing({ target: [cardPaymentSignals.ownerId, cardPaymentSignals.cardId, cardPaymentSignals.monthStart] });
    });
  }

  async unmarkCardSignal(context: OwnerContext, input: { cardId: string; month: string }): Promise<void> {
    if (!uuidSchema.safeParse(input.cardId).success) {
      throw new DomainError("card_not_found", "Cartão não encontrado.");
    }
    const cardId = input.cardId.toLowerCase();
    const monthStart = `${parseYearMonth(input.month)}-01`;
    await this.database.delete(cardPaymentSignals).where(and(
      eq(cardPaymentSignals.ownerId, context.ownerId),
      eq(cardPaymentSignals.cardId, cardId),
      eq(cardPaymentSignals.monthStart, monthStart),
    ));
  }
}
