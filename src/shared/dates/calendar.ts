import { DomainError } from "@/shared/domain/domain-error";

const saoPauloDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Sao_Paulo",
  calendar: "gregory",
  numberingSystem: "latn",
  era: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function isYearMonth(value: string): boolean {
  return /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value) && !value.startsWith("0000-");
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leapYear ? 29 : 28;
  }

  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function parseLocalDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || !isYearMonth(value.slice(0, 7))) {
    throw new DomainError("invalid_date", "Informe uma data válida.");
  }

  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8));
  if (day < 1 || day > daysInMonth(year, month)) {
    throw new DomainError("invalid_date", "Informe uma data válida.");
  }

  return value;
}

export function parseYearMonth(value: string): string {
  if (!isYearMonth(value)) {
    throw new DomainError("invalid_month", "Informe um mês e ano válidos.");
  }

  return value;
}

export function monthOf(date: string): string {
  return parseLocalDate(date).slice(0, 7);
}

export function todayInSaoPaulo(now = new Date()): string {
  if (Number.isNaN(now.getTime())) {
    throw new DomainError("invalid_date", "Informe uma data válida.");
  }

  const { era, year, month, day } = Object.fromEntries<string>(
    saoPauloDate.formatToParts(now).map(({ type, value }) => [type, value]),
  );

  if (era !== "AD") {
    throw new DomainError("invalid_date", "Informe uma data válida.");
  }

  return parseLocalDate(`${year?.padStart(4, "0")}-${month}-${day}`);
}

type CardBudgetMonthEstimate = {
  month: string;
  estimated: true;
  closingDayAmbiguous: boolean;
};

export function estimateCardBudgetMonth(
  purchaseDate: string,
  closingDay: number,
  dueDay: number,
): CardBudgetMonthEstimate {
  const date = parseLocalDate(purchaseDate);
  const validCycleDays = [closingDay, dueDay].every(
    (day) => Number.isInteger(day) && day >= 1 && day <= 31,
  );
  if (!validCycleDays) {
    throw new DomainError("invalid_card_cycle", "Informe dias válidos de fechamento e vencimento.");
  }

  let year = Number(date.slice(0, 4));
  const purchaseMonth = Number(date.slice(5, 7));
  const purchaseDay = Number(date.slice(8));
  // Para estimar um fechamento em mês curto, use o último dia do mês.
  const effectiveClosingDay = Math.min(closingDay, daysInMonth(year, purchaseMonth));
  const closingMonth = purchaseMonth + (purchaseDay > effectiveClosingDay ? 1 : 0);
  let dueMonth = closingMonth + (dueDay <= closingDay ? 1 : 0);

  if (dueMonth > 12) {
    year += 1;
    dueMonth -= 12;
  }

  const month = parseYearMonth(
    `${String(year).padStart(4, "0")}-${String(dueMonth).padStart(2, "0")}`,
  );
  return { month, estimated: true, closingDayAmbiguous: purchaseDay === effectiveClosingDay };
}
