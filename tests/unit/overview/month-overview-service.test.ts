import { describe, expect, it, vi } from "vitest";
import { MonthOverviewService } from "@/modules/overview/application/month-overview-service";

describe("serviço de consulta da projeção mensal", () => {
  it("encaminha proprietário e mês ao leitor em toda consulta, sem cache de resposta financeira", async () => {
    const loadMonth = vi.fn().mockImplementation(async context => ({ cells: [], manualIncomeCents: context.ownerId === "owner-a" ? 100n : 200n,
      manualBills: [], statements: [], previews: [], sources: [], settings: [] }));
    const service = new MonthOverviewService({ loadMonth });
    expect((await service.getMonth({ ownerId: "owner-a" }, "2026-12")).summary.incomeCents).toBe(100n);
    expect((await service.getMonth({ ownerId: "owner-b" }, "2026-12")).summary.incomeCents).toBe(200n);
    expect(loadMonth.mock.calls).toEqual([[{ ownerId: "owner-a" }, "2026-12"], [{ ownerId: "owner-b" }, "2026-12"]]);
  });

  it("recusa mês inválido antes de consultar qualquer origem", async () => {
    const loadMonth = vi.fn();
    await expect(new MonthOverviewService({ loadMonth }).getMonth({ ownerId: "owner-a" }, "2027-13"))
      .rejects.toMatchObject({ code: "invalid_month" });
    expect(loadMonth).not.toHaveBeenCalled();
  });
});
