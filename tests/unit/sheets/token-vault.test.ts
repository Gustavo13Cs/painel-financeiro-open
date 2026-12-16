import { describe, expect, it } from "vitest";

import { readIntegrationKey, TokenVault } from "@/modules/sheets/infrastructure/token-vault";

const key = Buffer.alloc(32, 7);
const context = "owner:fictional-owner:provider:google-sheets";

describe("readIntegrationKey", () => {
  it("decodifica apenas uma chave base64 canônica de 32 bytes", () => {
    expect(readIntegrationKey({ INTEGRATION_ENCRYPTION_KEY: key.toString("base64") })).toEqual(key);
  });

  it.each([undefined, "", "not-a-key", Buffer.alloc(31).toString("base64"),
    Buffer.alloc(33).toString("base64"), `${key.toString("base64")}\n`,
    key.toString("base64").slice(0, -1), `${"A".repeat(42)}B=`])("recusa configuração inválida sem expor o valor", (encoded) => {
    expect(() => readIntegrationKey({ INTEGRATION_ENCRYPTION_KEY: encoded })).toThrow(
      expect.objectContaining({ code: "integration_key_invalid" }),
    );
  });
});

describe("TokenVault", () => {
  it("cifra e recupera somente no mesmo contexto e usa nonce novo", () => {
    const vault = new TokenVault(key);
    const token = "fictional-refresh-token-á";
    const first = vault.seal(token, context);
    const second = vault.seal(token, context);
    expect(first).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/u);
    expect(first).not.toBe(second);
    expect(first).not.toContain(token);
    expect(vault.open(first, context)).toBe(token);
  });

  it("recusa outra chave, proprietário ou provedor com o mesmo erro seguro", () => {
    const vault = new TokenVault(key);
    const sealed = vault.seal("fictional-refresh-token", context);
    const attempts = [
      () => new TokenVault(Buffer.alloc(32, 8)).open(sealed, context),
      () => vault.open(sealed, "owner:another:provider:google-sheets"),
      () => vault.open(sealed, "owner:fictional-owner:provider:another"),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow(expect.objectContaining({ code: "integration_token_invalid" }));
    }
  });

  it("recusa adulterações em cada componente e formatos inválidos", () => {
    const vault = new TokenVault(key);
    const sealed = vault.seal("fictional-refresh-token", context);
    const parts = sealed.split(".");
    const altered = parts.map((part, index) => parts.map((original, i) => i === index
      ? `${part[0] === "A" ? "B" : "A"}${part.slice(1)}` : original).join("."));
    for (const invalid of ["", "v2.a.b.c", `${sealed}.extra`, `${sealed}=`, ...altered]) {
      expect(() => vault.open(invalid, context)).toThrow(
        expect.objectContaining({ code: "integration_token_invalid" }),
      );
    }
  });

  it("copia a chave de entrada e recusa chaves, valores e contextos inválidos", () => {
    const mutable = Buffer.from(key);
    const vault = new TokenVault(mutable);
    mutable.fill(0);
    const sealed = vault.seal("fictional-refresh-token", context);
    expect(new TokenVault(key).open(sealed, context)).toBe("fictional-refresh-token");
    expect(() => new TokenVault(Buffer.alloc(31))).toThrow(
      expect.objectContaining({ code: "integration_key_invalid" }),
    );
    for (const value of ["", "a".repeat(32_769)]) {
      expect(() => vault.seal(value, context)).toThrow(
        expect.objectContaining({ code: "integration_token_invalid" }),
      );
    }
    expect(() => vault.seal("fictional-token", "")).toThrow(
      expect.objectContaining({ code: "integration_token_invalid" }),
    );
  });
});
