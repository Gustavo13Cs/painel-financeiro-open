import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeMonthSettingDescription } from "@/modules/overview/infrastructure/pg-month-settings";
import { DomainError } from "@/shared/domain/domain-error";
import { saveMonthSettingAction } from "@/app/(privado)/overview-actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), save: vi.fn(), sync: vi.fn(), sources: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/overview-composition", async () => ({
  getMonthSettingsRepository: () => ({ save: mocks.save }), syncOverviewToSheets: mocks.sync,
  normalizeMonthSettingDescription: (await import("@/modules/overview/infrastructure/pg-month-settings")).normalizeMonthSettingDescription,
}));
vi.mock("@/server/sheets-composition", () => ({ ensureSheetSources: mocks.sources }));
const owner = { ownerId: "month-note-owner-fixture" };
const initial = { status: "idle" as const, message: "" };
function form(changes: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ month: "2027-01", key: "outros", amount: "123,45", revision: "2", intent: "save", ...changes })) data.set(key, value);
  return data;
}
beforeEach(() => { vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner); mocks.sources.mockResolvedValue([]); mocks.sync.mockResolvedValue({ written: 0, unchanged: 1, deferred: [] }); });

describe("descrição dos ajustes mensais", () => {
  it("mantém quebras de linha e tabulação, normaliza CRLF e aceita nota vazia como remoção explícita", () => {
    expect(normalizeMonthSettingDescription("  Extra deste mês\r\nInclui\ttransporte  ")).toBe("Extra deste mês\nInclui\ttransporte");
    for (const value of [undefined, null, "", " \r\n\t "]) expect(normalizeMonthSettingDescription(value)).toBeNull();
    expect(normalizeMonthSettingDescription("a".repeat(500))).toHaveLength(500);
  });
  it.each(["a".repeat(501), "nota\u0000privada", "nota\u000bprivada", "nota\u007fprivada", 123])("recusa nota inválida sem repeti-la no erro", value => {
    expect(() => normalizeMonthSettingDescription(value)).toThrow(expect.objectContaining({ code: "invalid_month_setting_description" }));
  });
  it("salva descrição e valor na mesma operação com proprietário do servidor e revisão", async () => {
    expect((await saveMonthSettingAction(initial, form({ description: "  Inclui uma despesa extra\nTransporte  ", ownerId: "forged-owner" }))).status).toBe("success");
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(owner, { month: "2027-01", key: "outros", amountCents: 12345n, revision: 2, active: true, description: "Inclui uma despesa extra\nTransporte" });
  });
  it("não envia descrição às células numéricas da planilha", async () => {
    mocks.sources.mockResolvedValue([{ id: "source-fixture", year: 2027 }]);
    await saveMonthSettingAction(initial, form({ description: "Nota que fica somente no painel" }));
    expect(mocks.sync).toHaveBeenCalledWith(owner, "source-fixture", expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), "2027-01");
    expect(mocks.sync.mock.calls[0]).toHaveLength(4);
  });
  it("preserva descrição omitida e permite apagá-la explicitamente", async () => {
    await saveMonthSettingAction(initial, form());
    expect(mocks.save.mock.calls[0]?.[1]).toMatchObject({ description: undefined });
    await saveMonthSettingAction(initial, form({ description: "" }));
    expect(mocks.save.mock.calls[1]?.[1]).toMatchObject({ description: null });
  });
  it("preserva o texto e o valor digitados quando a revisão ficou antiga", async () => {
    mocks.save.mockRejectedValue(new DomainError("stale_month_setting", "O ajuste mudou em outra tela."));
    const result = await saveMonthSettingAction(initial, form({ description: "Minha nota\nAinda não salva", amount: "91,20" }));
    expect(result).toMatchObject({ status: "error", values: { amount: "91,20", description: "Minha nota\nAinda não salva" } });
    expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("limita nota no servidor e não grava parcialmente o valor quando ela é inválida", async () => {
    const result = await saveMonthSettingAction(initial, form({ description: "a".repeat(501) }));
    expect(result.status).toBe("error");
    expect(result.values?.description).toHaveLength(501);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("remoção desativa o ajuste sem sobrescrever a nota anterior com o formulário", async () => {
    await saveMonthSettingAction(initial, form({ intent: "remove", description: "a".repeat(501) }));
    expect(mocks.save).toHaveBeenCalledWith(owner, expect.objectContaining({ active: false, amountCents: 0n, description: undefined }));
  });
  it("nega acesso antes de consultar ou alterar uma nota", async () => {
    mocks.owner.mockRejectedValue(new Error("unauthorized-fixture"));
    await expect(saveMonthSettingAction(initial, form({ description: "Nota privada" }))).rejects.toThrow("unauthorized-fixture");
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
