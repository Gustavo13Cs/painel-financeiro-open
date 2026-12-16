import "server-only";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { getMonthOverview } from "@/server/overview-composition";
import { PgPaymentProjection } from "@/modules/overview/infrastructure/pg-payment-projection";
import { calculatePaymentProjection, type ProjectionObligation } from "@/modules/overview/domain/payment-projection";
import { getBillStatus } from "@/modules/bills/domain/bill";
import type { BillView } from "@/modules/bills/application/bills-service";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

let repository: PgPaymentProjection | undefined;
export function getPaymentProjectionRepository() {
  if (!repository) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    repository = new PgPaymentProjection(createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })));
  }
  return repository;
}
const fingerprint = (value: unknown) => createHash("sha256")
  .update(JSON.stringify(value, (_key, entry) => typeof entry === "bigint" ? entry.toString() : entry)).digest("hex");
const nextMonth = (month: string) => {
  const year = Number(month.slice(0, 4)), number = Number(month.slice(5));
  return `${number === 12 ? year + 1 : year}-${String(number === 12 ? 1 : number + 1).padStart(2, "0")}`;
};

/** Cash forecast overlay. The accrual overview and Sheet synchronization stay independent. */
export async function getPaymentProjection(context: OwnerContext, selected: string, today: string,
  existingOverview?: Awaited<ReturnType<typeof getMonthOverview>>) {
  const month = parseYearMonth(selected);
  parseLocalDate(today);
  const [overview, state] = await Promise.all([
    existingOverview ?? getMonthOverview(context, month, today, false), getPaymentProjectionRepository().read(context, month),
  ]);
  const states = new Map(state.settlements.map(row => [row.key, row]));
  const obligations: ProjectionObligation[] = state.bills.map(bill => {
    const key = `bill:${bill.id}`, saved = states.get(key);
    return { key, kind: "bill", billId: bill.id, label: bill.description, originMonth: bill.dueDate.slice(0, 7),
      amountCents: bill.amountCents, payments: bill.payments, revision: saved?.revision ?? 0,
      scheduledMonth: saved?.scheduledMonth ?? bill.dueDate.slice(0, 7) };
  });
  const months = new Set([month, ...state.settlements.filter(row => row.kind === "cards").map(row => row.originMonth)]);
  if (months.size > 120) throw new DomainError("projection_limit", "Revise os adiamentos antigos dos cartões antes de consultar esta projeção.");
  const bases: { originMonth: string; overview: typeof overview }[] = [];
  // Limit concurrent replays; old explicit exceptions can have a settlement in
  // this month even when their last planned month was a different one.
  const origins = [...months].sort();
  for (let offset = 0; offset < origins.length; offset += 3) bases.push(...await Promise.all(origins.slice(offset, offset + 3)
    .map(async originMonth => {
      if (originMonth === month) return { originMonth, overview };
      // A settled deferral can land in a different month than originally planned.
      return { originMonth, overview: existingOverview ? await getMonthOverview(context, originMonth, today, false, true)
        : await getMonthOverview(context, originMonth, today, false) };
    })));
  for (const base of bases) {
    const amountCents = base.overview.cardTotalCents;
    if (amountCents <= 0n || base.originMonth < "2027-01") continue;
    const key = `cards:${base.originMonth}`, saved = states.get(key);
    const invoices = base.overview.cardsWorkspace.invoices.filter(row => row.month === base.originMonth);
    // Complete settled invoices prove conclusion of the personal group. Its
    // completion date is the last receipt, not an allocation of partial gross
    // cash movements between the owner and third parties.
    const paidOn = base.overview.cardBasis === "registered-cards" && invoices.length > 0
      && invoices.every(row => !row.needsReview && row.current && row.paidCents >= row.amountCents
        && row.lastPaidOn != null)
      ? invoices.map(row => row.lastPaidOn!).sort().at(-1) : undefined;
    obligations.push({ key, kind: "cards", billId: null, label: "Cartões · parte pessoal", originMonth: base.originMonth,
      amountCents, payments: paidOn ? [{ amountCents, paidOn }] : [], revision: saved?.revision ?? 0,
      scheduledMonth: saved?.scheduledMonth ?? base.originMonth });
  }
  const result = calculatePaymentProjection({ month, incomeCents: overview.summary.incomeCents,
    currentExpenseCents: overview.summary.projectedExpenseCents,
    currentCreditCents: overview.cardTotalCents < 0n ? -overview.cardTotalCents : 0n, obligations });
  const visibleIds = new Set(result.items.flatMap(item => item.billId === null ? [] : [item.billId]));
  const bills: BillView[] = state.bills.filter(bill => visibleIds.has(bill.id)).map(bill => {
    const paidCents = bill.payments.reduce((sum, payment) => sum + payment.amountCents, 0n);
    return { id: bill.id, description: bill.description, categoryId: bill.categoryId, amountCents: bill.amountCents,
      dueDate: bill.dueDate, paidCents, budgetMonth: bill.dueDate.slice(0, 7),
      ...(bill.purchase ? { purchase: bill.purchase } : {}),
      ...getBillStatus({ amountCents: bill.amountCents, paidCents, dueDate: bill.dueDate }, today) };
  });
  const overduePriorBills = overview.bills
    .filter(bill => bill.budgetMonth < month && bill.overdue && bill.remainingCents > 0n && !visibleIds.has(bill.id))
    .sort((left, right) => left.dueDate.localeCompare(right.dueDate) || left.id.localeCompare(right.id));
  const notices = overduePriorBills.length > 0
    ? [...result.notices, "Há contas vencidas de meses anteriores ainda em aberto; elas permanecem visíveis para pagamento sem alterar a competência original."]
    : result.notices;
  // Deferred invoices may not be overdue yet. Use the original cycle, once, even
  // if the current workspace also returned it among its overdue balances.
  const invoices = new Map(overview.cardsWorkspace.invoices.map(row => [row.id, row]));
  const monthlyCardDetails = [...overview.monthlyCardDetails];
  const scheduledCards = new Map(result.items.filter(item => item.kind === "cards" && item.projectedMonthCents > 0n)
    .map(item => [item.originMonth, item]));
  const cardEstimates: { originMonth: string; amountCents: bigint; otherCards: boolean }[] = [];
  for (const base of bases) {
    const schedule = scheduledCards.get(base.originMonth);
    if (!schedule) continue;
    const visible = base.overview.cardsWorkspace.invoices.filter(row => row.month === base.originMonth &&
      (base.originMonth === month || row.remainingCents > 0n || row.lastPaidOn?.slice(0, 7) === month));
    if (base.originMonth !== month) {
      for (const row of visible) invoices.set(row.id, row);
      monthlyCardDetails.push(...base.overview.monthlyCardDetails.filter(detail => detail.invoiceId && invoices.has(detail.invoiceId)));
    }
    // Other cards supplement the official invoices only under this budget basis.
    const others = base.overview.cardBasis === "apis-and-other-cards"
      ? base.overview.settings.find(setting => setting.active && setting.key === "other-cards") : undefined;
    if (others && others.amountCents > 0n) {
      cardEstimates.push({ originMonth: base.originMonth, amountCents: others.amountCents, otherCards: true });
    } else if (!visible.length) {
      cardEstimates.push({ originMonth: base.originMonth, amountCents: schedule.projectedMonthCents, otherCards: false });
    }
  }
  return { ...result, notices, overview, bills, overduePriorBills, invoices: [...invoices.values()], monthlyCardDetails, cardEstimates,
    fingerprint: fingerprint({ month, today, obligations, settlements: state.settlements,
      income: result.incomeCents, expense: result.currentExpenseCents }),
    billBases: new Map(state.bills.map(bill => [bill.id, bill.basis])) };
}

export async function saveProjectionSettlement(context: OwnerContext, input: {
  key: string; month: string; consideredPaid: boolean; revision: number; fingerprint: string;
}, today?: string) {
  const projection = await getPaymentProjection(context, input.month, today ?? todayInSaoPaulo());
  const item = projection.items.find(row => row.key === input.key);
  if (input.fingerprint !== projection.fingerprint || !item || !item.canDefer || item.revision !== input.revision
    || typeof input.consideredPaid !== "boolean") {
    throw new DomainError("stale_payment_projection", "Esta conta ou projeção mudou. Atualize a página antes de salvar.");
  }
  await getPaymentProjectionRepository().save(context, { key: item.key, kind: item.kind, billId: item.billId,
    originMonth: item.originMonth, scheduledMonth: input.consideredPaid ? projection.month : nextMonth(projection.month),
    revision: input.revision, expectedBillBasis: item.billId === null ? undefined : projection.billBases.get(item.billId) });
}
