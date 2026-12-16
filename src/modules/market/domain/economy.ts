import { parseLocalDate } from "@/shared/dates/calendar";

export type EconomyIndicatorKey = "selic" | "cdi" | "ipca";
export type EconomyPoint = { date: string; valueScaled: string };
export type EconomyIndicator = {
  key: EconomyIndicatorKey;
  label: string;
  unit: "% a.a." | "% no mês";
  source: string;
  points: EconomyPoint[];
  fetchedAt: string | null;
  status: "current" | "stale" | "unavailable" | "disabled";
};

/** One unit represents 0.0001 percentage points; no financial Number conversion. */
export function parseEconomyValue(value: unknown): string {
  if (typeof value !== "string" || !/^-?(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/u.test(value)) {
    throw new Error("economy_invalid_value");
  }
  const negative = value.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const scaled = BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, "0"));
  return (negative ? -scaled : scaled).toString();
}

export function parseEconomyDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{2}\/\d{2}\/\d{4}$/u.test(value)) {
    throw new Error("economy_invalid_date");
  }
  return parseLocalDate(`${value.slice(6)}-${value.slice(3, 5)}-${value.slice(0, 2)}`);
}

export function formatEconomyPercentage(valueScaled: string): string {
  if (!/^-?(?:0|[1-9]\d{0,15})$/u.test(valueScaled)) throw new Error("economy_invalid_value");
  const value = BigInt(valueScaled);
  const magnitude = value < 0n ? -value : value;
  const decimals = (magnitude % 10_000n).toString().padStart(4, "0").replace(/0{1,2}$/u, "");
  return `${value < 0n ? "-" : ""}${magnitude / 10_000n},${decimals}%`;
}