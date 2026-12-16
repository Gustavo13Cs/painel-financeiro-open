import { describe, expect, it } from "vitest";
import { financeMonthAfterSettlement, type FinanceMonthSettlement } from "@/modules/overview/domain/finance-month";

function input(month = "2026-12"): FinanceMonthSettlement {
  return { month,
    bills: [{ id: "bill", dueDate: `${month}-10`, amountCents: 10_000n, paidCents: 10_000n }],
    cards: { cards: [{ id: "card" }], invoices: [{ id: "invoice", cardId: "card", month, amountCents: 20_000n,
      needsReview: false, paymentStatus: "paid", overpaidCents: 0n, remainingCents: 0n }],
    coverage: { confirmed: true, cardIds: ["card"] }, bankPayments: [] },
    planning: { summary: { coverage: "complete", incomeCents: 0n, projectedExpenseCents: 0n, projectedSurplusCents: 0n },
      plannedRows: [], cardNeedsReview: false }, planningLinks: [] };
}

describe("mês financeiro após quitação das obrigações registradas", () => {
  it("reconhece a conta quitada pela fatura vinculada e respeita a conferência pendente", () => {
    const snapshot = input();
    snapshot.bills = [{ ...snapshot.bills[0]!, paidCents: 0n }];
    snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, linkedBillId: "bill" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, quickPaymentBlocked: true }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("passa dezembro quitado para janeiro sem alterar a competência original", () => {
    const snapshot = input(), before = structuredClone(snapshot);
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    expect(snapshot).toEqual(before);
  });
  it("avança somente um mês mesmo se vierem faturas futuras quitadas", () => {
    const snapshot = input("2027-04");
    snapshot.cards.invoices = [...snapshot.cards.invoices, { ...snapshot.cards.invoices[0]!, month: "2027-05" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-05");
  });
  it("não trata mês vazio como quitado", () => {
    const snapshot = input(); snapshot.bills = []; snapshot.cards = { cards: [], invoices: [], coverage: { confirmed: true, cardIds: [] } };
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("não avança quando uma conta tem pagamento parcial", () => {
    const snapshot = input(); snapshot.bills = [{ ...snapshot.bills[0]!, paidCents: 9_999n }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("mantém uma conta atrasada de competência anterior à vista", () => {
    const snapshot = input(); snapshot.bills = [...snapshot.bills, { id: "overdue", dueDate: "2026-11-10", amountCents: 100n, paidCents: 0n }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it.each(["partial", "unpaid", "review", "unconfirmed"])("não avança com fatura %s", paymentStatus => {
    const snapshot = input(); snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, paymentStatus }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("não interpreta fatura ausente de outro cartão como zero", () => {
    const snapshot = input(); snapshot.cards.cards = [...snapshot.cards.cards, { id: "missing-card" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("exige revisão de mais de uma fatura do mesmo cartão", () => {
    const snapshot = input(); snapshot.cards.invoices = [...snapshot.cards.invoices, { ...snapshot.cards.invoices[0]! }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it.each(["needsReview", "overpaid", "bankPaymentReview"])("preserva o mês quando há %s", reason => {
    const snapshot = input();
    if (reason === "needsReview") snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, needsReview: true }];
    if (reason === "overpaid") snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, overpaidCents: 1n }];
    if (reason === "bankPaymentReview") snapshot.cards.bankPayments = [{ invoiceId: "invoice", state: "review" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("pendências históricas ou sem vínculo não anulam uma quitação atual inequívoca", () => {
    const snapshot = input();
    snapshot.cards.bankPayments = [{ invoiceId: null, state: "review" }, { invoiceId: "other-invoice", state: "review" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.cards.invoices = [...snapshot.cards.invoices, { ...snapshot.cards.invoices[0]!, id: "old-paid-invoice", month: "2026-11" }];
    snapshot.cards.bankPayments = [{ invoiceId: "old-paid-invoice", state: "review" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
  });
  it("não confunde saldo credor com evidência de pagamento", () => {
    const snapshot = input(); snapshot.bills = []; snapshot.cards.invoices = [{ ...snapshot.cards.invoices[0]!, amountCents: -100n, paymentStatus: "no-debt" }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("exige cobertura de cartões explícita no modelo unificado de 2027", () => {
    const snapshot = input("2027-01"); snapshot.cards.coverage.confirmed = false;
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.cards.coverage = { confirmed: true, cardIds: ["old-card"] };
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
  });
  it("sem cartões cadastrados pode virar com contas quitadas e planejamento conferido, sem confirmar um cadastro vazio", () => {
    const snapshot = input("2027-01");
    snapshot.cards = { cards: [], invoices: [], coverage: { confirmed: false, cardIds: [] } };
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-02");
    snapshot.planning.cardNeedsReview = true;
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.planning.cardNeedsReview = false;
    snapshot.planning.summary.coverage = "incomplete";
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.planning.summary.coverage = "complete";
    snapshot.cards.coverage.cardIds = ["unregistered-card"];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
  });
  it("não avança com planejamento incompleto ou cartão a conferir em 2027", () => {
    const snapshot = input("2027-01"); snapshot.planning.summary.coverage = "incomplete";
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.planning.summary.coverage = "complete"; snapshot.planning.cardNeedsReview = true;
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
  });
  it("um agregado positivo da planilha sem conta vinculada não comprova quitação", () => {
    const snapshot = input("2027-01");
    snapshot.planning.plannedRows = [{ key: "agua", label: "Água fictícia", categoryId: "moradia", amountCents: 10_001n,
      source: "sheet", payable: false, dueDate: null, paidCents: null, manualBillId: null, includedInSummary: true }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.planningLinks = [{ billId: "bill", planKey: "agua", linkedToInvoice: false }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-01");
    snapshot.planning.plannedRows[0]!.amountCents = 10_000n;
    expect(financeMonthAfterSettlement(snapshot)).toBe("2027-02");
  });
  it("precisão de centavos é preservada acima de 2^53", () => {
    const snapshot = input(); snapshot.bills = [{ ...snapshot.bills[0]!, amountCents: 9_007_199_254_740_993n, paidCents: 9_007_199_254_740_992n }];
    expect(financeMonthAfterSettlement(snapshot)).toBe("2026-12");
  });
  it("não cria ano fora do intervalo suportado", () => {
    expect(financeMonthAfterSettlement(input("9999-12"))).toBe("9999-12");
  });
});
