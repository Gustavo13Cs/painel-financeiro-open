import { describe, expect, it } from "vitest";
import type { BillView } from "@/modules/bills/application/bills-service";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import { monthlyPayments } from "@/modules/overview/domain/monthly-payments";

const month = "2027-02";
const bill: BillView = {
  id: "light", amountCents: 10001n, paidCents: 3000n, remainingCents: 7001n, dueDate: "2027-02-14", budgetMonth: month,
  description: "Energia", categoryId: "moradia", paymentStatus: "partial", overdue: false,
};
const invoice: CardInvoiceView = {
  id: "invoice", cardId: "card", cardName: "Fatura fictícia", month, amountCents: 20000n,
  apiAmountCents: null, manualAmountCents: 20000n, dueDate: "2027-02-12", closingDate: null, apiBillId: null,
  revision: 2, paidCents: 0n, remainingCents: 20000n, overpaidCents: 0n, paymentStatus: "unpaid",
  overdue: false, current: true, needsReview: false, linkedBillId: null,
};
const base = { month, bills: [bill], invoices: [invoice], linkedBillIds: [], plannedRows: [], billPlanLinks: [] };

describe("lista de pagamentos do mês", () => {
  it("ordena pelo vencimento e soma o saldo bruto uma vez, separando a diferença do planejamento", () => {
    const result = monthlyPayments({ ...base,
      bills: [{ ...bill, id: "copy" }, bill, { ...bill, id: "paid", paidCents: 10001n, paymentStatus: "paid", remainingCents: 0n }],
      linkedBillIds: ["copy"], invoices: [{ ...invoice, linkedBillId: "copy" }],
      billPlanLinks: ["light", "paid"].map(billId => ({ billId, planKey: "luz", linkedToInvoice: false })),
      plannedRows: [{ key: "luz", label: "Luz", categoryId: "luz", amountCents: 25002n, payable: false,
        paidCents: null, source: "sheet", dueDate: null, includedInSummary: true, manualBillId: null }],
    });
    expect(result.current.map(row => row.key)).toEqual(["invoice:invoice", "bill:light", "bill:paid"]);
    expect(result.forecasts.map(row => row.unassignedForecastCents)).toEqual([5000n]);
    expect(result.progress).toEqual({ total: 3, paid: 1, openCents: 27001n, review: 0 });
  });

  it.each([{ needsReview: true }, { quickPaymentBlocked: true }, { paymentStatus: "unconfirmed" as const }])(
    "mantém fatura a conferir fora do progresso (%j)", changes => {
      const result = monthlyPayments({ ...base, invoices: [{ ...invoice, ...changes }] });
      expect(result.current).toHaveLength(2);
      expect(result.progress).toEqual({ total: 1, paid: 0, openCents: 7001n, review: 1 });
    });

  it("preserva a pendência anterior à parte, traz a fatura adiada e não marca a conta futura como paga", () => {
    const result = monthlyPayments({ ...base,
      bills: [bill, { ...bill, id: "prior", budgetMonth: "2027-01", dueDate: "2027-01-10", overdue: true }],
      invoices: [{ ...invoice, month: "2027-01", dueDate: "2027-01-05" }],
      schedule: [
        { kind: "cards", originMonth: "2027-01", scheduledMonth: month, canDefer: true, billId: null },
        { kind: "bill", originMonth: month, scheduledMonth: "2027-03", canDefer: true, billId: bill.id },
      ],
    });
    expect(result.prior.map(row => row.key)).toEqual(["bill:prior"]);
    expect(result.current.map(row => row.deferredTo)).toEqual([null, "2027-03"]);
    expect(result.progress).toEqual({ total: 1, paid: 0, openCents: 20000n, review: 0 });
  });
});
