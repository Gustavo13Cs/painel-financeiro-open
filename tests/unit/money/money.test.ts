import { describe, expect, it } from "vitest";

import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney, MAX_CENTS, parseMoney } from "@/shared/money/money";

describe("parseMoney", () => {
  it.each([
    ["15", 1500n],
    ["15,2", 1520n],
    ["15.02", 1502n],
    ["0", 0n],
    ["0,00", 0n],
    ["90071992547409.93", 9007199254740993n],
  ])("converte %s exatamente para centavos", (value, cents) => {
    expect(parseMoney(value)).toBe(cents);
  });

  it("aceita o maior valor representável em bigint no PostgreSQL", () => {
    expect(parseMoney("92233720368547758,07")).toBe(9223372036854775807n);
    expect(parseMoney("92233720368547758,07")).toBe(MAX_CENTS);
    expect(() => parseMoney("92233720368547758,08")).toThrow(
      expect.objectContaining({ code: "money_out_of_range" }),
    );
  });

  it.each([
    "",
    " 10",
    "10\n",
    "R$ 10,00",
    "1.000,00",
    "1,000.00",
    "1.001",
    "10e1",
    "-10",
    "+10",
    "10.",
    ",50",
  ])("recusa a entrada %j fora do formato decimal simples", (value) => {
    expect(() => parseMoney(value)).toThrow(DomainError);
    expect(() => parseMoney(value)).toThrow(
      expect.objectContaining({ code: "invalid_money" }),
    );
  });
});

describe("formatMoney", () => {
  it.each([
    [0n, "R$\u00a00,00"],
    [100000n, "R$\u00a01.000,00"],
    [9223372036854775807n, "R$\u00a092.233.720.368.547.758,07"],
    [-1n, "-R$\u00a00,01"],
  ])("formata %s centavos em BRL com precisão", (cents, formatted) => {
    expect(formatMoney(cents)).toBe(formatted);
  });
});
