import type { BillView } from "@/modules/bills/application/bills-service";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import type { MonthOverview } from "./month-overview";
import type { PaymentProjectionItem } from "./payment-projection";
import { unifyObligations, type ObligationPlanLink } from "./unified-obligations";

type Group = ReturnType<typeof unifyObligations<BillView>>[number];
type Schedule = Pick<PaymentProjectionItem, "kind" | "originMonth" | "scheduledMonth" | "billId" | "canDefer">;
export type MonthlyPayment = {
  key: string;
  item: BillView | CardInvoiceView;
  planning: Group | null;
  deferredTo: string | null;
};

export function invoiceNeedsCheck(invoice: CardInvoiceView) {
  return invoice.needsReview || invoice.quickPaymentBlocked === true
    || invoice.paymentStatus === "review" || invoice.paymentStatus === "unconfirmed";
}

/** Track real obligations, including the gross invoice. Never add this balance to budget expenses. */
export function monthlyPayments(input: Pick<MonthOverview, "month" | "plannedRows"> & {
  bills: BillView[];
  billPlanLinks: ObligationPlanLink[];
  invoices: CardInvoiceView[];
  linkedBillIds: string[];
  schedule?: readonly Schedule[];
}) {
  const linked = new Set(input.linkedBillIds);
  const groups = unifyObligations({ ...input, bills: input.bills.filter(bill => !linked.has(bill.id)) });
  const schedule = new Map(input.schedule?.map(row => [row.kind === "cards" ? `cards:${row.originMonth}` : `bill:${row.billId}`, row]));
  const current: MonthlyPayment[] = [], prior: MonthlyPayment[] = [];
  const progress = { paid: 0, total: 0, openCents: 0n, review: 0 };
  function append(item: BillView | CardInvoiceView, planning: Group | null) {
    const invoice = "cardName" in item;
    const origin = invoice ? item.month : item.budgetMonth;
    const key = invoice ? `invoice:${item.id}` : `bill:${item.id}`;
    const plan = schedule.get(invoice ? `cards:${origin}` : key);
    const deferredTo = plan?.canDefer && plan.scheduledMonth > input.month && item.remainingCents > 0n ? plan.scheduledMonth : null;
    const entry = { key, item, planning, deferredTo };
    if (origin < input.month && !plan) {
      prior.push(entry);
      return;
    }
    current.push(entry);
    if (invoice && invoiceNeedsCheck(item)) {
      progress.review++;
      return;
    }
    if (item.paymentStatus === "no-debt" || deferredTo) return;
    progress.total++;
    if (item.paymentStatus === "paid") progress.paid++;
    progress.openCents += item.remainingCents;
  }
  for (const group of groups) {
    for (const bill of group.bills) append(bill, group);
  }
  for (const invoice of input.invoices) append(invoice, null);
  const byDate = (a: MonthlyPayment, b: MonthlyPayment) =>
    a.item.dueDate.localeCompare(b.item.dueDate) || a.key.localeCompare(b.key);
  return {
    current: current.sort(byDate), prior: prior.sort(byDate), progress,
    forecasts: groups.filter(group => group.planning && (group.unassignedForecastCents > 0n || !group.bills.length)),
  };
}
