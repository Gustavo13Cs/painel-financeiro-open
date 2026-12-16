import type { Account } from "next-auth";
import { decode, encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/auth/[...nextauth]/route";
import type { AuthConfig } from "@/server/auth/config";
import { createAuthOptions } from "@/server/auth/options";
import {
  getOwnerContext,
  isAuthenticationConfigured,
  requireOwnerContext,
} from "@/server/auth/owner";

const config = {
  secret: "local-test-session-secret-with-sufficient-length",
  clientId: "1234567890-test.apps.googleusercontent.com",
  clientSecret: "local-test-provider-secret",
  issuer: "https://accounts.google.com",
  ownerSubject: "112233445566778899001",
} satisfies AuthConfig;

const claims = {
  sub: "112233445566778899001",
  ownerIssuer: "https://accounts.google.com",
  ownerVersion: 1,
};
const user = {
  id: "112233445566778899001",
  name: "Pessoa Fictícia",
  email: "pessoa@example.invalid",
};
const account: Account = {
  provider: "google",
  type: "oauth",
  providerAccountId: "112233445566778899001",
  access_token: "token-oauth-ficticio",
  refresh_token: "refresh-oauth-ficticio",
};
const profile = {
  iss: "https://accounts.google.com",
  sub: "112233445566778899001",
};
const options = createAuthOptions(config);
const callbacks = options.callbacks!;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sessão privada", () => {
  it("armazena concessão Sheets somente após validar o proprietário e o escopo", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const signIn = createAuthOptions(config, save).callbacks!.signIn!;
    const scope = "openid https://www.googleapis.com/auth/spreadsheets";
    expect(await signIn({ user, account: { ...account, scope }, profile: { ...profile, sub: "other-subject" } })).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(await signIn({ user, account, profile })).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(await signIn({ user, account: { ...account, scope }, profile })).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith(config.ownerSubject, expect.objectContaining({ scope }));
  });
  it("configura um único provedor Google e sessão JWT de uma hora", () => {
    expect(options.providers.map((provider) => provider.id)).toEqual(["google"]);
    expect(options.adapter).toBeUndefined();
    expect(options.session).toMatchObject({ strategy: "jwt", maxAge: 3600 });
    expect(options.jwt?.maxAge).toBe(3600);
  });

  it("autoriza no callback de login somente a identidade permitida", async () => {
    expect(await callbacks.signIn!({ user, account, profile })).toBe(true);
    const anotherProfile = { ...profile, sub: "998877665544332211001" };
    expect(await callbacks.signIn!({ user, account, profile: anotherProfile })).toBe(false);
  });

  it("preserva somente as claims de identidade no token de login", async () => {
    const token = await callbacks.jwt!({ token: user, account, profile, user, trigger: "signIn" });
    expect(token).toEqual(claims);
  });

  it("ignora dados submetidos pelo cliente na atualização da sessão", async () => {
    const token = await callbacks.jwt!({
      token: { ...claims, accessToken: "token-oauth-ficticio" },
      account: null,
      user,
      trigger: "update",
      session: { ...claims, sub: "998877665544332211001", ownerId: "998877665544332211001" },
    });
    expect(token).toEqual(claims);
  });

  it("recusa atualização que tenta transformar token sem identidade em sessão", async () => {
    await expect(
      async () => callbacks.jwt!({
        token: {},
        account: null,
        user,
        trigger: "update",
        session: claims,
      }),
    ).rejects.toThrow();
  });

  it("expõe apenas id e expiração na sessão", async () => {
    const expires = "2027-01-01T01:00:00.000Z";
    const session = await callbacks.session!({
      session: { user, expires },
      token: { ...claims, email: user.email, accessToken: account.access_token },
      user: { ...user, emailVerified: null },
      newSession: { ownerId: "998877665544332211001" },
      trigger: "update",
    });
    expect(session).toEqual({ user: { id: "112233445566778899001" }, expires });
  });

  it("perde as sessões existentes quando o segredo é rotacionado", async () => {
    const cookie = await encode({
      secret: options.secret!,
      maxAge: options.jwt?.maxAge,
      token: claims,
    });
    const rotated = createAuthOptions({
      ...config,
      secret: "rotated-local-test-session-secret-with-sufficient-length",
    });

    await expect(decode({ secret: options.secret!, token: cookie })).resolves.toMatchObject(claims);
    await expect(decode({ secret: rotated.secret!, token: cookie })).rejects.toThrow();
    await expect(decode({ secret: options.secret!, token: `${cookie}.alterado` })).rejects.toThrow();
  });

  it("descarta metadados e códigos fornecidos por clientes nos logs de autenticação", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(console, "log").mockImplementation(() => {});
    const privateValue = "segredo-ficticio-que-nao-pode-aparecer";
    const clientWarn = options.logger!.warn! as (code: string) => void;

    options.logger!.error!(privateValue, { error: new Error(privateValue) });
    clientWarn(privateValue);
    options.logger!.debug!(privateValue, { accessToken: privateValue });

    expect(JSON.stringify([stderr.mock.calls, warn.mock.calls, debug.mock.calls])).not.toContain(
      privateValue,
    );
  });
});

it.each([["GET", GET], ["POST", POST]] as const)(
  "fecha a rota de autenticação %s sem configuração",
  async (method, handler) => {
    vi.stubEnv("AUTH_SECRET", undefined);
    const response = await handler(
      new NextRequest("http://localhost:3000/api/auth/session", { method }),
      { params: Promise.resolve({ nextauth: ["session"] }) },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: "Autenticação indisponível." });
  },
);

it("reavalia as variáveis de ambiente a cada leitura", () => {
  vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
  vi.stubEnv("AUTH_SECRET", config.secret);
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", config.clientId);
  vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", config.clientSecret);
  vi.stubEnv("AUTH_OIDC_ISSUER", config.issuer);
  vi.stubEnv("APP_OWNER_SUBJECT", config.ownerSubject);
  expect(isAuthenticationConfigured()).toBe(true);

  vi.stubEnv("APP_OWNER_SUBJECT", undefined);
  expect(isAuthenticationConfigured()).toBe(false);
});

it("redireciona para entrar quando a configuração não permite sessão", async () => {
  vi.stubEnv("AUTH_SECRET", undefined);
  expect(await getOwnerContext()).toBeNull();
  await expect(requireOwnerContext()).rejects.toMatchObject({
    digest: expect.stringContaining(";/entrar;"),
  });
});
