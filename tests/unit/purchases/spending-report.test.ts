import { describe, expect, it } from "vitest";
import { calculateSpendingReport, type SpendingReportInput } from "@/modules/purchases/domain/spending-report";
import { EXPENSE_PLAN_KEYS, type DirectExpenseView, type PurchaseView, type SpendingWorkspace } from "@/modules/purchases/domain/purchase";
import type { SheetStoredCell } from "@/modules/sheets/application/sheets-repository";

const month = "2027-01";
const fingerprints = Object.fromEntries(EXPENSE_PLAN_KEYS.map((key, index) => [key, String(index + 1).repeat(64)]));
function purchase(changes: Partial<PurchaseView> = {}): PurchaseView {
  return { id: "transaction-fictitious-1", origin: "api", sourceId: "source-fictitious", accountId: "account-fictitious",
    observedVersion: 3, cardId: "card-fictitious", cardName: "Cartão fictício", description: "Compra fictícia",
    purchaseDate: "2026-12-20", transactionDate: "2026-12-21", month, monthBasis: "official",
    amountCents: 10_000n, reportedAmount: "100", roundedToCents: false, status: "POSTED", kind: "purchase",
    categoryId: "alimentacao", providerCategory: "Food", apiBillId: "bill-fictitious", invoiceId: "invoice-fictitious",
    installmentNumber: 1, totalInstallments: 3, current: true, hasOverride: false, revision: 1,
    linkedManualId: null, needsReview: false, ...changes };
}
function direct(changes: Partial<DirectExpenseView> = {}): DirectExpenseView {
  return { billId: "direct-fictitious", description: "Conta fictícia", month, categoryId: "moradia",
    amountCents: 12_000n, planKey: "agua", confirmed: true, revision: 1, linkedToInvoice: false, ...changes };
}
function input(changes: Partial<SpendingWorkspace> = {}, extra: Partial<SpendingReportInput> = {}): SpendingReportInput {
  const keys = EXPENSE_PLAN_KEYS.filter(key => key !== "adicionais");
  const cells: SheetStoredCell[] = keys.map((key, index) => ({
    sourceId: "sheet-fictitious", month, key, label: key, kind: "expense", categoryId: key,
    cell: String.fromCharCode(68 + index) + "2", amountCents: 10_000n, baseCents: 10_000n,
    remoteCents: 10_000n, writable: true, state: "synced", revision: 1,
  }));
  return { month, cells, workspace: { month, purchases: [], directExpenses: [], targets: [], coverage: [], notices: [],
    fingerprints: { ...fingerprints }, ...changes }, ...extra };
}
function confirmed(workspace: SpendingWorkspace): SpendingWorkspace {
  return { ...workspace, coverage: EXPENSE_PLAN_KEYS.map(key => ({
    key, confirmed: true, fingerprint: workspace.fingerprints![key]!, revision: 1,
  })) };
}
function complete(changes: Partial<SpendingWorkspace> = {}, extra: Partial<SpendingReportInput> = {}) {
  const value = input(changes, extra);
  value.workspace = confirmed(value.workspace);
  return value;
}
function row(report: ReturnType<typeof calculateSpendingReport>, key = "cartao") {
  return report.rows.find(entry => entry.key === key)!;
}

describe("previsto e realizado", () => {
  it("usa apenas compras POSTED e estornos conhecidos; pizza contém débitos positivos", () => {
    const report = calculateSpendingReport(complete({ purchases: [
      purchase(), purchase({ id: "refund-fictitious", amountCents: -2_000n, kind: "refund", categoryId: "outros" }),
    ] }));
    expect(row(report)).toMatchObject({ plannedCents: 10_000n, debitCents: 10_000n, creditCents: 2_000n,
      actualCents: 8_000n, coverage: "complete", varianceCents: 2_000n, fingerprint: fingerprints.cartao });
    expect(report.confirmedDebitCents).toBe(10_000n);
    expect(report.confirmedCreditCents).toBe(2_000n);
    expect(report.confirmedNetCents).toBe(8_000n);
    expect(report.chartCategories).toEqual([{ id: "alimentacao", label: "Alimentação", amountCents: 10_000n }]);
    expect(report.overallCoverage).toBe("complete");
  });

  it("planejamento atual e alvos manuais não comprovam consumo", () => {
    const report = calculateSpendingReport(input({ targets: [{ key: "cartao", amountCents: 9_999n, revision: 1, active: true }] }));
    expect(row(report)).toMatchObject({ plannedCents: 9_999n, actualCents: null, coverage: "none", varianceCents: null });
    expect(report.confirmedDebitCents).toBe(0n);
    expect(report.chartCategories).toEqual([]);
    expect(report.notices.join(" ")).toContain("planejamento atual");
  });

  it("completar cobertura vazia declara zero explícito sem criar compra", () => {
    const report = calculateSpendingReport(complete());
    expect(row(report)).toMatchObject({ actualCents: 0n, debitCents: 0n, creditCents: 0n, coverage: "complete", varianceCents: 10_000n });
    expect(report.chartCategories).toEqual([]);
  });

  it("PENDING não vira realizado nem cobertura completa mesmo com confirmação anterior", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase({ status: "PENDING", monthBasis: "forecast" })] }));
    expect(row(report)).toMatchObject({ debitCents: 0n, actualCents: null, coverage: "partial", varianceCents: null });
    expect(report.chartCategories).toEqual([]);
  });

  it("POSTED sem competência oficial ou manual vai para revisão sem usar data da compra", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase({ month: null, monthBasis: "unknown", purchaseDate: "2027-01-02" })] }));
    expect(row(report)).toMatchObject({ actualCents: null, coverage: "review", varianceCents: null });
    expect(report.confirmedDebitCents).toBe(0n);
  });

  it("pagamentos não geram consumo nem bloqueiam cobertura, mesmo pendentes ou sem mês", () => {
    const report = calculateSpendingReport(complete({ purchases: [
      purchase({ kind: "payment", amountCents: -10_000n }),
      purchase({ id: "pending-payment", kind: "payment", status: "PENDING", month: null, monthBasis: "unknown" }),
    ] }));
    expect(row(report)).toMatchObject({ actualCents: 0n, coverage: "complete" });
    expect(report.confirmedDebitCents).toBe(0n);
    expect(report.confirmedCreditCents).toBe(0n);
  });

  it.each([
    { kind: "unknown" as const }, { amountCents: null }, { amountCents: -1n },
    { current: false }, { needsReview: true }, { status: "POSTED" as const, monthBasis: "forecast" as const },
  ])("preserva revisão sem fabricar consumo em %o", change => {
    const report = calculateSpendingReport(complete({ purchases: [purchase(change)] }));
    expect(row(report)).toMatchObject({ actualCents: null, coverage: "review", varianceCents: null });
    expect(report.chartCategories).toEqual([]);
  });

  it("aceita confirmação manual completa de compra antiga, mas não ajuste só de categoria", () => {
    const report = calculateSpendingReport(complete({ purchases: [
      purchase({ current: false, hasOverride: true, monthBasis: "manual", categoryId: "lazer" }),
      purchase({ id: "category-only", current: false, hasOverride: true, needsReview: true, categoryId: "saude" }),
    ] }));
    expect(row(report)).toMatchObject({ debitCents: 10_000n, actualCents: 10_000n, coverage: "review", varianceCents: null });
    expect(report.chartCategories).toEqual([{ id: "lazer", label: "Lazer", amountCents: 10_000n }]);
  });

  it("sem categoria permanece no subtotal e na pizza, com cobertura em revisão", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase({ categoryId: "sem-categoria" })] }));
    expect(row(report)).toMatchObject({ debitCents: 10_000n, actualCents: 10_000n, coverage: "review", varianceCents: null });
    expect(report.chartCategories).toEqual([{ id: "sem-categoria", label: "Sem categoria", amountCents: 10_000n }]);
  });

  it("conta direta exige confirmação de gasto e não soma outra vez uma fatura vinculada", () => {
    const unconfirmed = calculateSpendingReport(complete({ directExpenses: [direct({ confirmed: false })] }));
    expect(row(unconfirmed, "agua")).toMatchObject({ plannedCents: 12_000n, actualCents: null, coverage: "partial" });
    const report = calculateSpendingReport(complete({ purchases: [purchase()], directExpenses: [
      direct(), direct({ billId: "matched-invoice-liability", amountCents: 99_999n, linkedToInvoice: true, planKey: null }),
    ] }));
    expect(row(report, "agua")).toMatchObject({ plannedCents: 12_000n, debitCents: 12_000n, actualCents: 12_000n, varianceCents: 0n });
    expect(row(report, "adicionais").plannedCents).toBe(0n);
    expect(report.confirmedDebitCents).toBe(22_000n);
  });

  it("um vínculo explícito de conta a água usa maior previsão uma vez; alvo manual vence inclusive zero", () => {
    const original = input({ directExpenses: [direct()] });
    expect(row(calculateSpendingReport(original), "agua").plannedCents).toBe(12_000n);
    for (const amountCents of [0n, 5_000n]) {
      const report = calculateSpendingReport(complete({ directExpenses: [direct()],
        targets: [{ key: "agua", amountCents, active: true, revision: 2 }] }));
      expect(row(report, "agua").plannedCents).toBe(amountCents);
      expect(row(report, "agua").varianceCents).toBe(amountCents - 12_000n);
      expect(report.confirmedDebitCents).toBe(12_000n);
    }
  });

  it("contas sem vínculo de envelope compõem adicionais, sem inferir água pela categoria", () => {
    const report = calculateSpendingReport(complete({ directExpenses: [direct({ planKey: null, categoryId: "moradia" })] }));
    expect(row(report, "agua")).toMatchObject({ plannedCents: 10_000n, debitCents: 0n });
    expect(row(report, "adicionais")).toMatchObject({ plannedCents: 12_000n, debitCents: 12_000n });
  });

  it("fatura não é compra e diferença de composição não gera residual fictício", () => {
    const totals = [{ id: "invoice-fictitious", cardId: "card-fictitious", month, amountCents: 100_000n, current: true, needsReview: false }];
    const empty = calculateSpendingReport(complete({}, { invoiceTotals: totals }));
    expect(row(empty)).toMatchObject({ actualCents: null, coverage: "review" });
    const report = calculateSpendingReport(complete({ purchases: [purchase()] }, { invoiceTotals: totals }));
    expect(report.confirmedDebitCents).toBe(10_000n);
    expect(row(report)).toMatchObject({ actualCents: 10_000n, coverage: "review", varianceCents: null });
    expect(report.chartCategories[0]?.amountCents).toBe(10_000n);
  });

  it("vínculo explícito API/manual exclui a cópia manual e preserva namespaces de IDs", () => {
    const manual = purchase({ id: "manual-fictitious", origin: "manual", sourceId: null, accountId: null, monthBasis: "manual" });
    const report = calculateSpendingReport(complete({ purchases: [purchase({ linkedManualId: manual.id }), manual] }));
    expect(report.confirmedDebitCents).toBe(10_000n);
    const colliding = calculateSpendingReport(complete({ purchases: [purchase(), { ...manual, id: purchase().id }] }));
    expect(colliding.confirmedDebitCents).toBe(20_000n);
  });

  it("mesmo UUID em contas distintas não é deduplicado sem vínculo explícito", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase(), purchase({ accountId: "another-account" })] }));
    expect(report.confirmedDebitCents).toBe(20_000n);
  });

  it("recusa identidade duplicada exata para não somar duas vezes", () => {
    expect(() => calculateSpendingReport(input({ purchases: [purchase(), purchase()] }))).toThrow();
    expect(() => calculateSpendingReport(input({ directExpenses: [direct(), direct()] }))).toThrow();
  });

  it("novo POSTED invalida token anterior; repetir o mesmo snapshot não duplica e preserva categoria local", () => {
    const value = complete({ purchases: [purchase({ status: "PENDING", monthBasis: "forecast", categoryId: "lazer", hasOverride: true })] });
    const posted = { ...value, workspace: { ...value.workspace,
      purchases: [purchase({ status: "POSTED", monthBasis: "official", categoryId: "lazer", hasOverride: true })],
      fingerprints: { ...fingerprints, cartao: "f".repeat(64) },
    } };
    const before = structuredClone(posted);
    const result = calculateSpendingReport(posted);
    expect(row(result)).toMatchObject({ debitCents: 10_000n, actualCents: 10_000n, coverage: "partial",
      varianceCents: null, fingerprint: "f".repeat(64) });
    expect(result.chartCategories).toEqual([{ id: "lazer", label: "Lazer", amountCents: 10_000n }]);
    expect(calculateSpendingReport(posted)).toEqual(result);
    expect(posted).toEqual(before);
  });

  it("sem fingerprint autoritativo a confirmação não é conclusiva", () => {
    const value = complete({ purchases: [purchase()] });
    delete value.workspace.fingerprints;
    const report = calculateSpendingReport(value);
    expect(row(report).coverage).toBe("partial");
    expect(row(report).varianceCents).toBeNull();
    expect(row(report).fingerprint).toBe("");
  });

  it("usa faturas e planejamento do snapshot autoritativo, não leituras externas de outra versão", () => {
    const value = complete({ purchases: [purchase()], planningCells: [
      { month, key: "cartao", kind: "expense", amountCents: 5_000n, state: "synced" },
    ], invoiceTotals: [{ id: "invoice-fictitious", cardId: "card-fictitious", month,
      amountCents: 20_000n, current: true, needsReview: false, apiBillId: "bill-fictitious", manualAmountCents: null }],
    }, { invoiceTotals: [{ id: "invoice-fictitious", cardId: "card-fictitious", month,
      amountCents: 10_000n, current: true, needsReview: false }] });
    const report = calculateSpendingReport(value);
    expect(row(report)).toMatchObject({ plannedCents: 5_000n, actualCents: 10_000n, coverage: "review", varianceCents: null });
  });

  it("snapshot vazio é autoritativo e não recupera planejamento ou faturas de outra leitura", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase()], planningCells: [], invoiceTotals: [] },
      { invoiceTotals: [{ id: "invoice-fictitious", cardId: "card-fictitious", month,
        amountCents: 100_000n, current: true, needsReview: false }] }));
    expect(row(report)).toMatchObject({ plannedCents: null, actualCents: 10_000n, coverage: "complete", varianceCents: null });
    expect(report.plannedTotalCents).toBeNull();
  });

  it("estorno isolado é crédito separado, sem fatia negativa ou renda", () => {
    const report = calculateSpendingReport(complete({ purchases: [purchase({ kind: "refund", amountCents: -10_000n })] }));
    expect(report.confirmedDebitCents).toBe(0n);
    expect(report.confirmedCreditCents).toBe(10_000n);
    expect(report.confirmedNetCents).toBe(-10_000n);
    expect(report.chartCategories).toEqual([]);
  });

  it("preserva inteiros acima de 2^53 e planejamento ausente não vira orçamento zero", () => {
    const amountCents = 9_007_199_254_740_993n;
    const report = calculateSpendingReport(complete({ purchases: [purchase({ amountCents })] }));
    expect(report.confirmedDebitCents).toBe(amountCents);
    expect(row(report).varianceCents).toBe(10_000n - amountCents);
    const noPlan = calculateSpendingReport(complete({ purchases: [purchase()] }, { cells: [] }));
    expect(row(noPlan).plannedCents).toBeNull();
    expect(noPlan.plannedTotalCents).toBeNull();
    expect(row(noPlan).varianceCents).toBeNull();
  });
});
