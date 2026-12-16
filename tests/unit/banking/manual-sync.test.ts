import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@/shared/domain/domain-error";

const mocks = vi.hoisted(() => ({
  owner: vi.fn(), sources: vi.fn(), sync: vi.fn(), cards: vi.fn(), revalidate: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/bank-composition", () => ({
  ensureBankSources: mocks.sources, getBankSyncService: () => ({ sync: mocks.sync }),
}));
vi.mock("@/server/cards-composition", () => ({ synchronizeCardObservations: mocks.cards }));
import { syncBankAction } from "@/app/(privado)/faturas/actions";

const owner = { ownerId: "fixture-owner" };
const nubank = { id: "00000000-0000-4000-8000-000000000001", institution: "nubank", itemId: "private-item" };
const mercado = { id: "00000000-0000-4000-8000-000000000002", institution: "mercado-pago" };
const synced = { status: "synced", sourceUpdatedAt: new Date("2026-01-01T19:00:00Z"),
  nextAutoSyncAt: new Date("2026-01-02T19:00:00Z") };

function refresh(sourceId: string) {
  const form = new FormData();
  form.set("sourceId", sourceId);
  form.set("ownerId", "forged-owner");
  form.set("itemId", "forged-item");
  return syncBankAction({ status: "idle", message: "" }, form);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-01-02T16:00:00Z") });
  mocks.owner.mockResolvedValue(owner);
  mocks.sources.mockResolvedValue([nubank, mercado]);
  mocks.sync.mockResolvedValue(synced);
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe("atualização manual em Compras e Faturas", () => {
  it("consulta somente a instituição selecionada e distingue o horário da Pluggy do horário do clique", async () => {
    const result = await refresh(nubank.id);
    expect(mocks.sources).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith(owner, nubank.id, { force: true });
    expect(mocks.cards).toHaveBeenCalledExactlyOnceWith(owner);
    expect(result.status).toBe("success");
    expect(result.message).toContain("Nubank");
    expect(result.message).toContain("01/01/2026, 16:00");
    expect(result.message).toContain("02/01/2026, 16:00");
    expect(result.message).toContain("Consulta do painel em 02/01/2026, 13:00");
    expect(result.message).not.toMatch(/Mercado Pago|private-item|forged/);
    for (const path of ["/compras", "/painel", "/cartoes", "/faturas", "/analises", "/integracoes"]) {
      expect(mocks.revalidate).toHaveBeenCalledWith(path);
    }
  });

  it("consulta as duas conexões uma vez e omite uma previsão vencida ou ausente", async () => {
    mocks.sync.mockResolvedValueOnce({ ...synced, nextAutoSyncAt: synced.sourceUpdatedAt })
      .mockResolvedValueOnce({ status: "synced", sourceUpdatedAt: null, nextAutoSyncAt: null });
    const result = await refresh("all");
    expect(mocks.sync.mock.calls).toEqual([[owner, nubank.id, { force: true }], [owner, mercado.id, { force: true }]]);
    expect(mocks.cards).toHaveBeenCalledExactlyOnceWith(owner);
    expect(result.status).toBe("success");
    expect(result.message).toMatch(/Nubank.*16:00.*\nMercado Pago.*não informou/);
    expect(result.message).not.toContain("prevista");
  });

  it("aplica a fonte bem-sucedida mesmo quando a outra está limitada", async () => {
    mocks.sync.mockRejectedValueOnce(new DomainError("pluggy_rate_limited", "Aguarde antes de tentar novamente."));
    const result = await refresh("all");
    expect(result.status).toBe("error");
    expect(result.message).toMatch(/Nubank.*Aguarde.*\nMercado Pago.*16:00/);
    expect(mocks.cards).toHaveBeenCalledExactlyOnceWith(owner);
  });

  it("preserva a autenticação obrigatória e recusa fontes fora do espaço", async () => {
    mocks.owner.mockRejectedValueOnce(new Error("login"));
    await expect(refresh("all")).rejects.toThrow("login");
    expect(mocks.sources).not.toHaveBeenCalled();
    expect((await refresh("00000000-0000-4000-8000-000000000003")).status).toBe("error");
    expect((await refresh("")).status).toBe("error");
    mocks.sources.mockResolvedValueOnce([]);
    expect((await refresh("all")).message).toContain("Integrações");
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.cards).not.toHaveBeenCalled();
  });

  it("não expõe falhas externas nem anuncia sucesso quando nenhuma fonte concluiu", async () => {
    mocks.sync.mockRejectedValue(new Error("private-payload"));
    const result = await refresh("all");
    expect(result.status).toBe("error");
    expect(result.message).not.toContain("private-payload");
    expect(mocks.cards).not.toHaveBeenCalled();
  });

  it("informa se a coleta terminou mas não foi possível atualizar os totais", async () => {
    mocks.cards.mockRejectedValueOnce(new Error("private-payload"));
    const result = await refresh(nubank.id);
    expect(result.status).toBe("error");
    expect(result.message).toContain("Dados recebidos");
    expect(result.message).not.toContain("private-payload");
    expect(mocks.revalidate).toHaveBeenCalledWith("/compras");
  });
});
