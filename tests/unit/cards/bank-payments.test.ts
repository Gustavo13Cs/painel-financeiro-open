import { describe, expect, it } from "vitest";
import { bankPaymentHash, bankPaymentId, equivalentReceipt, paidBillFromCycles, storedBillPayments, type PaymentCycle } from "@/modules/cards/domain/bank-payments";
import { MAX_CENTS } from "@/shared/money/money";

const previous = "00000000-0000-4000-8000-000000000001";
const reporting = "00000000-0000-4000-8000-000000000002";
const cycles: PaymentCycle[] = [
  { billId: previous, dueDate: "2027-01-10", closingDate: "2027-01-02" },
  { billId: reporting, dueDate: "2027-02-10", closingDate: "2027-02-02" },
];

describe("evidência oficial de pagamentos de faturas", () => {
  it("pagamento da Bill seguinte liquida a anterior, nunca a própria publicação", () => {
    expect(paidBillFromCycles(reporting, "2027-01-08", "2027-03-15", cycles)).toBe(previous);
    expect(paidBillFromCycles(previous, "2027-01-08", "2027-03-15", cycles)).toBeNull();
  });
  it("preserva a associação na virada de ano", () => {
    expect(paidBillFromCycles(reporting, "2026-12-04", "2026-12-04", [
      { billId: previous, dueDate: "2026-12-09", closingDate: "2026-12-02" },
      { billId: reporting, dueDate: "2027-01-09", closingDate: "2027-01-02" },
    ])).toBe(previous);
  });
  it("mês não consecutivo ou faturas concorrentes exigem revisão", () => {
    expect(paidBillFromCycles(reporting, "2027-01-08", "2027-03-15", [cycles[0]!, { ...cycles[1]!, dueDate: "2027-03-10" }])).toBeNull();
    expect(paidBillFromCycles(reporting, "2027-01-08", "2027-03-15", [...cycles, { ...cycles[0]!, billId: "another-bill" }])).toBeNull();
    expect(paidBillFromCycles(reporting, "2027-01-08", "2027-03-15", [...cycles, { ...cycles[1]!, billId: "another-bill" }])).toBeNull();
  });
  it.each(["2027-01-01", "2027-01-02", "2027-02-03", "2027-04-01"])("não associa pagamento fora do ciclo: %s", paidOn => {
    expect(paidBillFromCycles(reporting, paidOn, "2027-03-15", cycles)).toBeNull();
  });
  it("fechamento anterior desconhecido não é inventado pelo número do dia", () => {
    expect(paidBillFromCycles(reporting, "2027-01-08", "2027-03-15", [{ ...cycles[0]!, closingDate: null }, cycles[1]!])).toBeNull();
  });
  it("fechamento seguinte ausente limita o intervalo ao vencimento conhecido", () => {
    expect(paidBillFromCycles(reporting, "2027-02-07", "2027-03-15", [cycles[0]!, { ...cycles[1]!, closingDate: null }])).toBe(previous);
    expect(paidBillFromCycles(reporting, "2027-02-11", "2027-03-15", [cycles[0]!, { ...cycles[1]!, closingDate: null }])).toBeNull();
  });
  it("não extrapola antes do primeiro ano aceito", () => {
    expect(paidBillFromCycles(reporting, "0001-01-08", "0001-02-15", [{ billId: reporting, dueDate: "0001-01-10", closingDate: null }])).toBeNull();
  });
  it("ausência é distinta de lista de pagamentos conhecida e vazia", () => {
    expect(storedBillPayments(null)).toBeNull();
    expect(storedBillPayments(undefined)).toBeNull();
    expect(storedBillPayments([])).toEqual([]);
  });
  it("recebe centavos acima de 2^53 como string exata", () => {
    expect(storedBillPayments([{ id: "payment-fixture", amountCents: "9007199254740995", paidOn: "2027-01-08" }]))
      .toEqual([{ id: "payment-fixture", amountCents: 9_007_199_254_740_995n, paidOn: "2027-01-08" }]);
  });
  it.each(["0", "-1", "1.0", "01", (MAX_CENTS + 1n).toString()])("nega valor inválido %s sem arredondamento", amountCents => {
    expect(() => storedBillPayments([{ id: "payment-fixture", amountCents, paidOn: "2027-01-08" }])).toThrow();
  });
  it.each(["", "  payment", "payment\n", "x".repeat(201)])("nega identificação de pagamento inválida", value => {
    expect(() => bankPaymentId(value)).toThrow();
  });
  it("não confunde a chave de pagamento com UUID de transação sintética", () => {
    expect(bankPaymentId("official-payment-reference" )).toBe("official-payment-reference");
    expect(() => storedBillPayments([{ id: "valid", amountCents: "1", paidOn: "2027-02-30" }])).toThrow();
    expect(() => storedBillPayments([{ id: "valid", amountCents: 1, paidOn: "2027-01-08" }])).toThrow();
  });
  it("fingerprint diferencia mudança de valor, data ou Bill de publicação", () => {
    const payment = { id: "payment-fixture", amountCents: 100n, paidOn: "2027-01-08" };
    const hash = bankPaymentHash(reporting, payment);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(bankPaymentHash(reporting, { ...payment })).toBe(hash);
    expect(bankPaymentHash(reporting, { ...payment, amountCents: 101n })).not.toBe(hash);
    expect(bankPaymentHash(reporting, { ...payment, paidOn: "2027-01-09" })).not.toBe(hash);
    expect(bankPaymentHash(previous, payment)).not.toBe(hash);
  });
  it("casamento exato de recibo só ocorre dentro da fatura identificada", () => {
    const evidence = { amountCents: 100n, paidOn: "2027-01-08" };
    const receipt = { operationKey: "manual-fixture", invoiceId: previous, ...evidence };
    expect(equivalentReceipt(evidence, previous, [receipt])).toEqual(receipt);
    expect(equivalentReceipt(evidence, reporting, [receipt])).toBeNull();
    expect(equivalentReceipt({ ...evidence, paidOn: "2027-01-09" }, previous, [receipt])).toBeNull();
    expect(equivalentReceipt(evidence, previous, [receipt, { ...receipt, operationKey: "another-fixture" }])).toBe("ambiguous");
  });
});
