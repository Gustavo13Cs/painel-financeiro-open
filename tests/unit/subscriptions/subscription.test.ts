import { describe, expect, it } from "vitest";
import { discoverSubscriptions, subscriptionOccurrences, validateMerchantKeys, validateSubscriptionTerms, type Subscription } from "@/modules/subscriptions/domain/subscription";
import { projectSubscriptionCommitments } from "@/modules/subscriptions/domain/subscription-projection";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";

const term = { fromMonth: "2027-01", cardId: "card-a", amountCents: 4000n, thirdPartyLabel: "Pessoa fictícia", thirdPartyCents: 1300n, active: true };
const sub: Subscription = { id: "s1", name: "Spotify", merchantKeys: ["EBN*SPOTIFY"], revision: 1, terms: [term] };
function purchase(overrides: Partial<PurchaseView> = {}): PurchaseView {
  return { id: "p1", origin: "api", sourceId: "source", accountId: "account", observedVersion: 1, cardId: "card-a", cardName: "A",
    description: "Ebn*Spotify", purchaseDate: "2026-12-09", transactionDate: "2026-12-09", month: "2027-01", monthBasis: "forecast",
    amountCents: 4000n, reportedAmount: "40.00", roundedToCents: false, status: "PENDING", kind: "purchase", categoryId: "lazer", providerCategory: null,
    apiBillId: null, invoiceId: null, installmentNumber: null, totalInstallments: null, current: true, hasOverride: false, revision: 0,
    linkedManualId: null, needsReview: false, bankObservation: { amountCents: 4000n, month: "2027-01", billId: null, currency: "BRL", status: "PENDING", kind: "purchase", current: true }, ...overrides };
}
describe("assinaturas mensais", () => {
  it("prevê a parte pessoal antes da API e não fabrica consumo", () => {
    expect(subscriptionOccurrences([sub], [], "2027-01")[0]).toMatchObject({ state: "expected", grossCents: 4000n, personalCents: 2700n, thirdPartyCents: 1300n, purchaseIds: [] });
  });
  it("a cobrança recebida substitui a previsão e usa o valor real", () => {
    const row = purchase({ amountCents: 4200n, bankObservation: { ...purchase().bankObservation!, amountCents: 4200n } });
    const occurrences = subscriptionOccurrences([sub], [row, row], "2027-01");
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toMatchObject({ state: "observed", grossCents: 4200n, personalCents: 2900n, purchaseIds: ["p1"], priceChanged: true });
  });
  it("preserva cartão e preço anteriores quando muda a vigência", () => {
    const changed = { ...sub, terms: [term, { ...term, fromMonth: "2027-02", cardId: "card-b", amountCents: 4500n }] };
    expect(subscriptionOccurrences([changed], [], "2027-01")[0]).toMatchObject({ cardId: "card-a", grossCents: 4000n });
    expect(subscriptionOccurrences([changed], [], "2027-02")[0]).toMatchObject({ cardId: "card-b", grossCents: 4500n });
  });
  it("uma pausa futura não apaga os meses anteriores", () => {
    const paused = { ...sub, terms: [term, { ...term, fromMonth: "2027-03", active: false }] };
    expect(subscriptionOccurrences([paused], [], "2027-02")).toHaveLength(1);
    expect(subscriptionOccurrences([paused], [], "2027-03")).toHaveLength(0);
  });
  it("não une duas cobranças ou dois cartões por nome", () => {
    expect(subscriptionOccurrences([sub], [purchase(), purchase({ id: "p2", cardId: "card-b" })], "2027-01")[0]?.state).toBe("review");
    expect(subscriptionOccurrences([sub, { ...sub, id: "s2" }], [purchase()], "2027-01").every(row => row.state === "review")).toBe(true);
  });
  it("não reconhece trecho genérico ou observação antiga", () => {
    for (const row of [purchase({ description: "Ebn*Spotify LOJA" }), purchase({ current: false })]) {
      expect(subscriptionOccurrences([sub], [row], "2027-01")[0]?.state).toBe("expected");
    }
  });
  it("nome exato com parcela ou ajuste incompatível pede revisão em vez de outra previsão", () => {
    for (const row of [purchase({ totalInstallments: 2 }), purchase({ amountCents: 4500n }), purchase({ month: "2027-02" }), purchase({ kind: "refund" })]) {
      expect(subscriptionOccurrences([sub], [row], "2027-01")[0]?.state).toBe("review");
    }
  });
  it("usa nome original do banco mesmo após conciliar uma descrição manual", () => {
    const renamed = purchase({ description: "Música da família", bankObservation: { ...purchase().bankObservation!, description: "Ebn*Spotify" } });
    expect(subscriptionOccurrences([sub], [renamed], "2027-01")[0]?.state).toBe("observed");
    expect(discoverSubscriptions([renamed])[0]?.name).toBe("Spotify");
    expect(subscriptionOccurrences([sub], [purchase({ bankObservation: { ...purchase().bankObservation!, description: "Compra avulsa" } })], "2027-01")[0]?.state).toBe("expected");
  });
  it("pausar não elimina uma cobrança real nem sua divisão no mês", () => {
    const paused = { ...sub, terms: [{ ...term, active: false }] };
    expect(subscriptionOccurrences([paused], [purchase()], "2027-01")[0]).toMatchObject({ state: "observed", personalCents: 2700n, paused: true });
    expect(subscriptionOccurrences([paused], [], "2027-02")).toEqual([]);
  });
  it("uma responsabilidade explícita prevalece sobre a assinatura", () => {
    const row = purchase({ responsibility: { decision: "own", basis: "purchase", thirdPartyCents: 0n, personalCents: 4000n, label: null,
      needsReview: false, revision: 1, fingerprint: "fixture", planId: null } });
    expect(subscriptionOccurrences([sub], [row], "2027-01")[0]).toMatchObject({ thirdPartyCents: 0n, personalCents: 4000n });
  });
  it("uma parte maior que a cobrança real exige conferência", () => {
    const row = purchase({ amountCents: 1000n, bankObservation: { ...purchase().bankObservation!, amountCents: 1000n } });
    expect(subscriptionOccurrences([sub], [row], "2027-01")[0]?.state).toBe("review");
    expect(() => validateSubscriptionTerms({ ...term, thirdPartyCents: 5000n })).toThrow();
  });
  it("sugere serviços autorizados pelo nome exato e escolhe a cobrança mais recente mesmo após trocar cartão", () => {
    const rows = [purchase({ description: "Openai *Chatgpt Subscr", cardId: "card-a", purchaseDate: "2026-11-02" }),
      purchase({ id: "p2", description: "OPENAI *CHATGPT SUBSCR", cardId: "card-b", purchaseDate: "2026-12-02" })];
    expect(discoverSubscriptions(rows)[0]).toMatchObject({ name: "ChatGPT", cardId: "card-b", amountCents: 4000n, observations: 2 });
    expect(discoverSubscriptions([purchase({ description: "GOOGLE OUTRA COMPRA" })])).toEqual([]);
  });
  it("reconhece cobrança pendente truncada do TotalPass sem duplicar na provisão do cartão", () => {
    const totalpass: Subscription = { id: "s-tp", name: "TotalPass", merchantKeys: ["TOTALPASS", "TOTAL PASS"], revision: 1,
      terms: [{ fromMonth: "2027-01", cardId: "card-a", amountCents: 8000n, thirdPartyLabel: null, thirdPartyCents: 0n, active: true }] };
    const row = purchase({ id: "p-tp", description: "Total Pass Participaco", amountCents: 8000n,
      bankObservation: { ...purchase().bankObservation!, description: "Total Pass Participaco", amountCents: 8000n } });
    const occurrences = subscriptionOccurrences([totalpass], [row], "2027-01");
    expect(occurrences[0]).toMatchObject({ state: "observed", grossCents: 8000n, personalCents: 8000n, purchaseIds: ["p-tp"] });
    const projected = projectSubscriptionCommitments({ occurrences,
      projections: [{ cardId: "card-a", amountCents: 15000n, thirdPartyCents: 0n, invoiceId: null, needsReview: false }],
      installments: [], composition: [{ cardId: "card-a", personalCents: 15000n, complete: true }] });
    expect(projected.projections[0]?.amountCents).toBe(15000n);
  });
  it("reconhece variações de adquirente e espaçamento em asterisco preservando bloqueio a nomes genéricos", () => {
    const gemini: Subscription = { id: "s-gm", name: "Gemini", merchantKeys: ["MP*GOOGLE GEMINI"], revision: 1,
      terms: [{ fromMonth: "2027-01", cardId: "card-a", amountCents: 2500n, thirdPartyLabel: null, thirdPartyCents: 0n, active: true }] };
    const chatgpt: Subscription = { id: "s-cg", name: "ChatGPT", merchantKeys: ["OPENAI *CHATGPT SUBSCR"], revision: 1,
      terms: [{ fromMonth: "2027-01", cardId: "card-a", amountCents: 10000n, thirdPartyLabel: null, thirdPartyCents: 0n, active: true }] };
    const spotifyVariants = [
      purchase({ id: "sp-1", description: "Dm *Spotify", bankObservation: { ...purchase().bankObservation!, description: "Dm *Spotify" } }),
      purchase({ id: "sp-2", description: "Dm*Spotify", bankObservation: { ...purchase().bankObservation!, description: "Dm*Spotify" } }),
      purchase({ id: "sp-3", description: "Ebn *Spotify", bankObservation: { ...purchase().bankObservation!, description: "Ebn *Spotify" } }),
    ];
    for (const row of spotifyVariants) {
      expect(subscriptionOccurrences([sub], [row], "2027-01")[0]?.state).toBe("observed");
    }
    expect(discoverSubscriptions(spotifyVariants)[0]).toMatchObject({ name: "Spotify", observations: 3 });
    expect(subscriptionOccurrences([gemini], [purchase({ id: "gm-1", amountCents: 2500n,
      bankObservation: { ...purchase().bankObservation!, description: "EC*GOOGLE GEMINI", amountCents: 2500n } })], "2027-01")[0]?.state).toBe("observed");
    expect(subscriptionOccurrences([chatgpt], [purchase({ id: "cg-1", amountCents: 10000n,
      bankObservation: { ...purchase().bankObservation!, description: "OPENAI*CHATGPT SUBSCR", amountCents: 10000n } })], "2027-01")[0]?.state).toBe("observed");
    for (const generic of ["Ebn*Spotify LOJA", "TOTALPASS LOJA", "GOOGLE OUTRA COMPRA", 'IOF de "Openai *Chatgpt Subscr"']) {
      expect(subscriptionOccurrences([sub, gemini, chatgpt], [purchase({ description: generic, bankObservation: { ...purchase().bankObservation!, description: generic } })], "2027-01")
        .every(row => row.state === "expected")).toBe(true);
    }
  });
  it("respeita chave explicitamente reivindicada por outra assinatura e deduplica asteriscos", () => {
    const first: Subscription = { id: "s-1", name: "TotalPass A", merchantKeys: ["TOTALPASS"], revision: 1,
      terms: [{ fromMonth: "2027-01", cardId: "card-a", amountCents: 8000n, thirdPartyLabel: null, thirdPartyCents: 0n, active: true }] };
    const second: Subscription = { id: "s-2", name: "TotalPass B", merchantKeys: ["TOTAL PASS PARTICIPACO"], revision: 1,
      terms: [{ fromMonth: "2027-01", cardId: "card-b", amountCents: 8000n, thirdPartyLabel: null, thirdPartyCents: 0n, active: true }] };
    const row = purchase({ id: "p-b", cardId: "card-b", amountCents: 8000n,
      bankObservation: { ...purchase().bankObservation!, description: "Total Pass Participaco", amountCents: 8000n } });
    const occurrences = subscriptionOccurrences([first, second], [row], "2027-01");
    expect(occurrences.find(item => item.subscriptionId === "s-1")?.state).toBe("expected");
    expect(occurrences.find(item => item.subscriptionId === "s-2")?.state).toBe("observed");
    expect(validateMerchantKeys(["EBN * SPOTIFY", "EBN*SPOTIFY"])).toEqual(["EBN * SPOTIFY"]);
  });
});
