import { describe, expect, it } from "vitest";
import { createSheetsIntent, validSheetsIntent } from "@/server/auth/google-consent-intent";

const secret = "fictitious-test-secret-with-more-than-32-characters";
const owner = "fictitious-owner-123";
const now = 1_800_000_000_000;

describe("intenção explícita de conectar Sheets", () => {
  it("vincula a intenção à identidade, segredo e janela de dez minutos", () => {
    const value = createSheetsIntent(owner, secret, now);
    expect(validSheetsIntent(value, owner, secret, now + 500)).toBe(true);
    expect(validSheetsIntent(value, "outro-proprietario", secret, now)).toBe(false);
    expect(validSheetsIntent(value, owner, `${secret}-rotated`, now)).toBe(false);
    expect(validSheetsIntent(value, owner, secret, now + 600_000)).toBe(false);
    expect(validSheetsIntent(value, owner, secret, now - 1)).toBe(false);
  });
  it.each([undefined, "", "invalid", ".", "a.b.c", "x".repeat(1025)])("recusa intenção ausente ou adulterada: %s", (value) => {
    expect(validSheetsIntent(value, owner, secret, now)).toBe(false);
  });
});
