import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

export interface ProjectionObligation {
  key: string;
  kind: "bill" | "cards";
  billId: string | null;
  label: string;
  originMonth: string;
  amountCents: bigint;
  payments: { amountCents: bigint; paidOn: string }[];
  revision: number;
  scheduledMonth: string;
}

export interface PaymentProjectionItem extends ProjectionObligation {
  paidInOriginCents: bigint;
  remainingActualCents: bigint;
  projectedMonthCents: bigint;
  consideredPaid: boolean;
  canDefer: boolean;
}

export interface PaymentProjectionInput {
  month: string;
  incomeCents: bigint;
  currentExpenseCents: bigint;
  /** Known credits already included in the net expense, never inferred from a gap. */
  currentCreditCents?: bigint;
  obligations: readonly ProjectionObligation[];
}

export interface PaymentProjection {
  month: string;
  incomeCents: bigint;
  currentExpenseCents: bigint;
  scheduledOutflowCents: bigint;
  projectedSurplusCents: bigint;
  deferredOutflowCents: bigint;
  carriedInCents: bigint;
  items: PaymentProjectionItem[];
  notices: string[];
}

function invalid(): never {
  throw new DomainError("payment_projection_invalid", "Não foi possível conferir os compromissos e pagamentos desta projeção.");
}

function money(value: bigint, aggregate = false): void {
  if (typeof value !== "bigint" || value < 0n || !aggregate && value > MAX_CENTS) invalid();
}

/** A payment simulation never creates settlements or moves the expense's budget month. */
export function calculatePaymentProjection(input: PaymentProjectionInput): PaymentProjection {
  const month = parseYearMonth(input.month);
  money(input.incomeCents, true);
  const currentCreditCents = input.currentCreditCents === undefined ? 0n : input.currentCreditCents;
  money(currentCreditCents, true);
  if (typeof input.currentExpenseCents !== "bigint" || input.currentExpenseCents + currentCreditCents < 0n) invalid();
  const keys = new Set<string>();
  const items: PaymentProjectionItem[] = [];
  let deferredOutflowCents = 0n;
  let carriedInCents = 0n;

  for (const obligation of input.obligations) {
    if (typeof obligation.key !== "string" || !obligation.key.trim() || keys.has(obligation.key)
      || !["bill", "cards"].includes(obligation.kind)
      || obligation.billId !== null && (typeof obligation.billId !== "string" || !obligation.billId.trim())
      || typeof obligation.label !== "string" || !obligation.label.trim()
      || !Number.isSafeInteger(obligation.revision) || obligation.revision < 0 || obligation.revision > 2_147_483_647
      || !Array.isArray(obligation.payments)) invalid();
    keys.add(obligation.key);
    const originMonth = parseYearMonth(obligation.originMonth);
    const requestedMonth = parseYearMonth(obligation.scheduledMonth);
    if (requestedMonth < originMonth) invalid();
    money(obligation.amountCents);

    let paidTotalCents = 0n;
    let paidInOriginCents = 0n;
    const paidByMonth = new Map<string, bigint>();
    for (const payment of obligation.payments) {
      money(payment.amountCents);
      const actualMonth = parseLocalDate(payment.paidOn).slice(0, 7);
      // An advance payment cannot move the expense before its original budget month.
      const paymentMonth = actualMonth > originMonth ? actualMonth : originMonth;
      paidTotalCents += payment.amountCents;
      if (paidTotalCents > obligation.amountCents) invalid();
      if (paymentMonth === originMonth) paidInOriginCents += payment.amountCents;
      paidByMonth.set(paymentMonth, (paidByMonth.get(paymentMonth) ?? 0n) + payment.amountCents);
    }

    const remainingActualCents = obligation.amountCents - paidTotalCents;
    // A completed settlement in the original month wins over a stale deferral choice.
    const scheduledMonth = paidInOriginCents === obligation.amountCents ? originMonth : requestedMonth;
    const deferred = scheduledMonth > originMonth || obligation.revision > 0;
    const allocation = deferred ? new Map(paidByMonth) : new Map([[originMonth, obligation.amountCents]]);
    if (deferred) allocation.set(scheduledMonth, (allocation.get(scheduledMonth) ?? 0n) + remainingActualCents);
    const projectedMonthCents = allocation.get(month) ?? 0n;
    if (originMonth === month) deferredOutflowCents += obligation.amountCents - projectedMonthCents;
    if (originMonth < month) carriedInCents += projectedMonthCents;

    if (originMonth === month || projectedMonthCents > 0n || remainingActualCents > 0n && scheduledMonth === month) {
      items.push({ ...obligation, payments: obligation.payments.map(payment => ({ ...payment })), scheduledMonth,
        paidInOriginCents, remainingActualCents, projectedMonthCents,
        consideredPaid: scheduledMonth <= month, canDefer: remainingActualCents > 0n });
    }
  }

  const remainingCurrentExpenseCents = input.currentExpenseCents - deferredOutflowCents;
  if (remainingCurrentExpenseCents + currentCreditCents < 0n) {
    throw new DomainError("payment_projection_base_mismatch", "Os compromissos adiados ultrapassam a despesa deste mês. Confira a composição antes de usar a projeção.");
  }
  const scheduledOutflowCents = remainingCurrentExpenseCents + carriedInCents;
  const notices = ["Esta simulação altera a previsão de pagamento; não registra quitação nem muda a competência das despesas."];
  if (deferredOutflowCents > 0n) notices.push("Parte dos compromissos deste mês tem pagamento previsto para outro mês.");
  if (carriedInCents > 0n) notices.push("A previsão inclui pagamentos de compromissos de meses anteriores adiados explicitamente.");
  return { month, incomeCents: input.incomeCents, currentExpenseCents: input.currentExpenseCents, scheduledOutflowCents,
    projectedSurplusCents: input.incomeCents - scheduledOutflowCents, deferredOutflowCents, carriedInCents, items, notices };
}
