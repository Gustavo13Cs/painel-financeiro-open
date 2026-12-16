import { describe, expect, it } from "vitest";
import { cardAmount, cardCycleDay, cardName, cardRevision, cardUuid, invoiceBalance } from "@/modules/cards/domain/card-invoice";
import { MAX_CENTS } from "@/shared/money/money";

describe("validação e saldo das faturas locais", () => {
  it("preserva centavos exatos acima de 2^53 em pagamento parcial", () => {
    expect(invoiceBalance(9_007_199_254_740_995n, 2n, "2027-01-10", "2027-01-11"))
      .toEqual({ remainingCents: 9_007_199_254_740_993n, overpaidCents: 0n, paymentStatus: "partial", overdue: true });
  });
  it("não considera vencida uma fatura que vence hoje", () => {
    expect(invoiceBalance(100n, 0n, "2027-01-10", "2027-01-10")).toMatchObject({ paymentStatus: "unpaid", overdue: false });
  });
  it("reconhece quitação positiva e preserva excesso após correção do total", () => {
    expect(invoiceBalance(100n, 100n, "2027-01-10", "2027-01-11")).toMatchObject({ paymentStatus: "paid", remainingCents: 0n });
    expect(invoiceBalance(80n, 100n, "2027-01-10", "2027-01-11"))
      .toEqual({ paymentStatus: "review", remainingCents: 0n, overpaidCents: 20n, overdue: false });
  });
  it.each([0n, -100n, -MAX_CENTS - 1n])("não transforma total %s em receita nem quitação", amount => {
    expect(invoiceBalance(amount, 0n, "2027-01-10", "2027-01-11"))
      .toEqual({ paymentStatus: "no-debt", remainingCents: 0n, overpaidCents: 0n, overdue: false });
  });
  it("mantém a dimensão de atraso enquanto o valor precisa de revisão", () => {
    expect(invoiceBalance(100n, 20n, "2027-01-10", "2027-01-11", true))
      .toEqual({ paymentStatus: "review", remainingCents: 80n, overpaidCents: 0n, overdue: true });
  });
  it("normaliza apenas espaços externos do nome e caixa do UUID", () => {
    expect(cardName("  Cartão pessoal  ")).toBe("Cartão pessoal");
    expect(cardUuid("ABCDEF00-0000-4000-8000-000000000001")).toBe("abcdef00-0000-4000-8000-000000000001");
    expect(cardCycleDay(undefined)).toBeNull();
    expect(cardCycleDay(null)).toBeNull();
    expect(cardCycleDay(31)).toBe(31);
    expect(cardAmount(0n)).toBe(0n);
    expect(cardAmount(MAX_CENTS)).toBe(MAX_CENTS);
    expect(cardRevision(0, true)).toBe(0);
  });
  it.each(["", " ", "nome\nsecreto", "x".repeat(101)])("nega nome inválido", name => {
    expect(() => cardName(name)).toThrow();
  });
  it.each([0, 32, 1.5, Number.NaN])("nega dia de ciclo inválido %s", day => {
    expect(() => cardCycleDay(day)).toThrow();
  });
  it.each([-1, 0, 1.5, Number.MAX_SAFE_INTEGER])("nega revisão inválida %s", revision => {
    expect(() => cardRevision(revision)).toThrow();
  });
  it("nega valores fora do intervalo sem arredondamento", () => {
    expect(() => cardAmount(-1n)).toThrow();
    expect(() => cardAmount(0n, true)).toThrow();
    expect(() => cardAmount(MAX_CENTS + 1n)).toThrow();
    expect(() => invoiceBalance(MAX_CENTS + 1n, 0n, "2027-01-10", "2027-01-11")).toThrow();
    expect(() => invoiceBalance(100n, -1n, "2027-01-10", "2027-01-11")).toThrow();
    expect(() => invoiceBalance(100n, 0n, "2027-02-30", "2027-03-01")).toThrow();
    expect(() => cardUuid("not-a-uuid")).toThrow();
  });
});
