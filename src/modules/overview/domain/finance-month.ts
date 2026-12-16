import { parseYearMonth } from "@/shared/dates/calendar";
import type { MonthOverview } from "./month-overview";

type SettlementBill = { id: string; dueDate: string; amountCents: bigint; paidCents: bigint };
type PlanningLink = { billId: string; planKey: string | null; linkedToInvoice: boolean };

export type FinanceMonthSettlement = {
  month: string;
  bills: readonly SettlementBill[];
  cards: {
    cards: readonly { id: string }[];
    invoices: readonly { id: string; cardId: string; month: string; amountCents: bigint; needsReview: boolean;
      overpaidCents: bigint; paymentStatus: string; remainingCents: bigint; linkedBillId?: string | null; quickPaymentBlocked?: boolean }[];
    coverage: { confirmed: boolean; cardIds: readonly string[] };
    bankPayments?: readonly { invoiceId: string | null; state: string }[];
  };
  planning: Pick<MonthOverview, "summary" | "plannedRows" | "cardNeedsReview">;
  planningLinks: readonly PlanningLink[];
};

/** Changes the viewing month only; it never changes an obligation's competence. */
export function financeMonthAfterSettlement(input: FinanceMonthSettlement): string {
  const month = parseYearMonth(input.month);
  if (month === "9999-12") return month;
  const invoices = input.cards.invoices.filter(invoice => invoice.month <= month);
  const currentInvoices = invoices.filter(invoice => invoice.month === month);
  const linked = new Set(invoices.map(invoice => invoice.linkedBillId));
  const bills = input.bills.filter(bill => !linked.has(bill.id));
  const currentBills = bills.filter(bill => bill.dueDate.slice(0, 7) === month);
  const hasObligation = currentBills.some(bill => bill.amountCents > 0n)
    || currentInvoices.some(invoice => invoice.amountCents > 0n);
  if (!hasObligation || bills.some(bill => bill.paidCents !== bill.amountCents)
    || invoices.some(invoice => invoice.needsReview || invoice.quickPaymentBlocked || invoice.overpaidCents > 0n
      || !["paid", "no-debt"].includes(invoice.paymentStatus)
      || invoice.remainingCents > 0n)
    || input.cards.bankPayments?.some(payment => payment.state === "review" && payment.invoiceId !== null
      && invoices.some(invoice => invoice.id === payment.invoiceId && (invoice.month === month || invoice.remainingCents > 0n)))) return month;

  // An absent invoice is unknown, even if every invoice that did arrive is paid.
  const cardIds = input.cards.cards.map(card => card.id).sort();
  if (currentInvoices.some(invoice => !cardIds.includes(invoice.cardId))
    || cardIds.some(id => currentInvoices.filter(invoice => invoice.cardId === id).length !== 1)) return month;

  if (month >= "2027-01") {
    const coveredIds = [...input.cards.coverage.cardIds].sort();
    if ((cardIds.length > 0 && !input.cards.coverage.confirmed) || cardIds.length !== coveredIds.length
      || cardIds.some((id, index) => id !== coveredIds[index])
      || input.planning.summary.coverage !== "complete" || input.planning.cardNeedsReview) return month;

    // A positive aggregate is not proof of a due date or payment. Require its
    // explicit, paid bill links to cover it before considering the month done.
    for (const row of input.planning.plannedRows) {
      if (row.payable || !row.includedInSummary || row.amountCents === 0n) continue;
      const linkedIds = new Set(input.planningLinks.filter(link => link.planKey === row.key && !link.linkedToInvoice).map(link => link.billId));
      const covered = currentBills.filter(bill => linkedIds.has(bill.id)).reduce((sum, bill) => sum + bill.amountCents, 0n);
      if (covered < row.amountCents) return month;
    }
  }

  const year = Number(month.slice(0, 4)), number = Number(month.slice(5));
  return number === 12 ? `${String(year + 1).padStart(4, "0")}-01`
    : `${month.slice(0, 5)}${String(number + 1).padStart(2, "0")}`;
}
