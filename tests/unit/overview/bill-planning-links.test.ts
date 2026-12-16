import { describe, expect, it } from "vitest";
import { calculateMonthOverview, type MonthOverviewInput } from "@/modules/overview/domain/month-overview";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";

function input(changes: Partial<MonthOverviewInput> = {}): MonthOverviewInput {
  return { month: "2027-01", cells: SHEET_COLUMNS.map(column => ({ ...column, month: "2027-01", categoryId: column.key,
    amountCents: column.key === "agua" ? 10_000n : 0n, state: "synced" as const })), manualIncomeCents: 0n,
  manualBills: [{ id: "bill-water", description: "Água fictícia", categoryId: "moradia", amountCents: 8_000n,
    dueDate: "2027-01-12", paidCents: 0n }], settings: [], sources: [], statements: [], previews: [],
  billPlanLinks: [{ billId: "bill-water", planKey: "agua", linkedToInvoice: false }], ...changes };
}

describe("contas associadas explicitamente ao planejamento", () => {
  it("inclui a mesma conta uma vez e conserva a provisão enquanto o detalhe é parcial", () => {
    const result = calculateMonthOverview(input());
    expect(result.summary.projectedExpenseCents).toBe(10_000n);
    expect(result.plannedRows.find(row => row.manualBillId === "bill-water")).toMatchObject({ payable: true, includedInSummary: false });
  });
  it("usa as contas registradas quando superam a provisão, sem adicionar o total novamente", () => {
    const original = input();
    const result = calculateMonthOverview({ ...original, manualBills: original.manualBills.map(bill => ({ ...bill, amountCents: 12_000n })) });
    expect(result.summary.projectedExpenseCents).toBe(12_000n);
    expect(result.plannedRows.find(row => row.key === "agua")?.amountCents).toBe(12_000n);
  });
  it("não associa por categoria ou descrição e soma despesas explicitamente adicionais", () => {
    expect(calculateMonthOverview(input({ billPlanLinks: [] })).summary.projectedExpenseCents).toBe(18_000n);
  });
  it("ignora contas de outra competência ao consolidar a linha atual", () => {
    const original = input();
    const result = calculateMonthOverview({ ...original, manualBills: original.manualBills.map(bill => ({ ...bill, dueDate: "2026-12-12" })) });
    expect(result.summary.projectedExpenseCents).toBe(10_000n);
    expect(result.plannedRows.find(row => row.manualBillId === "bill-water")?.includedInSummary).toBe(false);
  });
  it("conserva o resumo legado de 2026", () => {
    const original = input({ month: "2026-12" });
    expect(calculateMonthOverview({ ...original, manualBills: original.manualBills.map(bill => ({ ...bill, dueDate: "2026-12-12" })) }).summary.projectedExpenseCents).toBe(8_000n);
  });
  it("recusa vínculo ambíguo ou coluna de cartão para uma conta direta", () => {
    const links = input().billPlanLinks!;
    expect(() => calculateMonthOverview(input({ billPlanLinks: [...links, ...links] }))).toThrow();
    expect(() => calculateMonthOverview(input({ billPlanLinks: [{ billId: "bill-water", planKey: "cartao", linkedToInvoice: false }] }))).toThrow();
  });
});
