import { describe, expect, it } from "vitest";
import { personalCardProjections, personalInstallmentCommitments } from "@/modules/overview/domain/personal-card-projection";
import { calculateMonthOverview } from "@/modules/overview/domain/month-overview";
import { projectInstallments, type InstallmentPlan, type InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import { attachPreviewCheck, previewCheckFingerprint } from "@/modules/banking/domain/preview-check";
import { subscriptionPreviewComposition } from "@/server/subscription-projection";
import { projectSubscriptionCommitments } from "@/modules/subscriptions/domain/subscription-projection";

const cardId = "00000000-0000-4000-8000-000000000091";
const today = "2026-12-07";
const originalDate = "2026-09-02";
type Input = Parameters<typeof personalCardProjections>[0];

function purchase(id: string, month: string, number: number): PurchaseView {
  return { id, origin: "api", sourceId: "source", accountId: "account", observedVersion: 3,
    cardId, cardName: "Cartão fictício", description: "Compra fictícia", purchaseDate: originalDate,
    transactionDate: originalDate, month, monthBasis: "forecast", amountCents: 50000n, reportedAmount: "500",
    roundedToCents: false, status: "PENDING", kind: "purchase", categoryId: "outros", providerCategory: null,
    apiBillId: null, invoiceId: null, installmentNumber: number, totalInstallments: 8, current: true,
    hasOverride: false, revision: 0, linkedManualId: null, needsReview: false,
    bankObservation: { amountCents: 50000n, month, billId: null, currency: "BRL", status: "PENDING", kind: "purchase", current: true, purchaseDate: originalDate },
    responsibility: { decision: "inherit", basis: "none", label: null, thirdPartyCents: 0n, personalCents: 50000n,
      needsReview: false, revision: 0, fingerprint: "a".repeat(64), planId: null } };
}
function plan(id = "plan"): InstallmentPlan {
  return { id, cardId, cardName: "Cartão fictício", description: "Plano fictício", categoryId: "outros",
    anchorMonth: "2027-01", anchorNumber: 2, totalInstallments: 8, installmentCents: 50000n,
    sourceId: null, accountId: null, transactionId: null, manualPurchaseId: "manual-anchor",
    manualOverride: true, active: true, revision: 1, needsReview: false,
    responsibility: { label: "Pessoa fictícia", amountCents: 50000n } };
}
function fixture(month = "2027-02", number = 3): Input & { purchases: PurchaseView[]; installments: InstallmentWorkspace } {
  const anchor = purchase("anchor", "2027-01", 2); anchor.linkedManualId = "manual-anchor";
  // The linked manual date must not replace the immutable bank series date used by the forecast.
  anchor.purchaseDate = "2027-01-01";
  anchor.responsibility = { ...anchor.responsibility!, basis: "plan", thirdPartyCents: 50000n, personalCents: 0n, label: "Pessoa fictícia", planId: "plan" };
  const member = purchase("future", month, number);
  const installments = { ...projectInstallments([plan()], [], month, today, 1), candidates: [] };
  return { month, today, installments, purchases: [anchor, member], statements: [],
    registry: { cards: [{ id: cardId, name: "Cartão fictício", sourceId: "source", accountId: "account" }], invoices: [],
      coverage: { confirmed: false, cardIds: [] }, linkedBillIds: [] },
    sources: [{ id: "source", institution: "mercado-pago", itemId: "item", lastSuccessfulSync: new Date("2026-12-07T12:00:00Z"),
      lastAttempt: null, lastError: null, lastCompletedVersion: 3 }],
    previews: [{ sourceId: "source", accountId: "account", accountLabel: "Cartão fictício", periodKey: month,
      totalCents: 50000n, reportedTotal: "500", roundedToCents: false, transactionIds: ["future"], excludedPaymentCount: 0,
      observedAt: new Date("2026-12-07T12:00:00Z"), observedVersion: 3, resolvedBillId: null, expectedClosingDate: null }] };
}
function changePlans(data: ReturnType<typeof fixture>, plans: InstallmentPlan[]) {
  data.installments = { ...projectInstallments(plans, [], data.month, today, 1), candidates: [] };
}
function member(data: ReturnType<typeof fixture>) { return data.purchases[1]!; }

describe("responsabilidade prevista de parcelas futuras", () => {
  it.each(["third-party", "partial", "own", "ambiguous"])("assinaturas preservam a divisão prevista da parcela: %s", mode => {
    const data = fixture();
    if (mode === "partial") { const partial = plan(); partial.responsibility!.amountCents = 20000n; changePlans(data, [partial]); }
    if (mode === "own") Object.assign(member(data).responsibility!, { decision: "own", basis: "purchase", revision: 1 });
    if (mode === "ambiguous") data.purchases[0]!.linkedManualId = null;
    const before = structuredClone(data);
    const projections = personalCardProjections(data);
    const composition = subscriptionPreviewComposition(data.month, data.registry.cards, data.previews, data.purchases,
      { installments: data.installments, today });
    const result = projectSubscriptionCommitments({ projections, composition,
      installments: personalInstallmentCommitments(data.installments, data.purchases, data.registry, data.month),
      occurrences: [{ subscriptionId: "service", name: "Serviço fictício", month: data.month, cardId,
        grossCents: 2500n, thirdPartyCents: 0n, personalCents: 2500n, thirdPartyLabel: null,
        state: "expected", purchaseIds: [], priceChanged: false }] });
    const expected = mode === "third-party" ? 2500n : mode === "partial" ? 32500n : mode === "own" ? 52500n : 50000n;
    expect(result.projections[0]?.amountCents).toBe(expected);
    if (mode === "ambiguous") expect(result.notices.length).toBeGreaterThan(0);
    else expect(result.commitments[0]?.amountCents).toBe(expected);
    expect(data).toEqual(before);
  });

  it.each([2, 3, 4, 5, 6, 7])("herda o plano só na projeção do mês %i, preservando compras e vínculos", number => {
    const data = fixture(`2027-${String(number).padStart(2, "0")}`, number + 1), before = structuredClone(data);
    expect(personalCardProjections(data)).toEqual([{ cardId, amountCents: 0n, thirdPartyCents: 50000n,
      forecastThirdPartyCents: 50000n, invoiceId: null, needsReview: false }]);
    expect(data).toEqual(before);
    expect(member(data).responsibility).toMatchObject({ basis: "none", thirdPartyCents: 0n, planId: null });
    expect(data.installments.forecasts[0]!.observedPurchaseId).toBeNull();
  });

  it("mantém provisão pessoal da planilha, sem reintroduzir o bruto integral do terceiro", () => {
    const data = fixture();
    const result = calculateMonthOverview({ ...data, registeredCards: data.registry, settings: [], manualBills: [], manualIncomeCents: 0n,
      cells: [{ month: data.month, key: "cartao", label: "Cartão", categoryId: "cartao", kind: "expense", state: "synced", amountCents: 30000n }],
      personalCardProjections: personalCardProjections(data),
      installmentCommitments: personalInstallmentCommitments(data.installments, data.purchases, data.registry, data.month) });
    expect(result).toMatchObject({ cardTotalCents: 30000n, cardBasis: "sheet-fallback", cardExportEligible: true });
  });

  it("aceita a âncora API por identidade exata sem depender de uma compra manual", () => {
    const data = fixture(); const apiPlan = plan();
    Object.assign(apiPlan, { sourceId: "source", accountId: "account", transactionId: "anchor", manualPurchaseId: null, manualOverride: false });
    data.purchases[0]!.linkedManualId = null; changePlans(data, [apiPlan]);
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 0n, forecastThirdPartyCents: 50000n, needsReview: false });
  });

  it("preserva outras compras próprias do mesmo preview e divisão parcial do plano", () => {
    const data = fixture(); const own = purchase("own", data.month, 1); own.amountCents = own.bankObservation!.amountCents = 7000n;
    own.totalInstallments = null; own.installmentNumber = null; data.purchases.push(own);
    data.previews = [{ ...data.previews[0]!, totalCents: 57000n, transactionIds: ["future", "own"] }];
    const partial = plan(); partial.responsibility!.amountCents = 20000n; changePlans(data, [partial]);
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 37000n, thirdPartyCents: 20000n, forecastThirdPartyCents: 20000n });
  });

  it.each(["own", "third-party", "inherit"] as const)("respeita a decisão explícita %s e o padrão restaurado", decision => {
    const data = fixture(); const row = member(data);
    Object.assign(row.responsibility!, { decision, basis: decision === "inherit" ? "none" : "purchase", revision: 2,
      thirdPartyCents: decision === "third-party" ? 10000n : 0n, personalCents: decision === "third-party" ? 40000n : 50000n });
    const expected = decision === "own" ? 50000n : decision === "third-party" ? 40000n : 0n;
    expect(personalCardProjections(data)[0]?.amountCents).toBe(expected);
    if (decision !== "inherit") expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
  });

  it("vínculo canônico existente prevalece, mesmo quando o plano possui outra divisão", () => {
    const data = fixture(); const row = member(data);
    Object.assign(row.responsibility!, { basis: "plan", planId: "plan", thirdPartyCents: 10000n, personalCents: 40000n });
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 40000n, thirdPartyCents: 10000n });
    expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
  });

  it("não remapeia uma parcela que já tem outro vínculo explícito", () => {
    const data = fixture(); data.installments.forecasts[0]!.observedPurchaseId = "linked-elsewhere";
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 50000n, needsReview: true });
  });

  it("fatura oficial não recebe atribuição herdada de uma previsão sem vínculo", () => {
    const data = fixture(); const row = member(data); const preview = data.previews[0]!;
    data.previews = [];
    data.statements = [{ ...preview, billId: "bill", dueDate: "2027-02-10", closingDate: null, currency: "BRL" }];
    data.registry.invoices = [{ id: "invoice", cardId, month: data.month, amountCents: 50000n, apiAmountCents: 50000n,
      manualAmountCents: null, dueDate: "2027-02-10", apiBillId: "bill", paidCents: 0n, overpaidCents: 0n,
      current: true, needsReview: false, linkedBillId: null }];
    row.apiBillId = row.bankObservation!.billId = "bill"; row.status = row.bankObservation!.status = "POSTED";
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 50000n, thirdPartyCents: 0n, invoiceId: "invoice" });
    expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
  });

  it.each(["month", "posted", "bill", "missing-today", "unassigned"])("não herda fora da previsão futura pendente: %s", state => {
    const data = fixture(); const row = member(data);
    if (state === "month") data.today = "2027-02-01";
    if (state === "posted") row.status = row.bankObservation!.status = "POSTED";
    if (state === "bill") row.apiBillId = row.bankObservation!.billId = "bill";
    if (state === "missing-today") delete data.today;
    if (state === "unassigned") data.previews = [{ ...data.previews[0]!, periodKey: "unassigned" }];
    expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
    expect(personalCardProjections(data)[0]?.amountCents ?? 50000n).toBe(50000n);
  });

  it.each(["source", "account", "date", "number", "total", "amount", "anchor-identity"])("campos semelhantes não substituem prova de série: %s", field => {
    const data = fixture(); const row = member(data);
    if (field === "source") row.sourceId = "other";
    if (field === "account") row.accountId = "other";
    if (field === "date") row.bankObservation!.purchaseDate = "2026-09-03";
    if (field === "number") row.installmentNumber = 4;
    if (field === "total") row.totalInstallments = 9;
    if (field === "amount") row.amountCents = row.bankObservation!.amountCents = 49999n;
    if (field === "anchor-identity") data.purchases[0]!.linkedManualId = null;
    expect(personalCardProjections(data)[0]?.amountCents).toBe(50000n);
    expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
  });

  it.each(["anchor-stale", "anchor-date", "candidate-date", "anchor-override", "plan-review"])("base incompleta exige conferência e conserva bruto: %s", field => {
    const data = fixture(); const anchor = data.purchases[0]!;
    if (field === "anchor-stale") anchor.bankObservation!.current = false;
    if (field === "anchor-date") delete anchor.bankObservation!.purchaseDate;
    if (field === "candidate-date") delete member(data).bankObservation!.purchaseDate;
    if (field === "anchor-override") anchor.amountCents = 45000n;
    if (field === "plan-review") data.installments.plans[0]!.needsReview = true;
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 50000n, thirdPartyCents: 0n, needsReview: true });
  });

  it("exige um candidato por parcela, incluindo outras linhas ainda fora do preview", () => {
    const data = fixture(); data.purchases.push(purchase("another", data.month, 3));
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 50000n, needsReview: true });
  });

  it("exige um plano por candidato, incluindo plano próprio e plano sem âncora comprovada", () => {
    const data = fixture(); const competing = plan("competing"); competing.responsibility = null;
    competing.manualPurchaseId = "unconfirmed-anchor"; changePlans(data, [plan(), competing]);
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 50000n, needsReview: true });
  });

  it("não confunde duas séries da mesma data e valor com números ou âncoras diferentes", () => {
    const data = fixture(); const competing = plan("competing"); competing.anchorMonth = "2026-12";
    changePlans(data, [plan(), competing]);
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 0n, needsReview: false });
  });

  it("não reaplica divisão em total conferido menor nem em compra retirada da prévia", () => {
    const data = fixture(); const raw = data.previews[0]!;
    data.previews = [attachPreviewCheck(raw, { totalCents: 40000n, basisFingerprint: previewCheckFingerprint(raw), checkedOn: today, revision: 1 }, true)];
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 40000n, needsReview: true });
    data.previews = [{ ...raw, transactionIds: [], receivedTransactionIds: ["future"], totalCents: 0n, originalTotalCents: 50000n }];
    expect(personalCardProjections(data)[0]?.amountCents).toBe(0n);
    expect(personalCardProjections(data)[0]?.forecastThirdPartyCents).toBeUndefined();
  });

  it("não usa nome e valor isolados nem decide pelo título do plano", () => {
    const data = fixture(); data.purchases[0]!.description = "Descrição bancária diferente";
    data.installments.plans[0]!.description = "Título local diferente";
    expect(personalCardProjections(data)[0]?.amountCents).toBe(0n);
    member(data).installmentNumber = null; member(data).totalInstallments = null;
    expect(personalCardProjections(data)[0]?.amountCents).toBe(50000n);
  });
});
