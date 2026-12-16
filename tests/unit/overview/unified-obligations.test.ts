import { describe, expect, it } from "vitest";
import { unifyObligations, type ObligationPlanLink } from "@/modules/overview/domain/unified-obligations";
import type { OverviewPlannedRow } from "@/modules/overview/domain/month-overview";

const month = "2027-01";
function planning(key = "luz", amountCents = 12_000n): OverviewPlannedRow {
  return { key, label: "Luz", categoryId: "moradia", amountCents, source: "sheet", payable: false,
    dueDate: null, paidCents: null, manualBillId: null, includedInSummary: true };
}
function bill(id = "bill-light", amountCents = 12_000n, dueDate = "2027-01-12") {
  return { id, description: "Luz", dueDate, amountCents, paidCents: 2_000n, remainingCents: amountCents - 2_000n };
}
const link = (billId = "bill-light", planKey = "luz"): ObligationPlanLink => ({ billId, planKey, linkedToInvoice: false });

describe("lista única de contas e previsões", () => {
  it("reúne uma conta explicitamente vinculada sem repetir a cópia payable da projeção", () => {
    const original = bill();
    const result = unifyObligations({ month, plannedRows: [planning(), { ...planning("manual:bill-light"), payable: true,
      dueDate: original.dueDate, paidCents: original.paidCents, manualBillId: original.id }], bills: [original], billPlanLinks: [link()] });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ key: "planning:luz", bills: [original], unassignedForecastCents: 0n });
    expect(result[0]!.bills[0]).toBe(original);
  });
  it("preserva contas do mesmo nome quando não existe vínculo explícito", () => {
    const result = unifyObligations({ month, plannedRows: [planning()], bills: [bill()], billPlanLinks: [] });
    expect(result).toHaveLength(2);
    expect(result.map(row => row.bills.length)).toEqual([1, 0]);
    expect(result[1]!.unassignedForecastCents).toBe(12_000n);
  });
  it("não consome a previsão atual com uma conta vencida de outro mês", () => {
    const overdue = bill("old-light", 9_000n, "2026-12-12");
    const result = unifyObligations({ month, plannedRows: [planning()], bills: [overdue], billPlanLinks: [link(overdue.id)] });
    expect(result).toHaveLength(2);
    expect(result[0]!.bills).toEqual([overdue]);
    expect(result[0]!.planning).toBeNull();
    expect(result[1]!.unassignedForecastCents).toBe(12_000n);
  });
  it("mantém duas contas reais no mesmo ramo e conserva a parte da previsão ainda sem vencimento", () => {
    const bills = [bill("first", 7_000n), bill("second", 3_000n, "2027-01-20")];
    const result = unifyObligations({ month, plannedRows: [planning()], bills, billPlanLinks: bills.map(value => link(value.id)) });
    expect(result).toHaveLength(1);
    expect(result[0]!.bills).toEqual(bills);
    expect(result[0]!.unassignedForecastCents).toBe(2_000n);
    expect(result[0]!.planning!.dueDate).toBeNull();
  });
  it("contas acima da previsão mantêm seus valores integrais sem criar diferença negativa", () => {
    const original = bill("bill-light", 15_000n);
    const result = unifyObligations({ month, plannedRows: [planning()], bills: [original], billPlanLinks: [link()] });
    expect(result[0]!.bills[0]!.amountCents).toBe(15_000n);
    expect(result[0]!.planning!.amountCents).toBe(12_000n);
    expect(result[0]!.unassignedForecastCents).toBe(0n);
  });
  it("vínculos conflitantes deixam os registros separados para conferência", () => {
    const result = unifyObligations({ month, plannedRows: [planning(), planning("agua")], bills: [bill()],
      billPlanLinks: [link(), link("bill-light", "agua")] });
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ planning: null, needsReview: true });
    expect(result.flatMap(row => row.bills)).toHaveLength(1);
  });
  it("não transforma um vínculo de fatura de cartão em identidade de conta direta", () => {
    const result = unifyObligations({ month, plannedRows: [planning()], bills: [bill()],
      billPlanLinks: [{ ...link(), linkedToInvoice: true }] });
    expect(result).toHaveLength(2);
  });
  it("mantém previsões sem data e valores acima de 2^53 com centavos exatos", () => {
    const amount = 9_007_199_254_740_993n;
    const result = unifyObligations({ month, plannedRows: [planning("luz", amount)], bills: [bill("bill-light", amount - 1n)], billPlanLinks: [link()] });
    expect(result[0]!.unassignedForecastCents).toBe(1n);
    expect(result[0]!.planning!.dueDate).toBeNull();
    expect(result[0]!.planning!.paidCents).toBeNull();
  });
});
