import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@/shared/domain/domain-error";
import { saveMonthSettingAction } from "@/app/(privado)/overview-actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), save: vi.fn(), sync: vi.fn(), sources: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/overview-composition", () => ({
  getMonthSettingsRepository: () => ({ save: mocks.save }), syncOverviewToSheets: mocks.sync,
  normalizeMonthSettingDescription: (value: string) => value.trim() || null,
}));
vi.mock("@/server/sheets-composition", () => ({ ensureSheetSources: mocks.sources }));

const owner = { ownerId: "fictitious-month-setting-owner" };
const initial = { status: "idle" as const, message: "" };
function form(changes: Record<string, string> = {}) {
  const result = new FormData();
  for (const [key, value] of Object.entries({ month: "2027-02", key: "outros", amount: "100,25", revision: "3", intent: "save", ...changes })) result.set(key, value);
  return result;
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner);
  mocks.sources.mockResolvedValue([{ id: "source-2026", year: 2026 }, { id: "source-2027", year: 2027 }]);
  mocks.sync.mockResolvedValue({ written: 1, unchanged: 0, deferred: [] });
});

describe("entrega dos ajustes mensais à planilha", () => {
  it("envia somente o mês alterado depois de salvar e mantém identidade do servidor", async () => {
    const result = await saveMonthSettingAction(initial, form({ ownerId: "forged-owner" }));
    expect(result).toEqual({ status: "success", message: "Valor salvo no painel e atualizado na planilha." });
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ month: "2027-02", amountCents: 10025n, revision: 3 }));
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith(owner, "source-2027", expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), "2027-02");
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.sync.mock.invocationCallOrder[0]!);
  });
  it.each(["pending", "conflict", "readonly", "coverage", "missing-cell", "missing-month"])("não declara entrega quando a composição informa %s", async reason => {
    mocks.sync.mockResolvedValue({ written: 0, unchanged: 0, deferred: [{ month: "2027-02", key: "outros", reason }] });
    const result = await saveMonthSettingAction(initial, form());
    expect(result.status).toBe("success");
    expect(result.message).toContain("Ajuste salvo no painel");
    expect(result.message).toContain("aguardando envio ou conferência");
    expect(result.message).not.toContain("atualizado na planilha");
  });
  it("mantém o ajuste salvo quando faltam fonte, concessão ou rede", async () => {
    mocks.sources.mockResolvedValue([]);
    expect((await saveMonthSettingAction(initial, form())).message).toContain("aguardando envio");
    expect(mocks.sync).not.toHaveBeenCalled();
    mocks.sources.mockResolvedValue([{ id: "source-2027", year: 2027 }]);
    mocks.sync.mockRejectedValue(new DomainError("sheets_reauthorization_required", "Conecte o Google."));
    expect((await saveMonthSettingAction(initial, form())).message).toContain("aguardando envio");
    mocks.sync.mockRejectedValue(new Error("private-provider-payload"));
    const result = await saveMonthSettingAction(initial, form());
    expect(result.message).toContain("aguardando envio");
    expect(result.message).not.toContain("private-provider-payload");
    expect(mocks.save).toHaveBeenCalledTimes(3);
  });
  it("a remoção reavalia fontes do mesmo mês sem enviar zero como nova despesa", async () => {
    const result = await saveMonthSettingAction(initial, form({ intent: "remove", amount: "invalid-unused" }));
    expect(result.message).toContain("Ajuste removido");
    expect(mocks.save).toHaveBeenCalledWith(owner, expect.objectContaining({ active: false, amountCents: 0n }));
    expect(mocks.sync).toHaveBeenCalledWith(owner, "source-2027", expect.any(String), "2027-02");
    expect(mocks.sync.mock.calls[0]).toHaveLength(4);
  });
  it("não confunde um valor já coincidente no cache com uma nova atualização do Google", async () => {
    mocks.sync.mockResolvedValue({ written: 0, unchanged: 1, deferred: [] });
    const result = await saveMonthSettingAction(initial, form());
    expect(result.message).toContain("última consulta da planilha");
    expect(result.message).not.toContain("atualizado na planilha");
  });
  it("uma revisão antiga não produz envio nem esconde os campos digitados", async () => {
    mocks.save.mockRejectedValue(new DomainError("stale_month_setting", "Atualize a revisão."));
    const result = await saveMonthSettingAction(initial, form());
    expect(result).toMatchObject({ status: "error", values: { month: "2027-02", amount: "100,25" } });
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();
  });
});
