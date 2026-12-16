import { describe, expect, it } from "vitest";
import { projectSubscriptionCommitments } from "@/modules/subscriptions/domain/subscription-projection";
import type { SubscriptionOccurrence } from "@/modules/subscriptions/domain/subscription";

const occurrence: SubscriptionOccurrence = { subscriptionId: "s", name: "Serviço fictício", month: "2027-01", cardId: "a", grossCents: 4000n,
  thirdPartyCents: 1300n, personalCents: 2700n, thirdPartyLabel: "Amigo fictício", state: "expected", purchaseIds: [], priceChanged: false };
const base = { cardId: "a", amountCents: 10000n, thirdPartyCents: 0n, invoiceId: null, needsReview: false };
describe("assinaturas na provisão pessoal", () => {
  it("acrescenta somente o que falta em uma prévia totalmente detalhada", () => {
    const result = projectSubscriptionCommitments({ occurrences: [occurrence], projections: [base], installments: [], composition: [{ cardId: "a", personalCents: 10000n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(12700n);
    expect(result.commitments[0]?.amountCents).toBe(12700n);
  });
  it("usa composição como piso sem duplicar assinatura potencialmente dentro de total conferido", () => {
    const result = projectSubscriptionCommitments({ occurrences: [occurrence], projections: [base], installments: [], composition: [{ cardId: "a", personalCents: 7300n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(10000n);
  });
  it("a assinatura já observada não acrescenta outra previsão", () => {
    const result = projectSubscriptionCommitments({ occurrences: [{ ...occurrence, state: "observed", purchaseIds: ["purchase"] }], projections: [base], installments: [], composition: [{ cardId: "a", personalCents: 10000n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(10000n);
  });
  it("prevê meses sem prévia bancária e soma compromissos distintos de parcelas", () => {
    const result = projectSubscriptionCommitments({ occurrences: [occurrence], projections: [], installments: [{ cardId: "a", amountCents: 2000n, needsReview: false }], composition: [] });
    expect(result.commitments[0]?.amountCents).toBe(4700n);
  });
  it("preserva fatura fechada e aponta assinatura não encontrada", () => {
    const result = projectSubscriptionCommitments({ occurrences: [occurrence], projections: [{ ...base, invoiceId: "official" }], installments: [], composition: [] });
    expect(result.projections[0]?.amountCents).toBe(10000n);
    expect(result.commitments).toEqual([]);
    expect(result.notices.length).toBeGreaterThan(0);
  });
  it("não adiciona previsão quando a composição está incompleta ou ambígua", () => {
    const result = projectSubscriptionCommitments({ occurrences: [occurrence], projections: [base], installments: [], composition: [{ cardId: "a", personalCents: 10000n, complete: false }] });
    expect(result.projections[0]?.amountCents).toBe(10000n);
    expect(result.notices.length).toBeGreaterThan(0);
  });
  it("preserva créditos na mesma prévia quando a assinatura já está incluída", () => {
    const result = projectSubscriptionCommitments({ occurrences: [{ ...occurrence, state: "observed", purchaseIds: ["purchase"] }], projections: [{ ...base, amountCents: -6000n }], installments: [], composition: [{ cardId: "a", personalCents: -6000n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(-6000n);
  });
  it("uma assinatura observada não faz piso de parcelas apagar crédito da prévia", () => {
    const result = projectSubscriptionCommitments({ occurrences: [{ ...occurrence, state: "observed", purchaseIds: ["purchase"] }], projections: [{ ...base, amountCents: -6000n }], installments: [{ cardId: "a", amountCents: 2000n, needsReview: false }], composition: [{ cardId: "a", personalCents: -6000n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(-6000n);
    expect(result.commitments[0]?.amountCents).toBe(2000n);
  });
  it("preserva o piso de parcelas ainda não observadas separadamente da prévia líquida", () => {
    const result = projectSubscriptionCommitments({ occurrences: [{ ...occurrence, state: "observed", purchaseIds: ["purchase"], personalCents: 1000n }], projections: [{ ...base, amountCents: 1000n }], installments: [{ cardId: "a", amountCents: 5000n, needsReview: false }], composition: [{ cardId: "a", personalCents: 1000n, complete: true }] });
    expect(result.projections[0]?.amountCents).toBe(1000n);
    expect(result.commitments[0]?.amountCents).toBe(5000n);
  });
});
