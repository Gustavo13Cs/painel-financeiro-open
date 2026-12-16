import { describe, expect, it } from "vitest";
import { validateSheetExtra } from "@/modules/sheets/domain/sheet-extra";
import { MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";

const input = {
  sourceId: "00000000-0000-4000-8000-0000000000AB",
  idempotencyKey: "00000000-0000-4000-8000-0000000000CD",
  month: "2027-12", description: "  Serviço fictício  ", amountCents: 12_345n,
};

describe("entrada extra do planejamento", () => {
  it("normaliza identidade e descrição, preservando centavos exatos", () => {
    expect(validateSheetExtra(input)).toEqual({ ...input, sourceId: input.sourceId.toLowerCase(),
      idempotencyKey: input.idempotencyKey.toLowerCase(), description: "Serviço fictício" });
    expect(validateSheetExtra({ ...input, amountCents: MAX_SHEET_WRITE_CENTS }).amountCents).toBe(MAX_SHEET_WRITE_CENTS);
  });

  it.each([
    { sourceId: "não-uuid" }, { idempotencyKey: "não-uuid" },
    { description: " " }, { description: "a".repeat(161) }, { description: "nome\noculto" },
    { description: "nome\u0000oculto" }, { description: "nome\u007foculto" },
    { amountCents: 0n }, { amountCents: -1n }, { amountCents: MAX_SHEET_WRITE_CENTS + 1n },
  ])("recusa comando inválido: %o", (change) => {
    expect(() => validateSheetExtra({ ...input, ...change })).toThrow(expect.objectContaining({ code: "sheet_extra_invalid" }));
  });

  it("recusa aritmética numérica e 2026", () => {
    expect(() => validateSheetExtra({ ...input, amountCents: 1 as unknown as bigint }))
      .toThrow(expect.objectContaining({ code: "sheet_extra_invalid" }));
    expect(() => validateSheetExtra({ ...input, month: "2026-12" }))
      .toThrow(expect.objectContaining({ code: "sheet_extra_month_readonly" }));
    expect(() => validateSheetExtra({ ...input, month: "2027-13" }))
      .toThrow(expect.objectContaining({ code: "invalid_month" }));
  });
});
