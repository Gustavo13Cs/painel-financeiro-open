import { describe, expect, it } from "vitest";
import { readBankPilotConfig } from "@/modules/banking/application/pluggy-config";

const env = {
  PLUGGY_CLIENT_ID: "10000000-0000-4000-8000-000000000001",
  PLUGGY_CLIENT_SECRET: "fictitious-client-secret-only-for-tests",
  PLUGGY_NUBANK_ITEM_ID: "20000000-0000-4000-8000-000000000001",
  PLUGGY_MERCADO_PAGO_ITEM_ID: "20000000-0000-4000-8000-000000000002",
};

describe("configuração privada do piloto bancário", () => {
  it("exige as duas conexões declaradas e não consulta URLs configuráveis", () => {
    expect(readBankPilotConfig({ ...env, PLUGGY_API_BASE_URL: "https://untrusted.invalid" })).toEqual({
      clientId: env.PLUGGY_CLIENT_ID, clientSecret: env.PLUGGY_CLIENT_SECRET,
      connections: [
        { institution: "nubank", itemId: env.PLUGGY_NUBANK_ITEM_ID },
        { institution: "mercado-pago", itemId: env.PLUGGY_MERCADO_PAGO_ITEM_ID },
      ],
    });
  });
  it.each(Object.keys(env) as (keyof typeof env)[])("recusa %s ausente sem expor os valores", (key) => {
    expect(() => readBankPilotConfig({ ...env, [key]: undefined })).toThrow(
      expect.objectContaining({ code: "pluggy_configuration_missing" }),
    );
    try { readBankPilotConfig({ ...env, [key]: undefined }); } catch (error) {
      expect(String(error)).not.toContain(env.PLUGGY_CLIENT_SECRET);
      expect(String(error)).not.toContain(env.PLUGGY_NUBANK_ITEM_ID);
    }
  });
  it.each(["short", "example-secret-for-testing", "secret with spaces", "*".repeat(30), "•".repeat(30), "x".repeat(1025), "line\nbreak-not-a-secret"])("recusa secret inválido", (value) => {
    expect(() => readBankPilotConfig({ ...env, PLUGGY_CLIENT_SECRET: value })).toThrow();
  });
  it("recusa o mesmo item nos dois bancos", () => {
    expect(() => readBankPilotConfig({ ...env, PLUGGY_MERCADO_PAGO_ITEM_ID: env.PLUGGY_NUBANK_ITEM_ID })).toThrow(
      expect.objectContaining({ code: "pluggy_duplicate_connections" }),
    );
  });
});
