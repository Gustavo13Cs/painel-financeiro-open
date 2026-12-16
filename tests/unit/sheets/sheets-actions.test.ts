import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@/shared/domain/domain-error";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), sync: vi.fn(), planning: vi.fn(), overview: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/auth/config", () => ({ readAuthConfig: vi.fn() }));
vi.mock("@/server/sheets-composition", () => ({
  getSheetSyncService: () => ({ sync: mocks.sync }), getSheetsRepository: vi.fn(), sheetsEncryptionReady: vi.fn(),
}));
vi.mock("@/server/planning-bills-composition", () => ({ syncPlanningBillsForSource: mocks.planning }));
vi.mock("@/server/overview-composition", () => ({ syncOverviewToSheets: mocks.overview }));
import { syncSheetsAction } from "@/app/(privado)/integracoes/actions";

const owner = { ownerId: "fictitious-sheets-command-owner" };
const sourceId = "00000000-0000-4000-8000-000000000007";
const initial = { status: "idle" as const, message: "" };
function form(value = sourceId) { const data = new FormData(); data.set("sourceId", value); data.set("ownerId", "forged-owner"); return data; }
beforeEach(() => {
  vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner); mocks.overview.mockResolvedValue({ written: 1, unchanged: 0, deferred: [] });
});

describe("consulta manual das planilhas", () => {
  it("relê a fonte antes de reavaliar e enviar ajustes locais, usando o proprietário verificado", async () => {
    const result = await syncSheetsAction(initial, form());
    expect(result.status).toBe("success");
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith(owner, sourceId);
    expect(mocks.planning).toHaveBeenCalledExactlyOnceWith(owner, sourceId);
    expect(mocks.overview).toHaveBeenCalledExactlyOnceWith(owner, sourceId, expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u));
    expect(mocks.sync.mock.invocationCallOrder[0]).toBeLessThan(mocks.overview.mock.invocationCallOrder[0]!);
    expect(mocks.revalidate).toHaveBeenCalledWith("/contas");
  });
  it("informa quando um ajuste permanece bloqueado por cobertura ou conferência", async () => {
    mocks.overview.mockResolvedValue({ written: 0, unchanged: 0, deferred: [{ month: "2027-01", key: "cartao", reason: "coverage" }] });
    const result = await syncSheetsAction(initial, form());
    expect(result.status).toBe("error"); expect(result.message).toContain("aguardando envio ou conferência");
  });
  it("falha na leitura preserva o conflito e não tenta sobrescrevê-lo com o ajuste", async () => {
    mocks.sync.mockRejectedValue(new DomainError("sheet_sync_conflicts", "Revise as alterações no planejamento."));
    expect(await syncSheetsAction(initial, form())).toEqual({ status: "error", message: "Revise as alterações no planejamento." });
    expect(mocks.overview).not.toHaveBeenCalled();
  });
  it("nega identidade ou identificador inválido antes de consultar dados", async () => {
    expect((await syncSheetsAction(initial, form("invalid-source"))).status).toBe("error");
    expect(mocks.sync).not.toHaveBeenCalled();
    mocks.owner.mockRejectedValue(new Error("unauthorized-fixture"));
    await expect(syncSheetsAction(initial, form())).rejects.toThrow("unauthorized-fixture");
    expect(mocks.sync).not.toHaveBeenCalled();
  });
});
