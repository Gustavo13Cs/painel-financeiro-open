import { describe, expect, it } from "vitest";
import { calculatePaymentProjection, type ProjectionObligation } from "@/modules/overview/domain/payment-projection";

function obligation(changes: Partial<ProjectionObligation> = {}): ProjectionObligation {
  return { key: "bill:jan", kind: "bill", billId: "bill-jan", label: "Parcela fictícia de janeiro",
    originMonth: "2027-01", amountCents: 10_000n, payments: [], revision: 0, scheduledMonth: "2027-01", ...changes };
}

function calculate(month: string, obligations: ProjectionObligation[], currentExpenseCents = 10_000n) {
  return calculatePaymentProjection({ month, incomeCents: 50_000n, currentExpenseCents, obligations });
}

describe("simulação mensal de pagamentos sem mudar competência", () => {
  it("considera cada parcela no próprio mês por padrão e não carrega o histórico sem escolha explícita", () => {
    const obligations = [obligation(), obligation({ key: "bill:fev", billId: "bill-fev", originMonth: "2027-02", scheduledMonth: "2027-02" })];
    for (const month of ["2027-01", "2027-02"]) {
      const projection = calculate(month, obligations);
      expect(projection).toMatchObject({ incomeCents: 50_000n, currentExpenseCents: 10_000n,
        scheduledOutflowCents: 10_000n, projectedSurplusCents: 40_000n, deferredOutflowCents: 0n, carriedInCents: 0n });
      expect(projection.items).toHaveLength(1);
      expect(projection.items[0]).toMatchObject({ originMonth: month, consideredPaid: true, canDefer: true, projectedMonthCents: 10_000n });
    }
  });

  it("desmarcar janeiro leva somente sua parcela para fevereiro, que passa a prever as duas", () => {
    const obligations = [obligation({ scheduledMonth: "2027-02" }),
      obligation({ key: "bill:fev", billId: "bill-fev", originMonth: "2027-02", scheduledMonth: "2027-02" })];
    expect(calculate("2027-01", obligations)).toMatchObject({ currentExpenseCents: 10_000n,
      scheduledOutflowCents: 0n, projectedSurplusCents: 50_000n, deferredOutflowCents: 10_000n, carriedInCents: 0n });
    const february = calculate("2027-02", obligations);
    expect(february).toMatchObject({ scheduledOutflowCents: 20_000n, projectedSurplusCents: 30_000n,
      deferredOutflowCents: 0n, carriedInCents: 10_000n });
    expect(february.items.map(item => item.key)).toEqual(["bill:jan", "bill:fev"]);
  });

  it("adiar novamente para março retira de fevereiro apenas o compromisso trazido de janeiro", () => {
    const obligations = [obligation({ scheduledMonth: "2027-03" }),
      obligation({ key: "bill:fev", billId: "bill-fev", originMonth: "2027-02", scheduledMonth: "2027-02" })];
    expect(calculate("2027-02", obligations)).toMatchObject({ scheduledOutflowCents: 10_000n, carriedInCents: 0n });
    expect(calculate("2027-02", obligations).items.map(item => item.key)).toEqual(["bill:fev"]);
    expect(calculate("2027-03", obligations, 0n)).toMatchObject({ scheduledOutflowCents: 10_000n, carriedInCents: 10_000n });
  });

  it("pagamento parcial na origem mantém a parte paga em janeiro e move só o restante", () => {
    const value = obligation({ scheduledMonth: "2027-02", payments: [{ amountCents: 3_000n, paidOn: "2027-01-15" }] });
    const january = calculate("2027-01", [value]);
    expect(january).toMatchObject({ scheduledOutflowCents: 3_000n, deferredOutflowCents: 7_000n });
    expect(january.items[0]).toMatchObject({ paidInOriginCents: 3_000n, remainingActualCents: 7_000n,
      projectedMonthCents: 3_000n, consideredPaid: false, canDefer: true });
    expect(calculate("2027-02", [value], 0n)).toMatchObject({ scheduledOutflowCents: 7_000n, carriedInCents: 7_000n });
  });

  it("quitação real integral na origem prevalece sobre a escolha de adiar", () => {
    const value = obligation({ scheduledMonth: "2027-03", payments: [{ amountCents: 10_000n, paidOn: "2027-01-20" }] });
    const january = calculate("2027-01", [value]);
    expect(january).toMatchObject({ scheduledOutflowCents: 10_000n, deferredOutflowCents: 0n });
    expect(january.items[0]).toMatchObject({ scheduledMonth: "2027-01", paidInOriginCents: 10_000n,
      remainingActualCents: 0n, consideredPaid: true, canDefer: false });
    expect(calculate("2027-03", [value], 0n)).toMatchObject({ scheduledOutflowCents: 0n, carriedInCents: 0n, items: [] });
  });

  it("quitação real no mês adiado continua sendo saída desse mês mesmo com restante zero", () => {
    const value = obligation({ scheduledMonth: "2027-02", payments: [{ amountCents: 10_000n, paidOn: "2027-02-08" }] });
    expect(calculate("2027-01", [value])).toMatchObject({ scheduledOutflowCents: 0n, deferredOutflowCents: 10_000n });
    const february = calculate("2027-02", [value], 0n);
    expect(february).toMatchObject({ scheduledOutflowCents: 10_000n, carriedInCents: 10_000n });
    expect(february.items[0]).toMatchObject({ remainingActualCents: 0n, projectedMonthCents: 10_000n, canDefer: false });
  });

  it("quitação real após a origem não deixa uma conta de valor zero no mês antes escolhido", () => {
    const value = obligation({ scheduledMonth: "2027-03", payments: [{ amountCents: 10_000n, paidOn: "2027-02-08" }] });
    expect(calculate("2027-02", [value], 0n)).toMatchObject({ scheduledOutflowCents: 10_000n, carriedInCents: 10_000n });
    expect(calculate("2027-02", [value], 0n).items[0]).toMatchObject({ projectedMonthCents: 10_000n, canDefer: false });
    expect(calculate("2027-03", [value], 0n)).toMatchObject({ scheduledOutflowCents: 0n, carriedInCents: 0n, items: [] });
    expect(calculate("2027-01", [value]).items).toHaveLength(1);
  });

  it("pagamento atrasado sozinho não altera a competência sem adiamento explícito", () => {
    const value = obligation({ payments: [{ amountCents: 10_000n, paidOn: "2027-02-08" }] });
    expect(calculate("2027-01", [value])).toMatchObject({ scheduledOutflowCents: 10_000n, deferredOutflowCents: 0n });
    expect(calculate("2027-02", [value], 0n)).toMatchObject({ scheduledOutflowCents: 0n, carriedInCents: 0n, items: [] });
  });

  it("restaurar o mês de origem após um adiamento preserva o pagamento parcial feito em fevereiro", () => {
    const value = obligation({ revision: 2, scheduledMonth: "2027-01",
      payments: [{ amountCents: 3_000n, paidOn: "2027-02-08" }] });
    const january = calculate("2027-01", [value]);
    const february = calculate("2027-02", [value], 0n);
    expect(january).toMatchObject({ scheduledOutflowCents: 7_000n, deferredOutflowCents: 3_000n });
    expect(january.items[0]).toMatchObject({ scheduledMonth: "2027-01", paidInOriginCents: 0n,
      projectedMonthCents: 7_000n, remainingActualCents: 7_000n, consideredPaid: true });
    expect(february).toMatchObject({ scheduledOutflowCents: 3_000n, carriedInCents: 3_000n });
    expect(february.items[0]).toMatchObject({ projectedMonthCents: 3_000n });
    expect(january.scheduledOutflowCents + february.scheduledOutflowCents).toBe(value.amountCents);
    expect(value.payments).toEqual([{ amountCents: 3_000n, paidOn: "2027-02-08" }]);
  });

  it("distribui pagamentos reais no mês ocorrido e o restante no mês escolhido, preservando o total", () => {
    const value = obligation({ scheduledMonth: "2027-03", payments: [
      { amountCents: 2_000n, paidOn: "2027-01-15" }, { amountCents: 3_000n, paidOn: "2027-02-08" },
    ] });
    const projections = [calculate("2027-01", [value]), calculate("2027-02", [value], 0n), calculate("2027-03", [value], 0n)];
    expect(projections.map(projection => projection.scheduledOutflowCents)).toEqual([2_000n, 3_000n, 5_000n]);
    expect(projections.reduce((sum, projection) => sum + projection.scheduledOutflowCents, 0n)).toBe(value.amountCents);
    expect(projections[1]!.items[0]).toMatchObject({ scheduledMonth: "2027-03", consideredPaid: false, projectedMonthCents: 3_000n });
  });

  it("não antecipa a competência quando há pagamento anterior ao mês de origem", () => {
    const value = obligation({ scheduledMonth: "2027-02", payments: [{ amountCents: 3_000n, paidOn: "2026-12-20" }] });
    expect(calculate("2026-12", [value], 0n)).toMatchObject({ scheduledOutflowCents: 0n, items: [] });
    expect(calculate("2027-01", [value]).items[0]).toMatchObject({ paidInOriginCents: 3_000n, projectedMonthCents: 3_000n });
    expect(calculate("2027-02", [value], 0n).scheduledOutflowCents).toBe(7_000n);
  });

  it("preserva valores de outras despesas e permite sobra negativa sem truncar", () => {
    const value = obligation({ scheduledMonth: "2027-02" });
    const result = calculatePaymentProjection({ month: "2027-02", incomeCents: 1_000n,
      currentExpenseCents: 50_000n, obligations: [value] });
    expect(result).toMatchObject({ currentExpenseCents: 50_000n, scheduledOutflowCents: 60_000n, projectedSurplusCents: -59_000n });
  });

  it("preserva um crédito conhecido na origem quando a conta compensada por ele é adiada", () => {
    const value = obligation({ scheduledMonth: "2027-02" });
    const result = calculatePaymentProjection({ month: "2027-01", incomeCents: 50_000n,
      currentExpenseCents: -5_000n, currentCreditCents: 15_000n, obligations: [value] });
    expect(result).toMatchObject({ currentExpenseCents: -5_000n, scheduledOutflowCents: -15_000n,
      deferredOutflowCents: 10_000n, carriedInCents: 0n, projectedSurplusCents: 65_000n });
    expect(calculate("2027-02", [value], 0n).scheduledOutflowCents).toBe(10_000n);
  });

  it("aceita despesa líquida negativa somente quando coberta por crédito conhecido", () => {
    const result = calculatePaymentProjection({ month: "2027-01", incomeCents: 0n,
      currentExpenseCents: -5_000n, currentCreditCents: 5_000n, obligations: [] });
    expect(result).toMatchObject({ scheduledOutflowCents: -5_000n, projectedSurplusCents: 5_000n });
    expect(() => calculatePaymentProjection({ month: "2027-01", incomeCents: 0n,
      currentExpenseCents: -5_000n, currentCreditCents: 4_999n, obligations: [] })).toThrow();
    expect(() => calculatePaymentProjection({ month: "2027-01", incomeCents: 0n,
      currentExpenseCents: -5_000n, obligations: [] })).toThrow();
  });

  it("o crédito informado não encobre uma conta adiada acima da base bruta conhecida", () => {
    expect(() => calculatePaymentProjection({ month: "2027-01", incomeCents: 0n,
      currentExpenseCents: -5_000n, currentCreditCents: 14_999n, obligations: [obligation({ scheduledMonth: "2027-02" })] }))
      .toThrow(expect.objectContaining({ code: "payment_projection_base_mismatch" }));
    expect(() => calculatePaymentProjection({ month: "2027-01", incomeCents: 0n,
      currentExpenseCents: 0n, currentCreditCents: -1n, obligations: [] })).toThrow();
  });

  it("trata o agregado de cartões uma vez e aceita valor zero sem inventar um pagamento", () => {
    const value = obligation({ key: "cards:2027-01", kind: "cards", billId: null, label: "Cartões", scheduledMonth: "2027-02" });
    expect(calculate("2027-02", [value], 0n).scheduledOutflowCents).toBe(10_000n);
    const zero = calculate("2027-01", [{ ...value, amountCents: 0n }], 0n);
    expect(zero).toMatchObject({ scheduledOutflowCents: 0n, deferredOutflowCents: 0n });
    expect(zero.items[0]).toMatchObject({ canDefer: false, payments: [], remainingActualCents: 0n });
  });

  it("mantém centavos exatos acima de 2^53 e não modifica obrigações ou pagamentos", () => {
    const amountCents = 9_007_199_254_740_993n;
    const value = obligation({ amountCents, scheduledMonth: "2027-02", payments: [{ amountCents: 1n, paidOn: "2027-01-20" }] });
    const before = structuredClone(value);
    const january = calculate("2027-01", [value], amountCents);
    const february = calculate("2027-02", [value], 0n);
    expect(january.scheduledOutflowCents).toBe(1n);
    expect(february.scheduledOutflowCents).toBe(amountCents - 1n);
    expect(value).toEqual(before);
  });

  it("recusa base incompatível em vez de limitar uma saída negativa a zero", () => {
    expect(() => calculate("2027-01", [obligation({ scheduledMonth: "2027-02" })], 5_000n))
      .toThrow(expect.objectContaining({ code: "payment_projection_base_mismatch" }));
  });

  it("pagamentos trazidos de outro mês não ocultam uma base atual incompatível", () => {
    const carried = obligation({ scheduledMonth: "2027-02" });
    const moved = obligation({ key: "bill:fev", billId: "bill-fev", originMonth: "2027-02", scheduledMonth: "2027-03" });
    expect(() => calculate("2027-02", [carried, moved], 5_000n))
      .toThrow(expect.objectContaining({ code: "payment_projection_base_mismatch" }));
  });

  it.each([
    { amountCents: -1n }, { amountCents: 9_223_372_036_854_775_808n }, { revision: -1 }, { scheduledMonth: "2026-12" },
    { payments: [{ amountCents: 10_001n, paidOn: "2027-01-20" }] },
    { payments: [{ amountCents: -1n, paidOn: "2027-01-20" }] },
    { payments: [{ amountCents: 1n, paidOn: "2027-02-30" }] },
  ])("recusa obrigação ou pagamento inválido: %o", changes => {
    expect(() => calculate("2027-01", [obligation(changes)])).toThrow();
  });

  it("recusa duplicidade de identidade, meses inválidos e bases negativas", () => {
    expect(() => calculate("2027-01", [obligation(), obligation()])).toThrow();
    expect(() => calculate("2027-13", [])).toThrow();
    expect(() => calculate("2027-01", [], -1n)).toThrow();
    expect(() => calculatePaymentProjection({ month: "2027-01", incomeCents: -1n, currentExpenseCents: 0n, obligations: [] })).toThrow();
  });
});
