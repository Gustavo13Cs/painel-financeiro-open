import { describe, expect, it } from "vitest";

import { getBillStatus } from "@/modules/bills/domain/bill";
import { calculateMonthlySummary } from "@/modules/budget/domain/monthly-summary";

describe("calculateMonthlySummary", () => {
  it("conta os gastos pelo valor da obrigação mesmo com pagamento em mês posterior", () => {
    const cardBill = { categoryId: "alimentacao", amountCents: 80_000n, dueDate: "2027-01-15" };
    const payment = getBillStatus({ ...cardBill, paidCents: 30_000n }, "2027-02-02");

    expect(payment.remainingCents).toBe(50_000n);
    expect(calculateMonthlySummary({
      incomeCents: 500_000n,
      expenses: [{ categoryId: "moradia", amountCents: 150_000n }, cardBill],
      plans: [],
    })).toEqual({
      incomeCents: 500_000n,
      committedCents: 230_000n,
      reserveCents: 0n,
      projectedExpenseCents: 230_000n,
      projectedSurplusCents: 270_000n,
      coverage: "complete",
    });
  });

  it("calcula a reserva após agrupar as despesas de cada categoria", () => {
    expect(calculateMonthlySummary({
      incomeCents: 500_000n,
      expenses: [
        { categoryId: "moradia", amountCents: 40_000n },
        { categoryId: "moradia", amountCents: 30_000n },
        { categoryId: "alimentacao", amountCents: 120_000n },
        { categoryId: "saude", amountCents: 5_000n },
      ],
      plans: [
        { categoryId: "moradia", amountCents: 100_000n },
        { categoryId: "alimentacao", amountCents: 100_000n },
        { categoryId: "transporte", amountCents: 10_000n },
      ],
    })).toEqual({
      incomeCents: 500_000n,
      committedCents: 195_000n,
      reserveCents: 40_000n,
      projectedExpenseCents: 235_000n,
      projectedSurplusCents: 265_000n,
      coverage: "complete",
    });
  });

  it("sinaliza cobertura incompleta ao receber faturas incompletas", () => {
    expect(calculateMonthlySummary({
      incomeCents: 0n,
      expenses: [],
      plans: [],
      hasIncompleteStatements: true,
    }).coverage).toBe("incomplete");
  });

  it("recusa planos duplicados para uma mesma categoria", () => {
    expect(() => calculateMonthlySummary({
      incomeCents: 0n,
      expenses: [],
      plans: [
        { categoryId: "moradia", amountCents: 10_000n },
        { categoryId: "moradia", amountCents: 20_000n },
      ],
    })).toThrow(expect.objectContaining({ code: "duplicate_category_plan" }));
  });

  it("preserva o déficit e os centavos de valores acima do limite de number", () => {
    expect(calculateMonthlySummary({
      incomeCents: 9007199254740993n,
      expenses: [{ categoryId: "moradia", amountCents: 9007199254740995n }],
      plans: [],
    }).projectedSurplusCents).toBe(-2n);
  });
});
