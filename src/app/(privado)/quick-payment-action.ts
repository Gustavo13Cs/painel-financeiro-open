"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { BILL_PLAN_KEYS } from "@/modules/bills/application/bills-repository";
import { requireOwnerContext } from "@/server/auth/owner";
import { getCardsRepository } from "@/server/cards-composition";
import { getFinanceServices } from "@/server/composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const target = z.object({ kind: z.enum(["bill", "invoice"]), id: z.uuid(), idempotencyKey: z.uuid() });
const forecastTarget = z.object({
  kind: z.literal("forecast"),
  planKey: z.enum(BILL_PLAN_KEYS),
  month: monthSchema,
  idempotencyKey: z.uuid(),
});
const cardSignalTarget = z.object({
  kind: z.literal("card-signal"),
  cardId: z.uuid(),
  month: monthSchema,
});
const command = z.union([
  target.extend({ intent: z.literal("pay"), amountCents: z.bigint().positive().max(MAX_CENTS) }),
  target.extend({ intent: z.literal("undo") }),
  forecastTarget.extend({ intent: z.literal("pay"), amountCents: z.bigint().positive().max(MAX_CENTS) }),
  cardSignalTarget.extend({ intent: z.literal("mark-signal") }),
  cardSignalTarget.extend({ intent: z.literal("unmark-signal") }),
]);

export type QuickCommand = z.infer<typeof command>;
export type QuickPaymentResult = { error: string | null; undo?: QuickCommand };

export async function quickPaymentAction(input: QuickCommand): Promise<QuickPaymentResult> {
  const owner = await requireOwnerContext();
  const parsed = command.safeParse(input);
  if (!parsed.success) return { error: "Confira o valor e atualize a lista antes de tentar de novo." };
  const data = parsed.data;
  try {
    let undo: QuickCommand | undefined;
    if (data.kind === "bill") {
      const bills = getFinanceServices().bills;
      const payment = { billId: data.id, idempotencyKey: data.idempotencyKey };
      if (data.intent === "undo") await bills.undoQuickPayment(owner, payment);
      else await bills.pay(owner, { ...payment, quick: true, amountCents: data.amountCents, paidOn: todayInSaoPaulo() });
    } else if (data.kind === "invoice") {
      const cards = await getCardsRepository(owner);
      const payment = { invoiceId: data.id, idempotencyKey: data.idempotencyKey };
      if (data.intent === "undo") await cards.undoQuickPayment(owner, payment);
      else await cards.pay(owner, { ...payment, quick: true, amountCents: data.amountCents, paidOn: todayInSaoPaulo() });
    } else if (data.kind === "forecast") {
      const bills = getFinanceServices().bills;
      const { billId } = await bills.payForecast(owner, {
        planKey: data.planKey,
        month: data.month,
        amountCents: data.amountCents,
        paidOn: todayInSaoPaulo(),
        idempotencyKey: data.idempotencyKey,
      });
      undo = { intent: "undo", kind: "bill", id: billId, idempotencyKey: data.idempotencyKey };
    } else if (data.kind === "card-signal") {
      const quickPayments = getFinanceServices().quickPayments;
      if (data.intent === "mark-signal") {
        await quickPayments.markCardSignal(owner, { cardId: data.cardId, month: data.month, markedOn: todayInSaoPaulo() });
        undo = { intent: "unmark-signal", kind: "card-signal", cardId: data.cardId, month: data.month };
      } else {
        await quickPayments.unmarkCardSignal(owner, { cardId: data.cardId, month: data.month });
      }
    }
    for (const path of ["/painel", "/contas", "/compras", "/cartoes", "/faturas", "/planejamento", "/analises"]) {
      revalidatePath(path);
    }
    return undo ? { error: null, undo } : { error: null };
  } catch (error) {
    return { error: error instanceof DomainError ? error.message : "Não foi possível confirmar o registro. Atualize a lista para conferir." };
  }
}
