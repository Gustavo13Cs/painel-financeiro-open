import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ auth: vi.fn(), ready: vi.fn(), sources: vi.fn(), sync: vi.fn(), cards: vi.fn() }));
vi.mock("@/server/cards-composition", () => ({ synchronizeCardObservations: mocks.cards }));
vi.mock("@/server/auth/config", () => ({ readAuthConfig: mocks.auth }));
vi.mock("@/server/bank-composition", () => ({ bankConfigReady: mocks.ready, ensureBankSources: mocks.sources,
  getBankSyncService: () => ({ sync: mocks.sync }) }));
import { GET, POST } from "@/app/api/jobs/banks/route";
const secret = "fictional-bank-job-secret-with-enough-length";
function request(header = `Bearer ${secret}`) { return new Request("http://localhost:3000/api/jobs/banks", {
  method: "POST", headers: { authorization: header }, body: JSON.stringify({ ownerId: "untrusted-owner" }),
}); }
beforeEach(() => { vi.stubEnv("CRON_SECRET", secret); mocks.auth.mockReturnValue({ ownerSubject: "server-owner" });
  mocks.ready.mockReturnValue(true); mocks.sources.mockResolvedValue([{ id: "one" }, { id: "two" }]); mocks.sync.mockResolvedValue({ status: "synced" }); });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("job bancário privado", () => {
  it("GET do cron nega cookies e proprietário na URL sem o segredo", async () => {
    const response = await GET(new Request("https://painel.example/api/jobs/banks?ownerId=untrusted", {
      headers: { cookie: "next-auth.session-token=fictitious-session" },
    }));
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();
  });
  it("GET autenticado sincroniza somente as fontes do proprietário do servidor", async () => {
    const response = await GET(new Request("https://painel.example/api/jobs/banks?ownerId=untrusted", {
      headers: { authorization: `Bearer ${secret}` },
    }));
    expect(await response.json()).toEqual({ status: "complete", synced: 2, skipped: 0, failed: 0 });
    expect(mocks.sources).toHaveBeenCalledExactlyOnceWith({ ownerId: "server-owner" });
    expect(mocks.sync.mock.calls).toEqual([[{ ownerId: "server-owner" }, "one"], [{ ownerId: "server-owner" }, "two"]]);
  });
  it("GET falha fechado quando a identidade do proprietário está ausente", async () => {
    mocks.auth.mockReturnValue(null);
    expect((await GET(new Request("https://painel.example/api/jobs/banks", {
      headers: { authorization: `Bearer ${secret}` },
    }))).status).toBe(503);
    expect(mocks.sources).not.toHaveBeenCalled();
  });
  it("sem segredo ou credencial válida não consulta proprietário nem fontes", async () => {
    expect((await POST(request("Bearer wrong"))).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "replace-with-an-unconfigured-long-value");
    expect((await POST(request())).status).toBe(503);
    expect(mocks.auth).not.toHaveBeenCalled(); expect(mocks.sources).not.toHaveBeenCalled();
  });
  it("sem proprietário falha fechado", async () => {
    mocks.auth.mockReturnValue(null);
    expect((await POST(request())).status).toBe(503); expect(mocks.sources).not.toHaveBeenCalled();
  });
  it("sem configuração informa pendência sem rede", async () => {
    mocks.ready.mockReturnValue(false);
    expect(await (await POST(request())).json()).toEqual({ status: "awaiting_configuration", synced: 0, skipped: 0, failed: 0 });
    expect(mocks.sync).not.toHaveBeenCalled();
  });
  it("usa proprietário do servidor, respeita cooldown e sinaliza falha parcial sem payload", async () => {
    mocks.sources.mockResolvedValue([{ id: "one" }, { id: "two" }, { id: "three" }]);
    mocks.sync.mockImplementation(async (_owner, id) => { if (id === "two") return { status: "skipped" };
      if (id === "three") throw new Error("private-payload"); return { status: "synced" }; });
    const response = await POST(request());
    expect(await response.json()).toEqual({ status: "needs_attention", synced: 1, skipped: 1, failed: 1 });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.sync.mock.calls.every(([context]) => context.ownerId === "server-owner")).toBe(true);
  });
});
