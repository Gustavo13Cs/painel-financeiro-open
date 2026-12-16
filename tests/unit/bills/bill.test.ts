import { describe, expect, it } from "vitest";

import { assertPaymentAllowed, getBillStatus } from "@/modules/bills/domain/bill";
import { DomainError } from "@/shared/domain/domain-error";

const bill = { amountCents: 30_000n, dueDate: "2027-02-10" };

describe("getBillStatus", () => {
  it("permite que uma conta esteja parcial e vencida ao mesmo tempo", () => {
    expect(getBillStatus({ ...bill, paidCents: 10_000n }, "2027-03-02")).toEqual({
      paymentStatus: "partial",
      overdue: true,
      remainingCents: 20_000n,
    });
  });

  it("mantém a conta a vencer no próprio dia do vencimento", () => {
    expect(getBillStatus({ ...bill, paidCents: 0n }, "2027-02-10")).toEqual({
      paymentStatus: "unpaid",
      overdue: false,
      remainingCents: 30_000n,
    });
  });

  it("retira o atraso quando o saldo foi totalmente liquidado", () => {
    expect(getBillStatus({ ...bill, paidCents: 30_000n }, "2027-03-02")).toEqual({
      paymentStatus: "paid",
      overdue: false,
      remainingCents: 0n,
    });
  });

  it("recusa um total de pagamentos incompatível com a obrigação", () => {
    expect(() => getBillStatus({ ...bill, paidCents: 30_001n }, "2027-03-02")).toThrow(
      DomainError,
    );
  });
});

describe("assertPaymentAllowed", () => {
  it.each([1n, 20_000n])("aceita um pagamento de %s dentro do saldo", (paymentCents) => {
    expect(() => assertPaymentAllowed(30_000n, 10_000n, paymentCents)).not.toThrow();
  });

  it("recusa pagamento acima do saldo, mesmo abaixo do total original", () => {
    expect(() => assertPaymentAllowed(30_000n, 10_000n, 20_001n)).toThrow(
      expect.objectContaining({ code: "payment_exceeds_balance" }),
    );
  });

  it.each([0n, -1n])("recusa um pagamento não positivo de %s", (paymentCents) => {
    expect(() => assertPaymentAllowed(30_000n, 10_000n, paymentCents)).toThrow(
      expect.objectContaining({ code: "invalid_payment_amount" }),
    );
  });
});
