import { beforeEach, describe, expect, it, vi } from "vitest";

const overview = vi.hoisted(() => vi.fn());
vi.mock("@/server/overview-composition", () => ({ getMonthOverview: overview }));
import { resolveFinanceMonth } from "@/server/finance-month";

const owner = { ownerId: "fictitious-finance-month-owner" };
beforeEach(() => { overview.mockReset(); });

describe("seleção do mês financeiro no servidor", () => {
  it("preserva a consulta explícita do histórico sem consultar outro mês", async () => {
    expect(await resolveFinanceMonth(owner, "2026-09", "2026-12-07")).toBe("2026-09");
    expect(overview).not.toHaveBeenCalled();
  });
  it("recusa mês explícito inválido sem substituir silenciosamente", async () => {
    await expect(resolveFinanceMonth(owner, "2026-13", "2026-12-07")).rejects.toMatchObject({ code: "invalid_month" });
    expect(overview).not.toHaveBeenCalled();
  });
  it("deriva o próximo mês dos pagamentos locais e mantém o proprietário do servidor", async () => {
    overview.mockResolvedValue({
      bills: [{ id: "bill", dueDate: "2026-12-10", amountCents: 100n, paidCents: 100n }],
      cardsWorkspace: { cards: [], invoices: [], coverage: { confirmed: false, cardIds: [] } },
      summary: { coverage: "complete" }, plannedRows: [], cardNeedsReview: false, billPlanLinks: [],
    });
    expect(await resolveFinanceMonth(owner, undefined, "2026-12-07")).toBe("2027-01");
    expect(overview).toHaveBeenCalledExactlyOnceWith(owner, "2026-12", "2026-12-07", false);
  });
  it("o mês civil permanece quando não existem obrigações registradas", async () => {
    overview.mockResolvedValue({
      bills: [], cardsWorkspace: { cards: [], invoices: [], coverage: { confirmed: false, cardIds: [] } },
      summary: { coverage: "complete" }, plannedRows: [], cardNeedsReview: false, billPlanLinks: [],
    });
    expect(await resolveFinanceMonth(owner, undefined, "2026-12-07")).toBe("2026-12");
  });
  it("propaga falha de infraestrutura sem convertê-la em mês vazio ou inválido", async () => {
    const unavailable = new Error("fictitious database unavailable");
    overview.mockRejectedValue(unavailable);
    await expect(resolveFinanceMonth(owner, undefined, "2026-12-07")).rejects.toBe(unavailable);
  });
});
