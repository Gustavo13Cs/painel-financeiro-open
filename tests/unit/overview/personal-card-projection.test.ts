import { describe, expect, it } from "vitest";
import { personalCardProjections, personalInstallmentCommitments } from "@/modules/overview/domain/personal-card-projection";
import { projectInstallments, type InstallmentPlan } from "@/modules/installments/domain/installment-plan";
import { calculateMonthOverview } from "@/modules/overview/domain/month-overview";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import { attachPreviewCheck, previewCheckFingerprint } from "@/modules/banking/domain/preview-check";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";

type ReadInput = Parameters<typeof personalCardProjections>[0];
type Input = Omit<ReadInput, "sources" | "previews" | "statements" | "purchases"> & {
  sources: ReadInput["sources"][number][]; previews: ReadInput["previews"][number][];
  statements: ReadInput["statements"][number][]; purchases: PurchaseView[];
};
const month = "2027-01";
function input(): Input {
  return { month, registry: { cards: [{ id: "card", name: "Cartão fictício", sourceId: "source", accountId: "account" }],
    invoices: [], coverage: { confirmed: false, cardIds: [] }, linkedBillIds: [] },
  sources: [{ id: "source", institution: "nubank", itemId: "item", lastSuccessfulSync: new Date("2026-12-01T12:00:00Z"),
    lastAttempt: null, lastError: null, lastCompletedVersion: 4 }], statements: [], purchases: [purchase()],
  previews: [{ sourceId: "source", accountId: "account", accountLabel: "Cartão fictício", periodKey: month,
    totalCents: 70000n, reportedTotal: "700", roundedToCents: false, transactionIds: ["purchase"],
    excludedPaymentCount: 0, observedAt: new Date("2026-12-01T12:00:00Z"), observedVersion: 4,
    resolvedBillId: null, expectedClosingDate: null }] };
}
function purchase(changes: Partial<PurchaseView> = {}): PurchaseView {
  return { id: "purchase", origin: "api", sourceId: "source", accountId: "account", observedVersion: 4,
    cardId: "card", cardName: "Cartão fictício", description: "Compra fictícia", purchaseDate: "2026-12-01",
    transactionDate: "2026-12-01", month, monthBasis: "forecast", amountCents: 50000n, reportedAmount: "500",
    roundedToCents: false, status: "PENDING", kind: "purchase", categoryId: "outros", providerCategory: null,
    apiBillId: null, invoiceId: null, installmentNumber: 2, totalInstallments: 4, current: true,
    hasOverride: false, revision: 0, linkedManualId: null, needsReview: false,
    bankObservation: { amountCents: 50000n, month, billId: null, currency: "BRL", status: "PENDING", kind: "purchase", current: true },
    responsibility: { decision: "third-party", basis: "purchase", label: "Pessoa fictícia", thirdPartyCents: 50000n,
      personalCents: 0n, needsReview: false, revision: 1, fingerprint: "a".repeat(64), planId: null }, ...changes };
}
describe("parte pessoal de faturas com composição exata", () => {
  it("retira terceiro uma vez do bruto, preservando os dados de entrada", () => {
    const data = input(), before = structuredClone(data);
    expect(personalCardProjections(data)).toEqual([{ cardId: "card", amountCents: 20000n, thirdPartyCents: 50000n, invoiceId: null, needsReview: false }]);
    expect(data).toEqual(before);
  });
  it("usa o total conferido sem inventar a compra da diferença", () => {
    const data = input(); data.previews[0] = attachPreviewCheck(data.previews[0]!, { totalCents: 71000n,
      basisFingerprint: previewCheckFingerprint(data.previews[0]!), checkedOn: "2026-12-01", revision: 1 }, true);
    expect(personalCardProjections(data)[0]?.amountCents).toBe(21000n);
    data.previews[0]!.check!.current = false;
    expect(personalCardProjections(data)[0]?.amountCents).toBe(20000n);
  });
  it.each(["sourceId", "accountId", "cardId", "id"] as const)("exige identidade %s da compra presente no agregado", field => {
    const data = input(); data.purchases[0] = purchase({ [field]: "outro" });
    expect(personalCardProjections(data)[0]?.amountCents).toBe(70000n);
  });
  it("usa membros recebidos mesmo quando um cancelamento local alterou a prévia", () => {
    const data = input(); Object.assign(data.previews[0]!, { totalCents: 20000n, originalTotalCents: 70000n,
      transactionIds: [], receivedTransactionIds: ["purchase"] });
    expect(personalCardProjections(data)[0]?.amountCents).toBe(20000n);
  });
  it("não ressuscita uma compra própria retirada por cancelamento", () => {
    const data = input(); data.purchases[0]!.responsibility!.thirdPartyCents = 0n;
    Object.assign(data.previews[0]!, { totalCents: 20000n, originalTotalCents: 70000n,
      transactionIds: [], receivedTransactionIds: ["purchase"] });
    expect(personalCardProjections(data)[0]?.amountCents).toBe(20000n);
    data.previews[0]!.cancelledAdjustmentNeedsReview = true;
    expect(personalCardProjections(data)[0]?.needsReview).toBe(true);
  });
  it("abate apenas terceiros que continuam na prévia após a retirada", () => {
    const data = input(); Object.assign(data.previews[0]!, { totalCents: 50000n, originalTotalCents: 70000n,
      transactionIds: ["purchase"], receivedTransactionIds: ["purchase", "withdrawn-own"] });
    expect(personalCardProjections(data)[0]?.amountCents).toBe(0n);
    const raw = { ...data.previews[0]!, totalCents: 70000n, transactionIds: ["purchase", "withdrawn-own"] };
    data.previews[0] = { ...data.previews[0]!, check: { totalCents: 71000n,
      basisFingerprint: previewCheckFingerprint(raw), checkedOn: "2026-12-01", revision: 1, current: true, matchedByApi: false } };
    expect(personalCardProjections(data)[0]?.amountCents).toBe(21000n);
  });
  it.each(["stale", "currency", "review", "month", "payment"])("divisão %s não autoriza abatimento nem exportação", state => {
    const data = input(), row = data.purchases[0]!;
    if (state === "stale") row.bankObservation!.current = false;
    if (state === "currency") row.bankObservation!.currency = "USD";
    if (state === "review") row.responsibility!.needsReview = true;
    if (state === "month") row.bankObservation!.month = "2027-02";
    if (state === "payment") row.bankObservation!.kind = "payment";
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 70000n, thirdPartyCents: 0n, needsReview: true });
  });
  it("não usa fontes com falha ou prévia não retornada na consulta atual", () => {
    const data = input(); data.sources[0]!.lastError = "failed";
    expect(personalCardProjections(data)).toEqual([]);
    data.sources[0]!.lastError = null; data.previews[0]!.observedVersion = 3;
    expect(personalCardProjections(data)).toEqual([]);
  });
  it("ambiguidade de responsabilidade com parte zero ainda impede exportação", () => {
    const data = input(); Object.assign(data.purchases[0]!.responsibility!, { needsReview: true, thirdPartyCents: 0n });
    expect(personalCardProjections(data)[0]?.needsReview).toBe(true);
  });
  it("total conferido menor ou compra retirada não autoriza descontar o terceiro novamente", () => {
    const data = input(), raw = data.previews[0]!;
    data.previews[0] = attachPreviewCheck(raw, { totalCents: 60000n, basisFingerprint: previewCheckFingerprint(raw),
      checkedOn: "2026-12-01", revision: 1 }, true);
    expect(personalCardProjections(data)[0]).toMatchObject({ amountCents: 60000n, thirdPartyCents: 0n, needsReview: true });
    Object.assign(data.previews[0]!, { receivedTransactionIds: ["purchase"], transactionIds: [] });
    data.previews[0]!.check!.totalCents = 71000n;
    expect(personalCardProjections(data)[0]?.needsReview).toBe(true);
  });
  it("não escolhe entre Bill e prévia sem vínculo", () => {
    const data = input(); data.statements.push({ ...data.previews[0]!, billId: "bill", dueDate: "2027-01-10", closingDate: null, currency: "BRL" });
    expect(personalCardProjections(data)).toEqual([]);
  });
  it("fatura oficial exige Bill exato e mantém o bruto da fatura", () => {
    const data = input(); const preview = data.previews[0]!;
    data.previews = []; data.statements = [{ ...preview, billId: "bill", dueDate: "2027-01-10", closingDate: null, currency: "BRL" }];
    data.registry.invoices = [{ id: "invoice", cardId: "card", month, amountCents: 70000n, apiAmountCents: 70000n,
      manualAmountCents: null, dueDate: "2027-01-10", apiBillId: "bill", paidCents: 0n, overpaidCents: 0n,
      current: true, needsReview: false, linkedBillId: null }];
    data.purchases[0]!.bankObservation!.billId = "other-bill";
    expect(personalCardProjections(data)[0]?.amountCents).toBe(70000n);
    data.purchases[0]!.bankObservation!.billId = "bill";
    expect(personalCardProjections(data)[0]).toMatchObject({ invoiceId: "invoice", amountCents: 20000n });
    expect(data.registry.invoices[0]!.amountCents).toBe(70000n);
  });
  it("prévia pessoal é piso conservador, sem descontar novamente a planilha pessoal", () => {
    const data = input();
    const calculate = (fallback: bigint) => calculateMonthOverview({ ...data,
      registeredCards: data.registry, personalCardProjections: personalCardProjections(data), manualIncomeCents: 0n, manualBills: [], settings: [],
      cells: SHEET_COLUMNS.map(column => ({ month, key: column.key, label: column.label, categoryId: column.key,
        kind: column.kind, state: "synced", amountCents: column.key === "cartao" ? fallback : 0n })) });
    expect(calculate(10000n)).toMatchObject({ cardTotalCents: 20000n, cardBasis: "personal-card-forecast", cardExportEligible: true });
    expect(calculate(30000n)).toMatchObject({ cardTotalCents: 30000n, cardBasis: "sheet-fallback", cardExportEligible: true });
    expect(calculate(20000n).summary.coverage).toBe("incomplete");
  });
  it("detalhe mensal exibe o total conferido, bruto da conexão e parte pessoal separados", () => {
    const data = input(); data.previews[0] = attachPreviewCheck(data.previews[0]!, { totalCents: 71000n,
      basisFingerprint: previewCheckFingerprint(data.previews[0]!), checkedOn: "2026-12-01", revision: 1 }, true);
    const state = calculateMonthOverview({ ...data, registeredCards: data.registry, cells: [], settings: [],
      manualIncomeCents: 0n, manualBills: [], personalCardProjections: personalCardProjections(data) });
    expect(state.cardRows[0]).toMatchObject({ amountCents: 71000n, receivedAmountCents: 70000n,
      ownerCheckedOn: "2026-12-01", thirdPartyAmountCents: 50000n, personalAmountCents: 21000n });
    data.previews[0]!.check!.current = false;
    const changed = calculateMonthOverview({ ...data, registeredCards: data.registry, cells: [], settings: [],
      manualIncomeCents: 0n, manualBills: [], personalCardProjections: personalCardProjections(data) });
    expect(changed.cardRows[0]?.amountCents).toBe(70000n);
    expect(changed.cardRows[0]?.ownerCheckedOn).toBeUndefined();
  });
  it("não transfere a divisão de janeiro para uma prévia sem período da mesma conta", () => {
    const data = input(); data.previews.push({ ...data.previews[0]!, periodKey: "unassigned", totalCents: 9000n });
    const state = calculateMonthOverview({ ...data, registeredCards: data.registry, cells: [], settings: [],
      manualIncomeCents: 0n, manualBills: [], personalCardProjections: personalCardProjections(data) });
    expect(state.cardRows.find(row => row.key.endsWith("/2027-01"))?.thirdPartyAmountCents).toBe(50000n);
    expect(state.cardRows.find(row => row.key.endsWith("/unassigned"))?.thirdPartyAmountCents).toBeUndefined();
  });
  it("parcela futura integral de terceiro tem piso pessoal zero", () => {
    const data = input();
    const state = calculateMonthOverview({ month, registeredCards: data.registry, personalCardProjections: [],
      installmentCommitments: [{ cardId: "card", amountCents: 0n, needsReview: false }],
      cells: [], sources: [], statements: [], previews: [], settings: [], manualIncomeCents: 0n, manualBills: [] });
    expect(state.cardTotalCents).toBe(0n);
    expect(state.cardExportEligible).toBe(true);
  });
  it("decisão da compra vinculada prevalece sobre o padrão do plano no piso", () => {
    const data = input();
    const cardId = "00000000-0000-4000-8000-000000000091";
    data.registry.cards[0]!.id = cardId; data.purchases[0]!.cardId = cardId;
    const plan: InstallmentPlan = { id: "plan", cardId, cardName: "Cartão fictício", description: "Plano fictício",
      categoryId: "outros", anchorMonth: "2026-12", anchorNumber: 1, totalInstallments: 4, installmentCents: 50000n,
      sourceId: "source", accountId: "account", transactionId: "anchor", manualPurchaseId: null, manualOverride: false,
      active: true, revision: 1, needsReview: false, responsibility: null };
    const project = () => ({ ...projectInstallments([plan], [{ planId: "plan", installmentNumber: 2,
      sourceId: "source", accountId: "account", transactionId: "purchase", month, amountCents: 50000n,
      status: "PENDING", current: true, needsReview: false }], month, "2026-12-01", 3), candidates: [] });
    expect(personalInstallmentCommitments(project(), data.purchases, data.registry, month))
      .toEqual([{ cardId, amountCents: 0n, needsReview: false }]);
    expect(personalInstallmentCommitments(project(), [purchase({ id: "unlinked", cardId })], data.registry, month)[0]?.amountCents).toBe(50000n);
    plan.responsibility = { label: "Pessoa fictícia", amountCents: 50000n };
    data.purchases[0]!.responsibility = { ...data.purchases[0]!.responsibility!, decision: "own", thirdPartyCents: 0n, personalCents: 50000n };
    expect(personalInstallmentCommitments(project(), data.purchases, data.registry, month)[0]?.amountCents).toBe(50000n);
    data.purchases[0]!.responsibility!.needsReview = true;
    expect(personalInstallmentCommitments(project(), data.purchases, data.registry, month)[0]?.needsReview).toBe(true);
  });
});
