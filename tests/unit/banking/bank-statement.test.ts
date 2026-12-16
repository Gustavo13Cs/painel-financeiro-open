import { describe, expect, it } from "vitest";

import { parseBankStatement, sumObservedAmounts, validateBankBillPayments } from "@/modules/banking/domain/bank-statement";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

const account = { id: "10000000-0000-4000-8000-000000000001", name: "  Cartão fictício  " };
const billId = "20000000-0000-4000-8000-000000000001";
const raw = {
  id: billId, totalAmount: "123.45", totalAmountCurrencyCode: "BRL",
  dueDate: "2027-01-10T00:30:00+14:00", billClosingDate: "2027-01-01T23:30:00-03:00",
};
const rawPayment = { id: "payment-fixture-1", amount: "50.25", currencyCode: "BRL", paymentDate: "2027-01-09T00:30:00+14:00" };

describe("parseBankStatement", () => {
  it("preserva datas civis oficiais e retorna somente o snapshot da fatura", () => {
    expect(parseBankStatement({ ...raw, accountId: account.id, payments: [{ ...rawPayment, payer: "fictional-private-payer" }],
      minimumPaymentAmount: 123.456, owner: "fictional-private-owner", taxNumber: "fictional-document" }, account))
      .toEqual({ accountId: account.id, billId, accountLabel: "Cartão fictício", totalCents: 12345n,
        reportedTotal: "123.45", roundedToCents: false,
        currency: "BRL", dueDate: "2027-01-10", closingDate: "2027-01-01",
        payments: [{ id: "payment-fixture-1", amountCents: 5025n, paidOn: "2027-01-09" }] });
  });

  it.each([
    ["0", 0n], ["-0", 0n], ["0.00", 0n], ["12", 1200n], ["12.3", 1230n],
    ["-12.34", -1234n], ["1.2300", 123n], ["1e2", 10000n], ["123e-2", 123n],
    ["1.2300E+2", 12300n], ["-1.00e-2", -1n], ["0e99999999999999999999", 0n],
    ["9007199254740993.01", 900719925474099301n],
    ["92233720368547758.07", MAX_CENTS], ["-92233720368547758.08", -MAX_CENTS - 1n],
    ["9223372036854775807e-2", MAX_CENTS],
  ])("converte exatamente %s para centavos", (source, expected) => {
    for (const totalAmount of [source, { decimalSource: source }]) {
      expect(parseBankStatement({ ...raw, totalAmount }, account)).toMatchObject({
        totalCents: expected, reportedTotal: source, roundedToCents: false,
      });
    }
  });

  it.each([
    ["123.456", 12346n], ["1.005", 101n], ["-1.005", -101n],
    ["1.0049", 100n], ["-1.0049", -100n], ["0.005", 1n], ["-0.005", -1n],
    ["0.0049", 0n], ["-0.0049", 0n], ["9.999", 1000n], ["-9.999", -1000n],
    ["1e-3", 0n], ["0.0000000001", 0n], ["1e-99999999999999999999", 0n],
    [`1e-${"9".repeat(509)}`, 0n], ["92233720368547758.074", MAX_CENTS],
    ["-92233720368547758.084", -MAX_CENTS - 1n],
  ])(
    "arredonda observação %s com HALF_AWAY_FROM_ZERO e preserva a origem", (source, expected) => {
      expect(parseBankStatement({ ...raw, totalAmount: { decimalSource: source } }, account))
        .toMatchObject({ totalCents: expected, reportedTotal: source, roundedToCents: true });
    },
  );

  it.each(["92233720368547758.08", "-92233720368547758.09", "92233720368547758.075",
    "-92233720368547758.085", "1e99999999999999999999", `1e${"9".repeat(510)}`])(
    "recusa valor fora do bigint PostgreSQL: %s", source => {
      expect(() => parseBankStatement({ ...raw, totalAmount: source }, account))
        .toThrow(expect.objectContaining({ code: "bank_statement_money_out_of_range" }));
    },
  );

  it.each([
    123.45, Number("9007199254740993.01"), NaN, Infinity, 12345n, null, undefined,
    { decimalSource: 123.45 }, { decimalSource: "123.45", extra: true }, {},
    "", " 1.00", "1.00\n", "R$ 1,00", "1,00", "1_000", "01.00", "+1.00", ".5", "1.",
    "1e", "Infinity", "NaN", "1".repeat(513),
  ])("recusa dinheiro sem origem decimal inequívoca: %s", value => {
    expect(() => parseBankStatement({ ...raw, totalAmount: value }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_money" }));
  });

  it("normaliza UUIDs e usa o cartão da consulta quando o payload não repete accountId", () => {
    const upperAccount = { ...account, id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" };
    expect(parseBankStatement({ ...raw, id: billId.toUpperCase(), accountId: upperAccount.id.toLowerCase() }, upperAccount))
      .toMatchObject({ accountId: upperAccount.id.toLowerCase(), billId });
    expect(parseBankStatement(raw, account).accountId).toBe(account.id);
  });

  it("recusa uma fatura de outro cartão e identificadores inválidos", () => {
    expect(() => parseBankStatement({ ...raw, accountId: "30000000-0000-4000-8000-000000000001" }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_account" }));
    for (const invalid of [{ ...raw, id: "invalid" }, { ...raw, accountId: null }, { ...raw, accountId: "invalid" }]) {
      expect(() => parseBankStatement(invalid, account))
        .toThrow(expect.objectContaining({ code: "bank_statement_invalid_id" }));
    }
    expect(() => parseBankStatement(raw, { ...account, id: "invalid" }))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_id" }));
  });

  it.each([undefined, null, "USD", "brl", "BRL "])("exige moeda BRL explícita: %j", currency => {
    expect(() => parseBankStatement({ ...raw, totalAmountCurrencyCode: currency }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_currency" }));
  });

  it.each(["", " ", "a".repeat(161), "Cartão\nprivado", "Cartão\u0000privado"])(
    "recusa nome inválido sem inferir proprietário ou documento: %j", name => {
      expect(() => parseBankStatement({ ...raw, owner: "Another name", taxNumber: "fictional-document" }, { ...account, name }))
        .toThrow(expect.objectContaining({ code: "bank_statement_invalid_account" }));
    },
  );

  it.each(["2024-02-29", "2027-01-10T00:00:00", "2027-01-10T23:59:59.123456789Z"])(
    "aceita a data civil ou timestamp oficial sem ajustar o fuso: %s", dueDate => {
      expect(parseBankStatement({ ...raw, dueDate }, account).dueDate).toBe(dueDate.slice(0, 10));
    },
  );

  it.each([undefined, null, "", "2027-02-29", "2027-04-31", "0000-01-01", "2027-01-10T24:00:00Z",
    "2027-01-10T00:60:00Z", "2027-01-10T00:00:00Z trailing", "2027-01-10Z"])(
    "recusa vencimento ausente ou inválido: %j", dueDate => {
      expect(() => parseBankStatement({ ...raw, dueDate }, account))
        .toThrow(expect.objectContaining({ code: "bank_statement_invalid_date" }));
    },
  );

  it("mantém fechamento ausente como null, sem estimar pelo vencimento", () => {
    expect(parseBankStatement({ ...raw, billClosingDate: undefined }, account).closingDate).toBeNull();
    expect(parseBankStatement({ ...raw, billClosingDate: null }, account).closingDate).toBeNull();
    expect(() => parseBankStatement({ ...raw, billClosingDate: "2027-02-30" }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_date" }));
  });

  it("erros não incluem payloads financeiros ou dados privados", () => {
    const privateValue = "fictional-private-decimal";
    try { parseBankStatement({ ...raw, totalAmount: { decimalSource: privateValue } }, account); }
    catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect(String(error)).not.toContain(privateValue);
      expect(String(error)).not.toContain(account.id);
    }
  });
});

describe("pagamentos oficiais da fatura", () => {
  it("distingue campo ausente de lista vazia sem inferir quitação", () => {
    expect(parseBankStatement(raw, account).payments).toBeNull();
    expect(parseBankStatement({ ...raw, payments: null }, account).payments).toBeNull();
    expect(parseBankStatement({ ...raw, payments: [] }, account).payments).toEqual([]);
  });

  it("preserva pagamentos parciais, identificadores e datas civis sem criar precisão ou copiar dados privados", () => {
    expect(parseBankStatement({ ...raw, payments: [rawPayment,
      { ...rawPayment, id: "payment-fixture-2", amount: { decimalSource: "73.20" }, paymentDate: "2027-01-10T23:30:00-03:00", paymentMode: "PIX" },
    ] }, account).payments).toEqual([
      { id: "payment-fixture-1", amountCents: 5025n, paidOn: "2027-01-09" },
      { id: "payment-fixture-2", amountCents: 7320n, paidOn: "2027-01-10" },
    ]);
  });

  it("mantém um pagamento acima de 2^53 e o maior centavo aceito sem ponto flutuante", () => {
    expect(parseBankStatement({ ...raw, payments: [{ ...rawPayment, amount: "90071992547409.93" },
      { ...rawPayment, id: "payment-fixture-2", amount: "92233720368547758.07" },
    ] }, account).payments?.map(payment => payment.amountCents)).toEqual([9007199254740993n, MAX_CENTS]);
  });

  it.each(["0", "-0.00", "-1.00", "0.001", "1.005", "1e-100"])("não arredonda nem cria liquidação de %s", amount => {
    expect(() => parseBankStatement({ ...raw, payments: [{ ...rawPayment, amount }] }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_payments" }));
  });

  it.each([1.23, undefined, null, "NaN", { decimalSource: "1.23", other: true }])("rejeita pagamento sem token decimal exato: %j", amount => {
    expect(() => parseBankStatement({ ...raw, payments: [{ ...rawPayment, amount }] }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_money" }));
  });

  it.each([undefined, null, "USD", "brl"])("exige BRL no pagamento, independentemente da moeda da fatura: %j", currencyCode => {
    expect(() => parseBankStatement({ ...raw, payments: [{ ...rawPayment, currencyCode }] }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_currency" }));
  });

  it("rejeita IDs repetidos e lotes excessivos em vez de somar uma liquidação duas vezes", () => {
    for (const payments of [[rawPayment, rawPayment], Array.from({ length: 1001 }, (_, index) => ({ ...rawPayment, id: `payment-${index}` }))]) {
      expect(() => parseBankStatement({ ...raw, payments }, account))
        .toThrow(expect.objectContaining({ code: "bank_statement_invalid_payments" }));
    }
  });

  it.each([{}, "payment", [null], [{ ...rawPayment, id: "" }], [{ ...rawPayment, id: "p".repeat(201) }],
    [{ ...rawPayment, id: " payment" }], [{ ...rawPayment, id: "private\npayment" }]])("rejeita lista ou identidade inválida: %j", payments => {
    expect(() => parseBankStatement({ ...raw, payments }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_payments" }));
  });

  it("recusa data inválida sem transformá-la no dia da consulta", () => {
    expect(() => parseBankStatement({ ...raw, payments: [{ ...rawPayment, paymentDate: "2027-02-29" }] }, account))
      .toThrow(expect.objectContaining({ code: "bank_statement_invalid_date" }));
  });

  it("valida a fronteira de persistência quando o parser é contornado", () => {
    const payment = { id: "payment-fixture-1", amountCents: 123n, paidOn: "2027-01-09" };
    expect(() => validateBankBillPayments([payment])).not.toThrow();
    for (const invalid of [
      [{ ...payment, amountCents: 123 }], [{ ...payment, amountCents: "123" }], [{ ...payment, amountCents: 0n }],
      [{ ...payment, amountCents: MAX_CENTS + 1n }], [{ ...payment, paidOn: "2027-02-30" }], [payment, payment],
      [{ ...payment, paidOn: "2027-01-09T00:00:00Z" }],
    ]) expect(() => validateBankBillPayments(invalid)).toThrow(expect.objectContaining({ code: "bank_statement_invalid_payments" }));
  });
});

describe("sumObservedAmounts", () => {
  it.each([
    [["0.004", "0.004", "0.004"], 1n, "0.012", true],
    [["0.006", "0.006"], 1n, "0.012", true],
    [["1e2", "-0.005"], 10000n, "99.995", true],
    [["1e100", "-1e100", "0.01"], 1n, "0.01", false],
    [["1.005", "-1.005"], 0n, "0", false],
    [["1e-512"], 0n, "1e-512", true],
    [["92233720368547758.07", "0.004"], MAX_CENTS, "92233720368547758.074", true],
  ] as const)("soma decimais exatamente antes de normalizar: %j", (values, totalCents, reportedTotal, roundedToCents) => {
    expect(sumObservedAmounts(values)).toEqual({ totalCents, reportedTotal, roundedToCents });
  });

  it.each([{ values: ["1e-513"] }, { values: ["1e513"] }, { values: ["1", "1e-512"] },
    { values: [`1e-${"9".repeat(509)}`] }])(
    "recusa precisão sem representação exata limitada: %j", ({ values }) => {
      expect(() => sumObservedAmounts(values)).toThrow(expect.objectContaining({ code: "bank_statement_precision_limit" }));
    },
  );

  it("valida o limite depois da soma e arredondamento", () => {
    expect(() => sumObservedAmounts(["92233720368547758.07", "0.005"]))
      .toThrow(expect.objectContaining({ code: "bank_statement_money_out_of_range" }));
    expect(() => sumObservedAmounts([1.005])).toThrow(expect.objectContaining({ code: "bank_statement_invalid_money" }));
  });
});
