import { afterEach, describe, expect, it, vi } from "vitest";
import config from "../../../next.config";

afterEach(() => vi.unstubAllEnvs());

describe("origem local do login", () => {
  it.each([
    ["http://localhost:3000", "127\\.0\\.0\\.1"],
    ["http://127.0.0.1:3100", "localhost"],
  ])("encaminha só a entrada do alias para a origem OAuth %s", async (origin, alias) => {
    vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("NEXTAUTH_URL", origin);
    expect(await config.redirects!()).toEqual([{
      source: "/entrar", has: [{ type: "host", value: alias }],
      destination: `${origin}/entrar`, permanent: false,
    }]);
  });
  it.each(["production", "test"])("não muda rotas em %s", async mode => {
    vi.stubEnv("NODE_ENV", mode); vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
    expect(await config.redirects!()).toEqual([]);
  });
  it.each(["", "http://external.example.invalid", "https://localhost:3000", "http://user:password@localhost:3000",
    "http://localhost:3000?token=value", "http://localhost:3000/other", "http://localhost:3000#fragment"])(
    "não cria redirecionamento local para configuração %s", async origin => {
      vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("NEXTAUTH_URL", origin);
      expect(await config.redirects!()).toEqual([]);
    },
  );
});
