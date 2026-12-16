import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: vi.fn(), grant: vi.fn(), cells: vi.fn(), sources: vi.fn(), sync: vi.fn(),
  ensureYear: vi.fn(), overview: vi.fn(),
}));
vi.mock("@/server/auth/config", () => ({ readAuthConfig: mocks.config }));
vi.mock("@/server/sheets-composition", () => ({
  getSheetsRepository: () => ({ getGrant: mocks.grant, listCells: mocks.cells }),
  ensureSheetSources: mocks.sources,
  getSheetSyncService: () => ({ sync: mocks.sync, ensureYear: mocks.ensureYear }),
}));
vi.mock("@/server/overview-composition", () => ({ syncOverviewToSheets: mocks.overview }));
vi.mock("@/server/planning-bills-composition", () => ({ getPlanningBillsRepository: async () => ({ sync: async () => undefined }) }));
import { GET, POST } from "@/app/api/jobs/sheets/route";

const secret = "fictitious-cron-secret-with-sufficient-length";
function request(authorization = `Bearer ${secret}`) {
  return new Request("http://localhost:3000/api/jobs/sheets", { method: "POST", headers: { authorization },
    body: JSON.stringify({ ownerId: "untrusted-other-owner" }) });
}
beforeEach(() => {
  vi.stubEnv("CRON_SECRET", secret);
  mocks.config.mockReturnValue({ ownerSubject: "server-owner" });
  mocks.grant.mockResolvedValue(null);
  mocks.sources.mockResolvedValue([]);
  mocks.cells.mockResolvedValue([]);
  mocks.sync.mockResolvedValue(undefined);
  mocks.ensureYear.mockResolvedValue({ activatedMonths: [] });
  mocks.overview.mockResolvedValue({ written: 0, unchanged: 0, deferred: [] });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("job privado Sheets", () => {
  it("GET do cron não aceita sessão ou ownerId na URL como autorização", async () => {
    const response = await GET(new Request("https://painel.example/api/jobs/sheets?ownerId=untrusted", {
      headers: { cookie: "next-auth.session-token=fictitious-session" },
    }));
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.config).not.toHaveBeenCalled();
    expect(mocks.grant).not.toHaveBeenCalled();
  });
  it("GET autenticado usa somente o proprietário configurado no servidor", async () => {
    const response = await GET(new Request("https://painel.example/api/jobs/sheets?ownerId=untrusted", {
      headers: { authorization: `Bearer ${secret}` },
    }));
    expect(await response.json()).toEqual({ status: "awaiting_google", synced: 0, failed: 0 });
    expect(mocks.grant).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" });
  });
  it("GET falha fechado com segredo de agendamento não configurado", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await GET(new Request("https://painel.example/api/jobs/sheets"))).status).toBe(503);
    expect(mocks.config).not.toHaveBeenCalled();
    expect(mocks.grant).not.toHaveBeenCalled();
  });
  it.each([undefined, "", "short", "replace-with-a-long-but-invalid-job-secret"])("fecha o endpoint sem segredo configurado", async (value) => {
    vi.stubEnv("CRON_SECRET", value);
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.config).not.toHaveBeenCalled(); expect(mocks.grant).not.toHaveBeenCalled();
  });
  it.each(["", "Bearer wrong", `bearer ${secret}`, `${secret}`])("nega cabeçalho inválido antes de acessar identidade ou dados", async (value) => {
    expect((await POST(request(value))).status).toBe(401);
    expect(mocks.config).not.toHaveBeenCalled(); expect(mocks.grant).not.toHaveBeenCalled();
  });
  it("nega configuração do proprietário ausente", async () => {
    mocks.config.mockReturnValue(null);
    expect((await POST(request())).status).toBe(503);
    expect(mocks.grant).not.toHaveBeenCalled();
  });
  it("aguarda consentimento sem consultar o Google e ignora ownerId recebido", async () => {
    expect(await (await POST(request())).json()).toEqual({ status: "awaiting_google", synced: 0, failed: 0 });
    expect(mocks.grant).toHaveBeenCalledWith({ ownerId: "server-owner" });
    expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("consulta só fontes autorizadas com meses ativados e informa falhas sem payload privado", async () => {
    mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher" });
    mocks.sources.mockResolvedValue([{ id: "one", year: 2026 }, { id: "two", year: 2026 }, { id: "three", year: 2026 }]);
    mocks.cells.mockImplementation(async (_owner, id) => id === "two" ? [] : [{}]);
    mocks.sync.mockImplementation(async (_owner, id) => { if (id === "three") throw new Error("private-provider-payload"); });
    const response = await POST(request());
    expect(await response.json()).toEqual({ status: "needs_attention", synced: 1, failed: 1 });
    expect(mocks.sync.mock.calls).toEqual([[{ ownerId: "server-owner" }, "one"], [{ ownerId: "server-owner" }, "three"]]);
    expect(mocks.ensureYear).not.toHaveBeenCalled();
    expect(mocks.overview).toHaveBeenCalledTimes(1);
  });

  it("ativa ano 2027 incompleto e então sincroniza a visão sem confiar no ownerId recebido", async () => {
    mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher" });
    mocks.sources.mockResolvedValue([{ id: "new-year", year: 2027 }]);
    const response = await POST(request());
    expect(await response.json()).toEqual({ status: "complete", synced: 1, failed: 0 });
    expect(mocks.ensureYear).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" }, "new-year");
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" }, "new-year");
    expect(mocks.overview).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" }, "new-year", expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
  });

  it("preserva o ano já ativado sem repetir ensureYear", async () => {
    mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher" });
    mocks.sources.mockResolvedValue([{ id: "ready-year", year: 2027 }]);
    mocks.cells.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({
      month: "2027-" + String(index + 1).padStart(2, "0"),
    })));
    expect(await (await POST(request())).json()).toEqual({ status: "complete", synced: 1, failed: 0 });
    expect(mocks.ensureYear).not.toHaveBeenCalled();
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" }, "ready-year");
  });

  it("falha de ativação não sincroniza nem publica um planejamento parcial como sucesso", async () => {
    mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher" });
    mocks.sources.mockResolvedValue([{ id: "new-year", year: 2027 }]);
    mocks.ensureYear.mockRejectedValue(new Error("private-provider-payload"));
    expect(await (await POST(request())).json()).toEqual({ status: "needs_attention", synced: 0, failed: 1 });
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.overview).not.toHaveBeenCalled();
  });
  it("não declara fonte sincronizada quando um ajuste ainda aguarda cobertura ou célula disponível", async () => {
    mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher" });
    mocks.sources.mockResolvedValue([{ id: "deferred-year", year: 2027 }]);
    mocks.overview.mockResolvedValue({ written: 0, unchanged: 0, deferred: [{ month: "2027-01", key: "cartao", reason: "coverage" }] });
    expect(await (await POST(request())).json()).toEqual({ status: "needs_attention", synced: 0, failed: 1 });
    expect(mocks.overview).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" }, "deferred-year", expect.any(String));
  });
});
