import { describe, expect, it } from "vitest";
import { calculateMonthOverview, type MonthOverviewInput } from "@/modules/overview/domain/month-overview";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";

type Registered = NonNullable<MonthOverviewInput["registeredCards"]>;
type Invoice = Registered["invoices"][number];
const month = "2027-01";
function statement(index = 0, changes: Partial<MonthOverviewInput["statements"][number]> = {}) {
  return { sourceId: "source-" + index, accountId: "account-" + index, billId: "bill-" + index,
    accountLabel: "Cartão fictício", totalCents: index === 0 ? 30_000n : 40_000n,
    currency: "BRL", dueDate: "2027-01-10", closingDate: "2026-12-28", observedVersion: 3, ...changes };
}
function invoice(index = 0, changes: Partial<Invoice> = {}): Invoice {
  return { id: "invoice-" + index, cardId: "card-" + index, month, amountCents: index === 0 ? 30_000n : 40_000n,
    apiAmountCents: index === 0 ? 30_000n : 40_000n, manualAmountCents: null, dueDate: "2027-01-10",
    apiBillId: "bill-" + index, paidCents: 0n, overpaidCents: 0n, current: true, needsReview: false,
    linkedBillId: null, ...changes };
}
function registered(changes: Partial<Registered> = {}): Registered {
  return { cards: [0, 1].map(index => ({ id: "card-" + index, name: "Cartão fictício " + index,
    sourceId: "source-" + index, accountId: "account-" + index })),
  invoices: [invoice(), invoice(1)], coverage: { confirmed: true, cardIds: ["card-0", "card-1"] },
  linkedBillIds: [], ...changes };
}
function input(changes: Partial<MonthOverviewInput> = {}): MonthOverviewInput {
  return { month, cells: SHEET_COLUMNS.map(column => ({
    month, key: column.key, label: column.label, categoryId: column.key, kind: column.kind, state: "synced" as const,
    amountCents: column.key === "salario" ? 500_000n : column.key === "cartao" ? 200_000n : 10_000n,
  })), manualIncomeCents: 1_000n, manualBills: [], statements: [statement(), statement(1)], previews: [],
  sources: [0, 1].map(index => ({ id: "source-" + index, institution: index === 0 ? "nubank" as const : "mercado-pago" as const,
    lastSuccessfulSync: new Date("2027-01-03T12:00:00Z"), lastError: null, lastCompletedVersion: 3 })),
  settings: [{ key: "other-cards", amountCents: 999_999n }], registeredCards: registered(), ...changes };
}

describe("cartões cadastrados na projeção mensal", () => {
  it("substitui o agregado uma vez com prioridade manual por cartão e sem old other-cards", () => {
    const registry = registered();
    const original = input({ registeredCards: { ...registry,
      cards: [...registry.cards, { id: "card-2", name: "Cartão manual fictício", sourceId: null, accountId: null }],
      invoices: [invoice(0, { amountCents: 1_234n, manualAmountCents: 1_234n }), invoice(1),
        invoice(2, { amountCents: 5_000n, apiAmountCents: null, manualAmountCents: 5_000n, apiBillId: null, current: false })],
      coverage: { confirmed: true, cardIds: ["card-0", "card-1", "card-2"] },
    } });
    const before = structuredClone(original);
    const result = calculateMonthOverview(original);
    expect(result.cardBasis).toBe("registered-cards");
    expect(result.cardTotalCents).toBe(46_234n);
    expect(result.summary).toEqual({ incomeCents: 511_000n, projectedExpenseCents: 116_234n,
      projectedSurplusCents: 394_766n, coverage: "complete" });
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
    expect(result.notices.join(" ")).not.toContain("Sem cadastro de cobertura esperada");
    expect(original).toEqual(before);
  });

  it("manual zero vence API antiga e prévia parcial sem transformar zero em pagamento", () => {
    const original = input({ registeredCards: registered({ invoices: [
      invoice(0, { amountCents: 0n, manualAmountCents: 0n, current: false }), invoice(1),
    ] }), previews: [{ sourceId: "source-0", accountId: "account-0", accountLabel: "Fictício",
      totalCents: 12_345n, periodKey: month, observedVersion: 3, resolvedBillId: null, expectedClosingDate: null }] });
    const result = calculateMonthOverview(original);
    expect(result.cardBasis).toBe("registered-cards");
    expect(result.cardTotalCents).toBe(40_000n);
    expect(result.summary.coverage).toBe("complete");
    expect(result.summary.incomeCents).toBe(511_000n);
  });

  it("override global de Cartão vence cobertura individual incompleta e não soma detalhes", () => {
    const result = calculateMonthOverview(input({ registeredCards: registered({ invoices: [] }),
      settings: [{ key: "cartao", amountCents: 7_777n }] }));
    expect(result.cardBasis).toBe("manual-override");
    expect(result.cardTotalCents).toBe(7_777n);
    expect(result.cardNeedsReview).toBe(false);
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
  });

  it("antes de confirmar cobertura mantém o caminho anterior sem adicionar faturas individuais", () => {
    const result = calculateMonthOverview(input({ registeredCards: registered({
      coverage: { confirmed: false, cardIds: [] }, invoices: [invoice(0, { amountCents: 9_999n, manualAmountCents: 9_999n })],
    }), settings: [{ key: "other-cards", amountCents: 5_000n }] }));
    expect(result.cardBasis).toBe("apis-and-other-cards");
    expect(result.cardTotalCents).toBe(75_000n);
  });

  it.each([
    { label: "fatura ausente", invoices: [invoice()] },
    { label: "mesma conta/mês ambígua", invoices: [invoice(), invoice(1), invoice(1, { id: "invoice-duplicate" })] },
    { label: "API antiga", invoices: [invoice(0, { current: false }), invoice(1)] },
    { label: "revisão pendente", invoices: [invoice(0, { needsReview: true }), invoice(1)] },
    { label: "pagamento excedente", invoices: [invoice(0, { overpaidCents: 1n }), invoice(1)] },
    { label: "montante não disponível", invoices: [invoice(0, { apiAmountCents: null }), invoice(1)] },
    { label: "Bill diferente", invoices: [invoice(0, { apiBillId: "another-bill" }), invoice(1)] },
    { label: "outro mês", invoices: [invoice(0, { month: "2027-02", dueDate: "2027-02-10" }), invoice(1)] },
  ])("modo confirmado incompleto usa provisão sem voltar ao antigo agregado: $label", ({ invoices }) => {
    const result = calculateMonthOverview(input({ registeredCards: registered({ invoices }) }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardTotalCents).toBe(200_000n);
    expect(result.summary.coverage).toBe("incomplete");
    expect(result.cardNeedsReview).toBe(true);
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
  });

  it.each([["card-0"], ["card-1", "card-0"], ["card-0", "card-1", "removed-card"]])("recusa confirmação desatualizada ou não ordenada: %j", (...cardIds) => {
    const result = calculateMonthOverview(input({ registeredCards: registered({
      coverage: { confirmed: true, cardIds },
    }) }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.summary.coverage).toBe("incomplete");
  });

  it("novo cartão invalida a cobertura anterior mesmo que já tenha uma fatura", () => {
    const registry = registered();
    const result = calculateMonthOverview(input({ registeredCards: { ...registry,
      cards: [...registry.cards, { id: "new-card", name: "Novo fictício", sourceId: null, accountId: null }],
      invoices: [...registry.invoices, invoice(2, { cardId: "new-card", manualAmountCents: 2_000n, amountCents: 2_000n,
        apiAmountCents: null, apiBillId: null })],
    } }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardTotalCents).toBe(200_000n);
  });

  it("duas Bills oficiais ou prévia sem vínculo impedem usar API sem override manual", () => {
    for (const change of [
      { statements: [statement(), statement(0, { billId: "second-official" }), statement(1)] },
      { previews: [{ sourceId: "source-0", accountId: "account-0", accountLabel: "Fictício", totalCents: 1_000n,
        periodKey: month, observedVersion: 3, resolvedBillId: null, expectedClosingDate: null }] },
    ]) {
      const result = calculateMonthOverview(input(change));
      expect(result.cardBasis).toBe("sheet-fallback");
      expect(result.cardTotalCents).toBe(200_000n);
    }
  });

  it("não aceita API de fonte desativada ou valor diferente da observação atual", () => {
    const original = input();
    for (const change of [
      { sources: original.sources.map(source => ({ ...source, lastError: "bank_unavailable" })) },
      { statements: [statement(0, { totalCents: 30_001n }), statement(1)] },
    ]) {
      expect(calculateMonthOverview({ ...original, ...change }).cardBasis).toBe("sheet-fallback");
    }
  });

  it("não confunde Bill antiga preservada com dois candidatos oficiais da geração atual", () => {
    const result = calculateMonthOverview(input({ statements: [
      statement(0, { billId: "retained-old-bill", observedVersion: 2, totalCents: 29_999n }),
      statement(), statement(1),
    ] }));
    expect(result.cardBasis).toBe("registered-cards");
    expect(result.cardTotalCents).toBe(70_000n);
    expect(result.summary.coverage).toBe("complete");
    expect(result.cardRows.find(row => row.billId === "retained-old-bill")?.includedInCardTotal).toBe(false);
  });

  it("pagamentos parciais ou integrais não reduzem despesa nem criam receita", () => {
    const original = calculateMonthOverview(input());
    for (const paidCents of [10_000n, 30_000n]) {
      const result = calculateMonthOverview(input({ registeredCards: registered({
        invoices: [invoice(0, { paidCents }), invoice(1)],
      }) }));
      expect(result.summary).toEqual(original.summary);
      expect(result.cardTotalCents).toBe(70_000n);
    }
  });

  it("crédito oficial continua crédito no total de cartões e não nova receita", () => {
    const result = calculateMonthOverview(input({
      registeredCards: registered({ invoices: [invoice(0, { amountCents: -1_000n, apiAmountCents: -1_000n }), invoice(1)] }),
      statements: [statement(0, { totalCents: -1_000n }), statement(1)],
    }));
    expect(result.cardBasis).toBe("registered-cards");
    expect(result.cardTotalCents).toBe(39_000n);
    expect(result.summary.incomeCents).toBe(511_000n);
  });

  it("remove conta explicitamente vinculada da projeção 2027, preservando a despesa histórica 2026", () => {
    const manual = { id: "linked-manual-bill", description: "Fatura fictícia", categoryId: "cartao",
      amountCents: 30_000n, paidCents: 0n, dueDate: "2027-01-10" };
    const registry = registered({ linkedBillIds: [manual.id] });
    const result = calculateMonthOverview(input({ registeredCards: registry, manualBills: [manual] }));
    expect(result.plannedRows.some(row => row.manualBillId === manual.id)).toBe(false);
    expect(result.summary.projectedExpenseCents).toBe(140_000n);
    const historical = calculateMonthOverview(input({ month: "2026-12", registeredCards: registry,
      manualBills: [{ ...manual, dueDate: "2026-12-10" }] }));
    expect(historical.cardBasis).toBe("legacy");
    expect(historical.summary.projectedExpenseCents).toBe(30_000n);
    expect(historical.plannedRows).toHaveLength(1);
  });

  it("fatura atrasada de outro mês não é somada novamente ao mês selecionado", () => {
    const registry = registered();
    const result = calculateMonthOverview(input({ registeredCards: { ...registry, invoices: [
      ...registry.invoices, invoice(0, { id: "previous-invoice", month: "2026-12", dueDate: "2026-12-10", paidCents: 1_000n }),
    ] } }));
    expect(result.cardBasis).toBe("registered-cards");
    expect(result.cardTotalCents).toBe(70_000n);
  });
});
