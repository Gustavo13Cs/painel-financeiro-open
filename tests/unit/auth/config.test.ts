import { describe, expect, it } from "vitest";
import { readAuthConfig } from "@/server/auth/config";

const environment = {
  NODE_ENV: "development",
  NEXTAUTH_URL: "http://127.0.0.1:3100",
  AUTH_SECRET: "local-test-session-secret-with-sufficient-length",
  AUTH_OIDC_CLIENT_ID: "1234567890-test.apps.googleusercontent.com",
  AUTH_OIDC_CLIENT_SECRET: "local-test-provider-secret",
  AUTH_OIDC_ISSUER: "https://accounts.google.com",
  APP_OWNER_SUBJECT: "112233445566778899001",
} as const;

describe("configuração de autenticação", () => {
  it("aceita HTTP local no desenvolvimento e HTTPS em produção", () => {
    expect(readAuthConfig(environment)?.ownerSubject).toBe("112233445566778899001");
    expect(
      readAuthConfig({
        ...environment,
        NODE_ENV: "production",
        NEXTAUTH_URL: "https://painel.example.invalid",
      })?.ownerSubject,
    ).toBe("112233445566778899001");
  });

  it.each([
    "NEXTAUTH_URL",
    "AUTH_SECRET",
    "AUTH_OIDC_CLIENT_ID",
    "AUTH_OIDC_CLIENT_SECRET",
    "AUTH_OIDC_ISSUER",
    "APP_OWNER_SUBJECT",
  ] as const)("recusa a configuração sem %s", (key) => {
    expect(readAuthConfig({ ...environment, [key]: undefined })).toBeNull();
  });

  it.each([
    ["AUTH_SECRET", "curto"],
    ["AUTH_SECRET", "replace-with-a-generated-secret-outside-git"],
    ["AUTH_OIDC_CLIENT_ID", "example-client-id"],
    ["AUTH_OIDC_CLIENT_SECRET", "example-client-secret"],
    ["AUTH_OIDC_ISSUER", "https://identity.example.invalid"],
    ["AUTH_OIDC_ISSUER", "https://accounts.google.com/"],
    ["APP_OWNER_SUBJECT", "replace-with-the-authorized-provider-subject"],
    ["APP_OWNER_SUBJECT", "   "],
    ["APP_OWNER_SUBJECT", "owner@example.invalid"],
    ["NEXTAUTH_URL", "https://user:password@painel.example.invalid"],
    ["NEXTAUTH_URL", "http://painel.example.invalid"],
    ["NEXTAUTH_URL", "localhost:3000"],
    ["NEXTAUTH_URL", "https://painel.example.invalid/another-app"],
    ["NEXTAUTH_URL", "https://painel.example.invalid?auth=alternate"],
  ])("recusa %s com valor inválido", (key, value) => {
    expect(readAuthConfig({ ...environment, [key]: value })).toBeNull();
  });

  it("recusa HTTP local em produção", () => {
    expect(readAuthConfig({ ...environment, NODE_ENV: "production" })).toBeNull();
  });
});
