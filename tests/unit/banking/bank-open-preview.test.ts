import { describe, expect, it } from "vitest";
import { buildBankOpenPreviews } from "@/modules/banking/domain/bank-open-preview";

function uuid(index: number) { return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`; }
const account = { id: uuid(1), name: "  Cartão fictício  " };
function transaction(index: number, overrides: Record<string, unknown> = {}) {
  return { id: uuid(100 + index), accountId: account.id, status: "PENDING", type: "DEBIT", amount: "10.00",
    currencyCode: "BRL", operationType: "PAGAMENTO", creditCardMetadata: { billForecastDate: "2026-12" },
    description: "fictional-private-description", owner: "fictional-private-owner", ...overrides };
}

describe("buildBankOpenPreviews", () => {
  it("separa períodos atuais, futuros e sem identificação sem inventar um billId", () => {
    const result = buildBankOpenPreviews([transaction(1), transaction(2, { creditCardMetadata: { billForecastDate: "2027-01" } }),
      transaction(3, { creditCardMetadata: null }), transaction(4, { creditCardMetadata: {} })], account);
    expect(result.openPreviews).toEqual([
      { accountId: account.id, accountLabel: "Cartão fictício", periodKey: "2026-12", totalCents: 1000n,
        reportedTotal: "10", roundedToCents: false, transactionIds: [uuid(101)], excludedPaymentCount: 0 },
      { accountId: account.id, accountLabel: "Cartão fictício", periodKey: "2027-01", totalCents: 1000n,
        reportedTotal: "10", roundedToCents: false, transactionIds: [uuid(102)], excludedPaymentCount: 0 },
      { accountId: account.id, accountLabel: "Cartão fictício", periodKey: "unassigned", totalCents: 2000n,
        reportedTotal: "20", roundedToCents: false, transactionIds: [uuid(103), uuid(104)], excludedPaymentCount: 0 },
    ]);
    expect(result.transactionBillLinks).toEqual([]);
    expect(JSON.stringify(result, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value))
      .not.toContain("fictional-private");
  });

  it("soma antes do arredondamento e mantém estorno sem transformar PAGAMENTO em liquidação", () => {
    const result = buildBankOpenPreviews([transaction(1, { amount: { decimalSource: "0.004" } }),
      transaction(2, { amount: "0.004" }), transaction(3, { amount: "0.004" }),
      transaction(4, { amount: "-0.002", type: "CREDIT", operationType: "ESTORNO" })], account);
    expect(result.openPreviews).toMatchObject([{ totalCents: 1n, reportedTotal: "0.01", roundedToCents: false,
      transactionIds: [uuid(101), uuid(102), uuid(103), uuid(104)] }]);
    expect(buildBankOpenPreviews([transaction(1, { amount: "0.004" }), transaction(2, { amount: "0.004" }),
      transaction(3, { amount: "0.004" })], account).openPreviews)
      .toMatchObject([{ totalCents: 1n, reportedTotal: "0.012", roundedToCents: true }]);
  });

  it("exclui pagamentos, conta somente no período existente e não fabrica preview payment-only", () => {
    const result = buildBankOpenPreviews([
      transaction(1, { amount: "-20", type: "CREDIT", operationType: "PAGAMENTO_FATURA" }), transaction(2),
      transaction(3, { amount: "-30", type: "CREDIT", operationType: "PAGAMENTO_FATURA", creditCardMetadata: {} }),
    ], account);
    expect(result.openPreviews).toMatchObject([{ periodKey: "2026-12", totalCents: 1000n,
      transactionIds: [uuid(102)], excludedPaymentCount: 1 }]);
    expect(buildBankOpenPreviews([transaction(1, { operationType: "PAGAMENTO_FATURA" })], account).openPreviews).toEqual([]);
  });

  it("permite saldo parcial zero quando há compra e crédito efetivos", () => {
    expect(buildBankOpenPreviews([transaction(1), transaction(2, { amount: "-10", type: "CREDIT", operationType: "ESTORNO" })], account)
      .openPreviews).toMatchObject([{ totalCents: 0n, reportedTotal: "0", transactionIds: [uuid(101), uuid(102)] }]);
  });

  it("emite vínculos só para POSTED e não inclui pending contraditório em outro parcial", () => {
    const result = buildBankOpenPreviews([transaction(1, { status: "POSTED", currencyCode: "USD", amount: undefined,
      creditCardMetadata: { billId: uuid(900) } }), transaction(2, { status: "POSTED", creditCardMetadata: {} }),
      transaction(3, { creditCardMetadata: { billId: uuid(900), billForecastDate: "2026-12" } })], account);
    expect(result).toEqual({ openPreviews: [], transactionBillLinks: [
      { transactionId: uuid(101), accountId: account.id, billId: uuid(900) },
    ] });
  });

  it.each([
    { id: "invalid" }, { accountId: uuid(2) }, { status: "UNKNOWN" }, { type: "OTHER" },
    { type: "CREDIT" }, { amount: "-1", type: "DEBIT" }, { amount: 10 },
    { creditCardMetadata: [] }, { creditCardMetadata: { billId: "invalid" } },
    { creditCardMetadata: { billForecastDate: "2026-13" } },
    { creditCardMetadata: { billForecastDate: "2026-12-01" } },
    { creditCardMetadata: { billForecastDate: "0000-12" } }, { operationType: {} },
  ])("recusa dados ambíguos ou inconsistentes: %j", overrides => {
    expect(() => buildBankOpenPreviews([transaction(1, overrides)], account)).toThrow();
  });

  it("recusa pending estrangeiro sem calcular câmbio ou usar limite utilizado", () => {
    expect(() => buildBankOpenPreviews([transaction(1, { currencyCode: "USD", amountInAccountCurrency: "55.00",
      balance: "20000", availableCreditLimit: "10000" })], account))
      .toThrow(expect.objectContaining({ code: "bank_preview_currency_unsupported" }));
  });

  it("recusa transação duplicada mesmo em períodos diferentes", () => {
    expect(() => buildBankOpenPreviews([transaction(1), transaction(1, { creditCardMetadata: { billForecastDate: "2027-01" } })], account))
      .toThrow(expect.objectContaining({ code: "bank_preview_invalid_transaction" }));
  });
});
