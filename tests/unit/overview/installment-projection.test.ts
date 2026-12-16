import { describe, expect, it } from "vitest";
import { calculateMonthOverview, type MonthOverviewInput } from "@/modules/overview/domain/month-overview";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";
import { MAX_CENTS } from "@/shared/money/money";
type Invoice = NonNullable<MonthOverviewInput["registeredCards"]>["invoices"][number];
const month = "2027-01";
function input(changes: Partial<MonthOverviewInput> = {}): MonthOverviewInput {
  return { month, cells: SHEET_COLUMNS.map(column => ({ month, key: column.key, label: column.label, kind: column.kind,
    categoryId: column.key, state: "synced", amountCents: column.key === "cartao" ? 10000n : column.key === "salario" ? 1000000n : 0n })),
  manualIncomeCents: 0n, manualBills: [], statements: [], previews: [], sources: [], settings: [],
  registeredCards: { cards: [{ id: "a", name: "Cartão fictício A", sourceId: "source-a", accountId: "account-a" },
    { id: "b", name: "Cartão fictício B", sourceId: null, accountId: null }], invoices: [], linkedBillIds: [], coverage: { confirmed: false, cardIds: [] } },
  installmentCommitments: [{ cardId: "a", amountCents: 20000n, needsReview: false }], ...changes };
}
function invoice(cardId: string, value: bigint, changes: Partial<Invoice> = {}): Invoice {
  return { id: `invoice-${cardId}`, cardId, month, amountCents: value, apiAmountCents: null, manualAmountCents: value,
    dueDate: "2027-01-10", apiBillId: null, paidCents: 0n, overpaidCents: 0n, current: true, needsReview: false, linkedBillId: null, ...changes };
}
describe("parcelas como piso de planejamento dos cartões", () => {
  it("usa max(provisão, parcelas), sem somar os dois", () => {
    const original = input(), before = structuredClone(original), state = calculateMonthOverview(original);
    expect(state.cardTotalCents).toBe(20000n); expect(state.cardBasis).toBe("installment-forecast");
    expect(state.summary.projectedExpenseCents).toBe(20000n); expect(state.summary.coverage).toBe("incomplete");
    expect(state.cardNeedsReview).toBe(true); expect(original).toEqual(before);
  });
  it("preserva provisão maior sem reduzir a reserva agregada", () => {
    const state = calculateMonthOverview(input({ installmentCommitments: [{ cardId: "a", amountCents: 5000n, needsReview: false }] }));
    expect(state.cardTotalCents).toBe(10000n); expect(state.cardBasis).toBe("sheet-fallback");
  });
  it.each([0n, 1n])("ajuste global de Cartão %s tem prioridade até sobre parcelas maiores", value => {
    const state = calculateMonthOverview(input({ settings: [{ key: "cartao", amountCents: value }] }));
    expect(state.cardTotalCents).toBe(value); expect(state.cardBasis).toBe("manual-override");
  });
  it("fatura manual zero substitui a estimativa do próprio cartão", () => {
    const original = input(); original.registeredCards!.invoices = [invoice("a", 0n)];
    const state = calculateMonthOverview(original);
    expect(state.cardTotalCents).toBe(10000n); expect(state.cardBasis).toBe("sheet-fallback");
  });
  it("usa fatura de um cartão e parcelas de outro, cada qual uma vez", () => {
    const original = input({ installmentCommitments: [{ cardId: "a", amountCents: 20000n, needsReview: false }, { cardId: "b", amountCents: 30000n, needsReview: false }] });
    original.registeredCards!.invoices = [invoice("a", 5000n)];
    const state = calculateMonthOverview(original); expect(state.cardTotalCents).toBe(35000n);
  });
  it("fatura oficial atual prevalece e outros cartões ainda projetados conservam o piso", () => {
    const original = input({ installmentCommitments: [{ cardId: "a", amountCents: 20000n, needsReview: false }, { cardId: "b", amountCents: 30000n, needsReview: false }],
      sources: [{ id: "source-a", institution: "nubank", lastSuccessfulSync: new Date("2027-01-03T12:00:00Z"), lastError: null, lastCompletedVersion: 3 }],
      statements: [{ sourceId: "source-a", accountId: "account-a", billId: "official-a", accountLabel: "Fictício", currency: "BRL", totalCents: 7000n, dueDate: "2027-01-10", closingDate: "2027-01-02", observedVersion: 3 }] });
    original.registeredCards!.invoices = [invoice("a", 7000n, { manualAmountCents: null, apiAmountCents: 7000n, apiBillId: "official-a" })];
    expect(calculateMonthOverview(original).cardTotalCents).toBe(37000n);
    original.sources[0]!.lastError = "bank_unavailable";
    expect(calculateMonthOverview(original).cardTotalCents).toBe(50000n);
  });
  it("cobertura completa já oficial/manual não recebe projeção adicional", () => {
    const original = input(); original.registeredCards!.invoices = [invoice("a", 5000n), invoice("b", 0n)];
    original.registeredCards!.coverage = { confirmed: true, cardIds: ["a", "b"] };
    const state = calculateMonthOverview(original); expect(state.cardBasis).toBe("registered-cards"); expect(state.cardTotalCents).toBe(5000n);
  });
  it("planos com revisão pendente não elevam o total", () => {
    const state = calculateMonthOverview(input({ installmentCommitments: [{ cardId: "a", amountCents: 20000n, needsReview: true }] }));
    expect(state.cardTotalCents).toBe(10000n); expect(state.cardBasis).toBe("sheet-fallback");
  });
  it("sem provisão mantém o mínimo identificado, sem declará-lo fatura completa", () => {
    const original = input(); original.cells = original.cells.filter(cell => cell.key !== "cartao");
    const state = calculateMonthOverview(original); expect(state.cardTotalCents).toBe(20000n); expect(state.cardBasis).toBe("installment-forecast");
    expect(state.summary.coverage).toBe("incomplete"); expect(state.notices.join(" ")).toContain("parcial");
  });
  it("subtotais agrupados de múltiplos planos por cartão continuam exatos acima de 2^53", () => {
    const state = calculateMonthOverview(input({ installmentCommitments: [{ cardId: "a", amountCents: MAX_CENTS * 2n, needsReview: false }] }));
    expect(state.cardTotalCents).toBe(MAX_CENTS * 2n);
  });
  it.each([
    [{ cardId: "a", amountCents: -1n, needsReview: false }],
    [{ cardId: "a", amountCents: 10n, needsReview: false }, { cardId: "a", amountCents: 20n, needsReview: false }],
    [{ cardId: "unknown", amountCents: 10n, needsReview: false }],
  ].map(installmentCommitments => [installmentCommitments] as const))("rejeita montantes e identidades inválidos %o", installmentCommitments => expect(() => calculateMonthOverview(input({ installmentCommitments }))).toThrow());
  it("histórico de 2026 continua independente de projeções e não valida esse input", () => {
    const state = calculateMonthOverview(input({ month: "2026-12", installmentCommitments: [{ cardId: "a", amountCents: -1n, needsReview: false }] }));
    expect(state.cardTotalCents).toBe(0n); expect(state.cardBasis).toBe("legacy");
  });
});
