import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@/shared/domain/domain-error";
import type { PreviewCheckState } from "@/app/(privado)/faturas/preview-check-actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), sources: vi.fn(), set: vi.fn(), remove: vi.fn(), sheets: vi.fn(), sync: vi.fn(), revalidate: vi.fn() }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/bank-composition", () => ({ ensureBankSources: mocks.sources, getBankRepository: () => ({ setPreviewCheck: mocks.set, removePreviewCheck: mocks.remove }) }));
vi.mock("@/server/sheets-composition", () => ({ ensureSheetSources: mocks.sheets }));
vi.mock("@/server/overview-composition", () => ({ syncOverviewToSheets: mocks.sync }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/shared/dates/calendar", async importOriginal => ({ ...await importOriginal<typeof import("@/shared/dates/calendar")>(), todayInSaoPaulo: () => "2027-01-15" }));
import { savePreviewCheckAction } from "@/app/(privado)/faturas/preview-check-actions";

const owner = { ownerId: "owner-server-preview-check-fixture" };
const sourceId = "00000000-0000-4000-8000-000000000111";
const accountId = "00000000-0000-4000-8000-000000000222";
const fingerprint = "a".repeat(64);
const source = { id: sourceId, institution: "nubank", itemId: "00000000-0000-4000-8000-000000000333",
  lastError: null, lastSuccessfulSync: new Date("2027-01-15T12:00:00Z"), lastCompletedVersion: 3 };
const initial: PreviewCheckState = { status: "idle", message: "" };
function form(changes: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ sourceId, accountId, periodKey: "2027-01", expectedVersion: "3", expectedFingerprint: fingerprint,
    revision: "0", total: "234,56", checkedOn: "2027-01-15", confirmed: "on", intent: "save", ...changes })) data.set(key, value);
  return data;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.owner.mockResolvedValue(owner); mocks.sources.mockResolvedValue([source]);
  mocks.set.mockResolvedValue(undefined); mocks.remove.mockResolvedValue(undefined);
  mocks.sheets.mockResolvedValue([{ id: "sheet-fixture", year: 2027 }]);
  mocks.sync.mockResolvedValue({ written: 0, unchanged: 1, deferred: [] });
});

describe("conferência do total de prévia pelo proprietário", () => {
  it("usa identidade do servidor, centavos exatos e o fingerprint/versionamento da observação", async () => {
    expect(await savePreviewCheckAction(initial, form({ ownerId: "intruso" }))).toMatchObject({ status: "success" });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith(owner, { sourceId, accountId, periodKey: "2027-01", expectedVersion: 3,
      expectedFingerprint: fingerprint, revision: 0, totalCents: 23_456n, checkedOn: "2027-01-15" });
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith(owner, "sheet-fixture", "2027-01-15", "2027-01");
  });
  it.each([{ confirmed: "" }, { expectedFingerprint: "outdated" }, { expectedVersion: "0" }, { checkedOn: "2027-01-16" },
    { total: "-1,00" }, { periodKey: "unassigned" }] as Record<string, string>[])("recusa entrada inválida sem gravar %o", async changes => {
    const result = await savePreviewCheckAction(initial, form(changes));
    expect(result).toMatchObject({ status: "error", values: expect.objectContaining(changes) });
    expect(mocks.set).not.toHaveBeenCalled(); expect(mocks.remove).not.toHaveBeenCalled(); expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("nega fonte fora da lista autorizada antes de gravar ou enviar planilha", async () => {
    mocks.sources.mockResolvedValue([]);
    expect(await savePreviewCheckAction(initial, form())).toMatchObject({ status: "error" });
    expect(mocks.set).not.toHaveBeenCalled(); expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("recusa nova conferência quando a última coleta falhou", async () => {
    mocks.sources.mockResolvedValue([{ ...source, lastError: "pluggy_unavailable" }]);
    expect(await savePreviewCheckAction(initial, form())).toMatchObject({ status: "error" });
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it("mudança da prévia mantém conflito do repositório e não envia projeção", async () => {
    mocks.set.mockRejectedValue(new DomainError("bank_preview_check_stale", "A prévia mudou. Confira novamente."));
    expect(await savePreviewCheckAction(initial, form())).toMatchObject({ status: "error", message: "A prévia mudou. Confira novamente." });
    expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("remove conferência com CAS sem exigir valor ou checkbox de uma nova conferência", async () => {
    expect(await savePreviewCheckAction(initial, form({ intent: "remove", revision: "4", total: "", checkedOn: "", confirmed: "" })))
      .toMatchObject({ status: "success", message: expect.stringContaining("Conferência removida") });
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(owner, { sourceId, accountId, periodKey: "2027-01", revision: 4 });
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it("permite remover uma conferência antiga de uma fonte autorizada cuja coleta falhou", async () => {
    mocks.sources.mockResolvedValue([{ ...source, lastError: "pluggy_unavailable" }]);
    expect(await savePreviewCheckAction(initial, form({ intent: "remove", revision: "1" }))).toMatchObject({ status: "success" });
    expect(mocks.remove).toHaveBeenCalled();
  });
  it("uma parte adiada da planilha continua explícita mesmo depois de gravar a conferência", async () => {
    mocks.sync.mockResolvedValue({ written: 1, unchanged: 0, deferred: [{ month: "2027-01", key: "cartao", reason: "coverage" }] });
    expect(await savePreviewCheckAction(initial, form())).toMatchObject({ status: "success", message: expect.stringContaining("aguarda envio ou conferência") });
    expect(mocks.set).toHaveBeenCalled();
  });
  it("falha de envio posterior não diz que a conferência deixou de ser salva", async () => {
    mocks.sync.mockRejectedValue(new Error("sheet fixture offline"));
    expect(await savePreviewCheckAction(initial, form())).toMatchObject({ status: "success", message: expect.stringContaining("Total conferido salvo") });
  });
  it("propaga recusa de identidade sem disfarçar o redirecionamento como erro do formulário", async () => {
    const denied = new Error("AUTH_REDIRECT_FIXTURE"); mocks.owner.mockRejectedValue(denied);
    await expect(savePreviewCheckAction(initial, form())).rejects.toBe(denied);
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
