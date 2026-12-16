import { describe, expect, it } from "vitest";
import { monthlyCardDetails, type MonthlyCardDetailsInput } from "@/modules/overview/domain/monthly-card-details";
import { projectInstallments, type InstallmentPlan } from "@/modules/installments/domain/installment-plan";

const month = "2027-01";
const card = { id: "00000000-0000-4000-8000-000000000123", name: "Cartão fictício", sourceId: "source", accountId: "account" };
const invoice = { id: "invoice", cardId: card.id, apiBillId: "official", month };
const purchase = {
  id: "purchase", month, origin: "api", cardId: card.id, cardName: card.name, sourceId: "source", accountId: "account",
  description: "Compra fictícia", amountCents: 4500n, purchaseDate: "2026-12-30", kind: "purchase", status: "PENDING",
  installmentNumber: null, totalInstallments: null, invoiceId: null, apiBillId: null, needsReview: false, linkedManualId: null,
} as const;
const posted = { ...purchase, invoiceId: invoice.id, apiBillId: "official", status: "POSTED" } as const;
const preview = {
  sourceId: "source", accountId: "account", accountLabel: card.name, periodKey: month, resolvedBillId: null,
  transactionIds: ["purchase"], totalCents: 4500n, observedVersion: 3,
};
const subscription = {
  subscriptionId: "monthly", name: "Serviço fictício", month, cardId: card.id, state: "expected", purchaseIds: [], grossCents: 3000n,
} as const;
const plan: InstallmentPlan = {
  id: "plan", description: "Curso fictício", cardId: card.id, cardName: card.name, categoryId: "educacao",
  anchorNumber: 1, anchorMonth: "2026-12", totalInstallments: 3, installmentCents: 4500n,
  sourceId: "source", accountId: "account", transactionId: "anchor", manualPurchaseId: null, manualOverride: false,
  revision: 1, needsReview: false, active: true,
};
function details(input: Partial<MonthlyCardDetailsInput>) {
  return monthlyCardDetails({
    month, cards: [card], invoices: [], purchases: [], subscriptions: [], installments: null, previews: [], commitments: [],
    sources: [{ id: "source", lastCompletedVersion: 3, lastError: null, lastSuccessfulSync: new Date("2026-12-30") }], ...input,
  });
}

describe("detalhamento dos cartões na lista do mês", () => {
  it("só apresenta o valor em reais de uma compra em outra moeda após o ajuste confirmado", () => {
    const foreign = { ...posted, bankObservation: {
      amountCents: 800n, month, billId: "official", currency: "USD", status: "POSTED", kind: "purchase", current: true,
    } } as const;
    const result = details({ invoices: [invoice], purchases: [foreign, { ...foreign, id: "adjusted",
      adjustment: { active: true, categoryId: null, amountCents: 4500n, month, status: "POSTED", kind: "purchase" } }] });
    expect(result[0]?.items).toMatchObject([{ amountCents: null, state: "review" }, { amountCents: 4500n, state: "posted" }]);
  });
  it("mostra compras e estornos pelo vínculo da fatura, sem repetir liquidações ou somar o detalhe", () => {
    const groups = details({ invoices: [invoice], purchases: [
      posted, { ...posted, id: "refund", kind: "refund", amountCents: -3500n },
      { ...posted, id: "payment", kind: "payment" }, { ...posted, id: "unknown", kind: "unknown" },
      { ...posted, id: "past", month: "2026-12" }, { ...posted, id: "undated", month: null },
    ] });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ invoiceId: invoice.id, cardId: card.id, forecastCents: null, previewCents: null,
      items: [{ label: purchase.description, kind: "purchase", state: "posted", purchaseDate: "2026-12-30", amountCents: 4500n },
        { kind: "refund", amountCents: -3500n }] });
  });
  it("não vincula à fatura pela semelhança de descrição, de valor ou de instituição", () => {
    const groups = details({ invoices: [invoice], purchases: [
      posted, { ...purchase, id: "pending" }, { ...posted, id: "other", apiBillId: "other" },
      { ...posted, id: "unbound", cardId: null }, { ...posted, id: "wrong-account", accountId: "other" },
    ] });
    expect(groups.find(group => group.invoiceId === invoice.id)?.items).toHaveLength(1);
    const uncertain = groups.filter(group => group.invoiceId === null);
    expect(uncertain.flatMap(group => group.items)).toHaveLength(4);
    expect(uncertain.every(group => group.needsReview)).toBe(true);
  });
  it("preserva o lançamento manual em cartão sem vínculo bancário e ignora faturas de outros meses", () => {
    const groups = details({
      cards: [{ ...card, sourceId: null, accountId: null }],
      invoices: [{ ...invoice, month: "2026-12" }, { ...invoice, id: "manual", apiBillId: null }],
      purchases: [{ ...posted, origin: "manual", sourceId: null, accountId: null, apiBillId: null, invoiceId: "manual" }],
    });
    expect(groups).toMatchObject([{ invoiceId: "manual", items: [{ label: purchase.description, state: "posted" }] }]);
  });
  it("mostra só a prévia em formação do período, mesmo sem compras, e sinaliza uma coleta antiga", () => {
    const previews = [preview, { ...preview, periodKey: "unassigned" }, { ...preview, periodKey: "2027-02" },
      { ...preview, resolvedBillId: "official" }];
    expect(details({ previews })).toMatchObject([{ cardName: card.name, invoiceId: null, previewCents: 4500n, needsReview: false, items: [] }]);
    expect(details({ previews, sources: [] })).toMatchObject([{ needsReview: true }]);
  });
  it("mantém a conferência válida do aplicativo e não ressuscita a compra retirada por cancelamento", () => {
    const check = { totalCents: 1900n, current: true, active: true };
    const adjusted = { ...preview, receivedTransactionIds: ["purchase", "withdrawn"], totalCents: 1200n };
    const purchases = [purchase, { ...purchase, id: "withdrawn" }];
    expect(details({ previews: [adjusted], purchases })).toMatchObject([{ previewCents: 1200n, items: [{ state: "pending" }] }]);
    expect(details({ previews: [{ ...adjusted, check }], purchases })[0]?.previewCents).toBe(1900n);
  });
  it("uma retirada da prévia não apaga o lançamento oficial da fatura", () => {
    const adjusted = { ...preview, receivedTransactionIds: ["purchase"], transactionIds: [], totalCents: 0n };
    const groups = details({ invoices: [invoice], previews: [adjusted], purchases: [posted] });
    expect(groups.find(group => group.invoiceId === invoice.id)?.items).toMatchObject([{ state: "posted" }]);
    expect(groups.find(group => group.invoiceId === null)).toMatchObject({ previewCents: 0n, needsReview: true });
  });
  it("substitui assinatura e parcela observadas pelos lançamentos correspondentes, mantendo os centavos brutos", () => {
    const installments = projectInstallments([plan], [{ sourceId: "source", accountId: "account", transactionId: "installment",
      month, amountCents: 4500n, current: true, needsReview: false, status: "PENDING", installmentNumber: 2, planId: plan.id }], month, "2027-01-03");
    const purchases = [purchase, { ...purchase, id: "installment", installmentNumber: 2, totalInstallments: 3 }];
    const result = details({ installments, purchases, subscriptions: [{ ...subscription, state: "observed", purchaseIds: ["purchase"] }] });
    expect(result).toMatchObject([{ items: [
      { kind: "subscription", label: subscription.name, amountCents: 4500n },
      { kind: "installment", installmentNumber: 2, totalInstallments: 3 },
    ] }]);
  });
  it("preserva as previsões pessoais sem inventar fatura, vencimento ou quitação", () => {
    const installments = projectInstallments([plan, { ...plan, id: "paused", active: false }], [], month, "2026-12-31");
    const result = details({ installments, subscriptions: [subscription], commitments: [{ cardId: card.id, amountCents: 6500n, needsReview: false }] });
    expect(result).toMatchObject([{ invoiceId: null, forecastCents: 6500n, items: [
      { kind: "installment", installmentNumber: 2, totalInstallments: 3, state: "expected", amountCents: 4500n },
      { kind: "subscription", state: "expected", amountCents: 3000n },
    ] }]);
  });
  it("preserva a referência manual e evita repeti-la quando houve vínculo explícito à compra", () => {
    const reference = { ...plan, anchorMonth: month, sourceId: null, accountId: null, transactionId: null, manualPurchaseId: "local" };
    const installments = projectInstallments([reference], [], month, "2027-01-03");
    expect(details({ installments })).toMatchObject([{ items: [{ kind: "installment", installmentNumber: 1, amountCents: 4500n }] }]);
    expect(details({ installments, purchases: [{ ...purchase, linkedManualId: "local" }] })[0]?.items).toHaveLength(1);
  });
  it("não atribui uma assinatura ambígua a qualquer compra nem duplica o valor previsto", () => {
    const result = details({ purchases: [purchase, { ...purchase, id: "other" }],
      subscriptions: [{ ...subscription, state: "review", purchaseIds: ["purchase", "other"] }] });
    expect(result).toMatchObject([{ needsReview: true, items: [
      { kind: "purchase", state: "review", label: purchase.description },
      { kind: "purchase", state: "review", label: purchase.description },
    ] }]);
  });
});
