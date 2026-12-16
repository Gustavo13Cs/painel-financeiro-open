import { describe, expect, it } from "vitest";

import {
  estimateCardBudgetMonth,
  monthOf,
  parseLocalDate,
  parseYearMonth,
  todayInSaoPaulo,
} from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

describe("datas civis e meses", () => {
  it.each(["0001-01-01", "2000-02-29", "2024-02-29", "2027-12-31"])(
    "preserva a data válida %s",
    (date) => {
      expect(parseLocalDate(date)).toBe(date);
    },
  );

  it.each([
    "0000-01-01",
    "1900-02-29",
    "2027-02-29",
    "2027-04-31",
    "2027-12-00",
    "2027-13-01",
    "2027-1-01",
    "2027-01-1",
    "2027-01-01T00:00:00Z",
  ])("recusa a data inválida %s", (date) => {
    expect(() => parseLocalDate(date)).toThrow(DomainError);
  });

  it("extrai o mês da data civil sem mudar o dia pelo fuso", () => {
    expect(monthOf("2027-01-01")).toBe("2027-01");
    expect(() => monthOf("2027-02-31")).toThrow(DomainError);
  });

  it("preserva um mês ISO", () => {
    expect(parseYearMonth("2027-01")).toBe("2027-01");
  });

  it.each(["0000-01", "2027-00", "2027-13", "2027-1", "2027-01-01"])(
    "recusa o mês inválido %s",
    (month) => {
      expect(() => parseYearMonth(month)).toThrow(DomainError);
    },
  );

  it.each([
    ["2027-01-01T02:59:59Z", "2026-12-31"],
    ["2027-01-01T03:00:00Z", "2027-01-01"],
  ])("converte o instante %s na data civil de São Paulo", (instant, date) => {
    expect(todayInSaoPaulo(new Date(instant))).toBe(date);
  });
});

describe("estimateCardBudgetMonth", () => {
  it.each([
    ["2026-12-01", 2, 9, "2026-12", false],
    ["2026-12-02", 2, 9, "2026-12", true],
    ["2026-12-03", 2, 9, "2027-01", false],
    ["2026-12-03", 3, 9, "2026-12", true],
    ["2026-12-19", 20, 9, "2027-01", false],
    ["2026-12-20", 20, 20, "2027-01", true],
    ["2026-12-21", 20, 9, "2027-02", false],
    ["2027-02-28", 31, 9, "2027-03", true],
  ])("estima a competência de %s com fechamento %d e vencimento %d", (
    purchaseDate,
    closingDay,
    dueDay,
    month,
    closingDayAmbiguous,
  ) => {
    expect(estimateCardBudgetMonth(purchaseDate, closingDay, dueDay)).toEqual({
      month,
      estimated: true,
      closingDayAmbiguous,
    });
  });

  it.each([[0, 9], [2, 32], [2.5, 9]])(
    "recusa os dias de ciclo inválidos %d e %d",
    (closingDay, dueDay) => {
      expect(() => estimateCardBudgetMonth("2027-01-01", closingDay, dueDay)).toThrow(
        DomainError,
      );
    },
  );
});
