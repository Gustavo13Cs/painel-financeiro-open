import { describe, expect, it } from "vitest";
import { MAX_CENTS } from "@/shared/money/money";
import { projectInstallments, shiftInstallmentMonth, validateInstallmentPlan, validateInstallmentResponsibility, type InstallmentPlan, type InstallmentObservation } from "@/modules/installments/domain/installment-plan";
const cardId = "10000000-0000-4000-8000-000000000001", today = "2026-12-04";
const plan = (change: Partial<InstallmentPlan> = {}): InstallmentPlan => ({ id: "plan-fixture", cardId, cardName: "Cartão fictício", description: "Compra fictícia",
  categoryId: "outros", anchorMonth: "2026-12", anchorNumber: 2, totalInstallments: 5, installmentCents: 10001n,
  sourceId: "source-fixture", accountId: "account-fixture", transactionId: "anchor-fixture", manualPurchaseId: null,
  manualOverride: false, active: true, revision: 1, needsReview: false, ...change });
const observation = (change: Partial<InstallmentObservation> = {}): InstallmentObservation => ({ planId: "plan-fixture", installmentNumber: 3,
  sourceId: "source-fixture", accountId: "account-fixture", transactionId: "observed-fixture", month: "2027-01", amountCents: 10100n,
  current: true, needsReview: false, status: "PENDING", ...change });

describe("projeção de parcelas sem nova despesa", () => {
  it.each([["2026-12", 1, "2027-01"], ["0001-01", 1, "0001-02"], ["0099-12", 1, "0100-01"], ["2027-02", -2, "2026-12"], ["9999-12", 1, null], ["0001-01", -1, null]] as const)("desloca o mês civil %s em %s", (month, offset, expected) => expect(shiftInstallmentMonth(month, offset)).toBe(expected));
  it("projeta apenas parcelas posteriores à âncora, sem somar a compra integral", () => {
    const state = projectInstallments([plan()], [], "2027-01", today);
    expect(state.forecasts.map(row => [row.number, row.month, row.amountCents])).toEqual([[3, "2027-01", 10001n], [4, "2027-02", 10001n], [5, "2027-03", 10001n]]);
    expect(state.forecasts.every(row => row.basis === "estimated" && row.status === null)).toBe(true);
    expect(state.totals.reduce((sum, row) => sum + row.amountCents, 0n)).toBe(30003n);
  });
  it("limita a janela a 36 meses, sem inventar zero para meses sem compromisso", () => {
    const state = projectInstallments([plan({ anchorNumber: 1, totalInstallments: 1000 })], [], "2027-01", today);
    expect(state.throughMonth).toBe("2029-12"); expect(state.forecasts).toHaveLength(36); expect(state.totals).toHaveLength(36);
    expect(() => projectInstallments([], [], "2027-01", today, 37)).toThrow();
  });
  it("mantém centavos e somas acima de 2^53 exatos", () => {
    const state = projectInstallments([plan({ installmentCents: MAX_CENTS })], [], "2027-01", today);
    expect(state.totals.reduce((sum, row) => sum + row.amountCents, 0n)).toBe(MAX_CENTS * 3n);
  });
  it("observação ligada substitui a mesma parcela estimada, inclusive PENDING", () => {
    const state = projectInstallments([plan()], [observation()], "2027-01", today);
    expect(state.forecasts).toHaveLength(3);
    expect(state.forecasts[0]).toMatchObject({ number: 3, amountCents: 10100n, basis: "observed", status: "PENDING", observedPurchaseId: "observed-fixture" });
    expect(state.totals[0]?.amountCents).toBe(10100n);
  });
  it("competência observada realoca a parcela, removendo a estimativa do mês anterior", () => {
    const state = projectInstallments([plan()], [observation({ month: "2027-04" })], "2027-01", today);
    expect(state.forecasts.some(row => row.month === "2027-01")).toBe(false);
    expect(state.forecasts.find(row => row.number === 3)?.month).toBe("2027-04");
  });
  it.each([["2027-01", 0], ["2027-03", 1]] as const)("último mês efetivo considera parcela final realocada para %s antes do filtro consultado", (month, count) => {
    const input = plan({ anchorNumber: 1, totalInstallments: 3 });
    const state = projectInstallments([input], [observation({ installmentNumber: 3, month })], "2027-02", today);
    expect(state.forecasts).toHaveLength(count); expect(state.plans[0]?.effectiveLastMonth).toBe(month);
    expect(input).not.toHaveProperty("effectiveLastMonth");
  });
  it("último mês efetivo é o máximo de todas as posições e preserva prioridade manual", () => {
    const input = plan({ anchorNumber: 1, totalInstallments: 3 });
    const linked = [observation({ installmentNumber: 2, month: "2027-04" }), observation({ installmentNumber: 3, month: "2027-01", transactionId: "last-observed-fixture" })];
    expect(projectInstallments([input], linked, "2027-05", today).plans[0]?.effectiveLastMonth).toBe("2027-04");
    expect(projectInstallments([{ ...input, manualOverride: true }], linked, "2027-05", today).plans[0]?.effectiveLastMonth).toBe("2027-02");
    expect(projectInstallments([plan({ anchorNumber: 5 })], [], "2027-05", today).plans[0]?.effectiveLastMonth).toBe("2026-12");
  });
  it("um ajuste do plano tem prioridade e divergência permanece visível", () => {
    const state = projectInstallments([plan({ manualOverride: true })], [observation()], "2027-01", today);
    expect(state.forecasts[0]).toMatchObject({ amountCents: 10001n, basis: "manual", needsReview: true });
    expect(state.notices.some(value => value.includes("manual"))).toBe(true);
  });
  it("plano manual não perde sua decisão para uma observação posterior", () => {
    const state = projectInstallments([plan({ sourceId: null, accountId: null, transactionId: null })], [observation()], "2027-01", today);
    expect(state.forecasts[0]).toMatchObject({ amountCents: 10001n, basis: "manual" });
  });
  it("vínculo inválido preserva a estimativa e exige revisão", () => {
    const state = projectInstallments([plan()], [observation({ amountCents: null, needsReview: true })], "2027-01", today);
    expect(state.forecasts[0]).toMatchObject({ amountCents: 10001n, basis: "estimated", needsReview: true });
  });
  it("plano cancelado não reaparece e parcela final não gera outra", () => {
    expect(projectInstallments([plan({ active: false })], [], "2027-01", today).forecasts).toEqual([]);
    expect(projectInstallments([plan({ anchorNumber: 5 })], [], "2027-01", today).forecasts).toEqual([]);
    expect(projectInstallments([plan({ anchorNumber: 1, totalInstallments: 1 })], [], "2027-01", today).forecasts).toEqual([]);
  });
  it.each([false, true])("estorno confirmado da referência retira a projeção, inclusive com ajuste manual %s", manualOverride => {
    const refunded = plan({ manualOverride, anchorRefunded: true });
    const state = projectInstallments([refunded], [], "2027-01", today);
    expect(state.forecasts).toEqual([]); expect(state.totals).toEqual([]);
    expect(state.plans[0]).toMatchObject({ active: true, anchorRefunded: true });
    expect(state.notices.some(notice => notice.includes("estornada"))).toBe(true);
  });
  it("estorno já publicado continua suspenso quando a atualidade da fonte exige conferência", () => {
    const state = projectInstallments([plan({ anchorRefunded: true, needsReview: true })], [], "2027-01", today);
    expect(state.forecasts).toEqual([]); expect(state.totals).toEqual([]);
    expect(state.notices.some(notice => notice.includes("estorno") && notice.includes("conferência"))).toBe(true);
  });
  it("não agrupa nomes iguais e permite compras distintas do mesmo valor", () => {
    const state = projectInstallments([plan(), plan({ id: "second-plan-fixture", transactionId: "second-anchor-fixture" })], [], "2027-01", today);
    expect(state.forecasts).toHaveLength(6); expect(state.totals[0]?.amountCents).toBe(20002n);
  });
  it("recusa duplicação da mesma posição ou observação em dois planos", () => {
    expect(() => projectInstallments([plan()], [observation(), observation({ transactionId: "other-fixture" })], "2027-01", today)).toThrow();
    expect(() => projectInstallments([plan()], [observation(), observation({ planId: "another-plan-fixture" })], "2027-01", today)).toThrow();
    expect(() => projectInstallments([plan(), plan()], [], "2027-01", today)).toThrow();
  });
  it.each([{ installmentCents: 0n }, { installmentCents: MAX_CENTS + 1n }, { anchorNumber: 0 }, { totalInstallments: 1 }, { totalInstallments: 1001 }, { anchorNumber: 6 }, { categoryId: "invalid" }, { description: "\ninvalid" }, { anchorMonth: "9999-12" }])("valida limites antes da projeção %o", change => expect(() => validateInstallmentPlan(plan(change))).toThrow());
  it("não converte plano incompleto em total confirmado", () => {
    const state = projectInstallments([plan({ needsReview: true })], [], "2027-01", today);
    expect(state.totals.every(row => row.needsReview)).toBe(true);
  });
  it("separa a parte de terceiro na âncora e até a última parcela sem mudar os totais brutos", () => {
    const input = plan({ anchorMonth: "2027-01", anchorNumber: 6, totalInstallments: 12, installmentCents: 35025n,
      responsibility: { label: "Pessoa fictícia", amountCents: 35025n } });
    const state = projectInstallments([input], [], "2027-01", today);
    expect(state.responsibilityRows).toHaveLength(7);
    expect(state.responsibilityRows?.[0]).toMatchObject({ number: 6, month: "2027-01", reference: true, grossCents: 35025n, thirdPartyCents: 35025n, personalCents: 0n });
    expect(state.responsibilityRows?.at(-1)).toMatchObject({ number: 12, month: "2027-07", reference: false, grossCents: 35025n, thirdPartyCents: 35025n, personalCents: 0n });
    expect(state.responsibilityRows?.some(row => row.month > "2027-07")).toBe(false);
    expect(state.forecasts).toHaveLength(6);
    expect(state.totals.reduce((sum, row) => sum + row.amountCents, 0n)).toBe(35025n * 6n);
    expect(projectInstallments([input], [], "2027-08", today).responsibilityRows).toEqual([]);
  });
  it("sem atribuição toda parcela e âncora continuam próprias; valores muito grandes permanecem exatos", () => {
    const state = projectInstallments([plan({ installmentCents: MAX_CENTS })], [], "2026-12", today);
    expect(state.responsibilityRows).toHaveLength(4);
    expect(state.responsibilityRows?.every(row => row.grossCents === MAX_CENTS && row.personalCents === MAX_CENTS && row.thirdPartyCents === 0n)).toBe(true);
    const split = projectInstallments([plan({ installmentCents: MAX_CENTS, responsibility: { label: "Pessoa", amountCents: MAX_CENTS - 1n } })], [], "2027-01", today);
    expect(split.responsibilityRows?.every(row => row.personalCents === 1n && row.thirdPartyCents === MAX_CENTS - 1n)).toBe(true);
  });
  it("mudança da API abaixo da parte de terceiro preserva bruto e exige revisão sem inventar parte negativa", () => {
    const input = plan({ responsibility: { label: "Pessoa", amountCents: 10000n } });
    const state = projectInstallments([input], [observation({ amountCents: 9000n, month: "2027-02" })], "2027-01", today);
    expect(state.responsibilityRows?.find(row => row.number === 3)).toMatchObject({ month: "2027-02", grossCents: 9000n, personalCents: null, thirdPartyCents: null, needsReview: true });
    expect(state.forecasts.find(row => row.number === 3)).toMatchObject({ amountCents: 9000n, needsReview: false });
    expect(state.totals.find(row => row.month === "2027-02")?.amountCents).toBe(19001n);
    expect(input.responsibility?.amountCents).toBe(10000n);
    const anchor = projectInstallments([plan({ installmentCents: 9000n, responsibility: input.responsibility })], [], "2026-12", today);
    expect(anchor.responsibilityRows?.[0]).toMatchObject({ reference: true, grossCents: 9000n, personalCents: null, needsReview: true });
  });
  it("classificação permanece somente no plano explícito, inclusive nomes e valores iguais", () => {
    const state = projectInstallments([plan({ responsibility: { label: "Pessoa", amountCents: 5000n } }), plan({ id: "second", transactionId: "other" })], [], "2027-01", today);
    expect(state.responsibilityRows?.filter(row => row.planId === "second").every(row => row.thirdPartyCents === 0n)).toBe(true);
    expect(projectInstallments([plan({ active: false, responsibility: { label: "Pessoa", amountCents: 5000n } })], [], "2026-12", today).responsibilityRows).toEqual([]);
    expect(projectInstallments([plan({ anchorRefunded: true, responsibility: { label: "Pessoa", amountCents: 5000n } })], [], "2026-12", today).responsibilityRows).toEqual([]);
  });
  it("divisão da referência e dos futuros exige conferência quando a origem está incerta", () => {
    const responsibility = { label: "Pessoa fictícia", amountCents: 5000n };
    const stalePlan = projectInstallments([plan({ needsReview: true, responsibility })], [], "2026-12", today);
    expect(stalePlan.responsibilityRows?.every(row => row.needsReview && row.personalCents === null && row.thirdPartyCents === null)).toBe(true);
    const staleObservation = projectInstallments([plan({ responsibility })], [observation({ current: false })], "2027-01", today);
    expect(staleObservation.responsibilityRows?.find(row => row.number === 3)).toMatchObject({ grossCents: 10100n, personalCents: null, thirdPartyCents: null, needsReview: true });
    const manualConflict = projectInstallments([plan({ responsibility, manualOverride: true })], [observation()], "2027-01", today);
    expect(manualConflict.responsibilityRows?.find(row => row.number === 3)).toMatchObject({ grossCents: 10001n, personalCents: null, thirdPartyCents: null, needsReview: true });
  });
  it.each([{ label: "", amountCents: 1n }, { label: "x".repeat(101), amountCents: 1n }, { label: "Pessoa\n", amountCents: 1n },
    { label: "Pessoa", amountCents: 0n }, { label: "Pessoa", amountCents: -1n }, { label: "Pessoa", amountCents: 10002n },
    { label: "Pessoa", amountCents: MAX_CENTS + 1n }])("recusa atribuição inválida %o", value => {
    expect(() => validateInstallmentResponsibility(value, 10001n)).toThrow(expect.objectContaining({ code: "installment_responsibility_invalid" }));
  });
  it("normaliza o rótulo e aceita remoção explícita", () => {
    expect(validateInstallmentResponsibility({ label: "  Pessoa  ", amountCents: 1n }, 10001n)).toEqual({ label: "Pessoa", amountCents: 1n });
    expect(validateInstallmentResponsibility(null, 10001n)).toBeNull();
  });
});
