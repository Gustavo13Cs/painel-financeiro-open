import { createHash } from "node:crypto";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

export const MAX_BILL_OCCURRENCES = 60;
export type BillRepetition = { mode: "count"; count: number } | { mode: "until"; untilMonth: string };

/** Deterministic per-occurrence receipt derived from the root operation key, never from description text. */
export function deriveBillSeriesKey(rootIdempotencyKey: string, index: number): string {
  const rootKey = rootIdempotencyKey.toLowerCase();
  if (index === 0) return rootKey;
  const hash = createHash("sha256").update(`bill-repetition:${rootKey}:${index}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Finds subsequent occurrences belonging to the exact same cryptographic repetition receipt. */
export function findFutureSeriesKeys(allIdempotencyKeys: readonly string[], currentIdempotencyKey: string): string[] {
  const target = currentIdempotencyKey.toLowerCase();
  const keySet = new Set(allIdempotencyKeys.map(key => key.toLowerCase()));
  for (const candidateRoot of keySet) {
    // A derived occurrence is also present in the query. Treating it as an
    // independent root would hide its siblings whenever it precedes the real
    // root (SQL row order is not guaranteed).
    if (candidateRoot === target) continue;
    for (let index = 0; index < MAX_BILL_OCCURRENCES; index++) {
      if (deriveBillSeriesKey(candidateRoot, index) !== target) continue;
      const future: string[] = [];
      for (let next = index + 1; next < MAX_BILL_OCCURRENCES; next++) {
        const derived = deriveBillSeriesKey(candidateRoot, next);
        if (keySet.has(derived)) future.push(derived);
      }
      return future;
    }
  }
  return Array.from({ length: MAX_BILL_OCCURRENCES - 1 }, (_, index) => deriveBillSeriesKey(target, index + 1))
    .filter(key => keySet.has(key));
}

function invalidRepetition(): never {
  throw new DomainError("invalid_bill_repetition", "Informe de 1 a 60 contas mensais, ou um mês final a partir do primeiro vencimento dentro desse limite.");
}

/** Always derives each civil date from the original day, so February does not move March. */
export function billRepetitionDates(firstDueDate: string, repetition: BillRepetition): string[] {
  const first = parseLocalDate(firstDueDate);
  const year = Number(first.slice(0, 4)), month = Number(first.slice(5, 7)), day = Number(first.slice(8));
  const start = (year - 1) * 12 + month - 1;
  let count: number;
  if (repetition.mode === "count") {
    count = repetition.count;
  } else if (repetition.mode === "until") {
    const last = parseYearMonth(repetition.untilMonth);
    count = (Number(last.slice(0, 4)) - 1) * 12 + Number(last.slice(5)) - start;
  } else {
    invalidRepetition();
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_BILL_OCCURRENCES || start + count > 9999 * 12) invalidRepetition();
  return Array.from({ length: count }, (_, index) => {
    const absolute = start + index;
    const nextYear = Math.floor(absolute / 12) + 1, nextMonth = absolute % 12 + 1;
    const leap = nextYear % 4 === 0 && (nextYear % 100 !== 0 || nextYear % 400 === 0);
    const days = nextMonth === 2 ? leap ? 29 : 28 : [4, 6, 9, 11].includes(nextMonth) ? 30 : 31;
    return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-${String(Math.min(day, days)).padStart(2, "0")}`;
  });
}
