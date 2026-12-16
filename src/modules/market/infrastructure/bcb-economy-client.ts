import "server-only";

import { todayInSaoPaulo } from "@/shared/dates/calendar";
import {
  parseEconomyDate,
  parseEconomyValue,
  type EconomyIndicator,
  type EconomyIndicatorKey,
  type EconomyPoint,
} from "../domain/economy";

const FRESH_FOR_MS = 6 * 60 * 60_000;
const RETRY_AFTER_MS = 60_000;
const TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_OBSERVATIONS = 512;

const INDICATORS = [
  { key: "selic", label: "Selic", unit: "% a.a.", series: 432, count: 90, lookbackDays: 120 },
  { key: "cdi", label: "CDI", unit: "% a.a.", series: 4389, count: 12, lookbackDays: 60 },
  { key: "ipca", label: "IPCA", unit: "% no mês", series: 433, count: 12, lookbackDays: 400 },
] as const;
type Definition = typeof INDICATORS[number];
type LastGood = { points: EconomyPoint[]; fetchedAt: string; at: number };
type CacheEntry = { good?: LastGood; retryAfter: number; pending?: Promise<EconomyIndicator> };

function result(definition: Definition, status: EconomyIndicator["status"], good?: LastGood): EconomyIndicator {
  return {
    key: definition.key, label: definition.label, unit: definition.unit,
    source: `Banco Central do Brasil · SGS ${definition.series}`,
    status, fetchedAt: good?.fetchedAt ?? null,
    points: good?.points.map(point => ({ ...point })) ?? [],
  };
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d{1,10}$/u.test(length) || BigInt(length) > BigInt(MAX_RESPONSE_BYTES))) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("economy_response_too_large");
  }
  if (!response.body) throw new Error("economy_invalid_response");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new Error("economy_timeout");
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        cancel();
        throw new Error("economy_response_too_large");
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function parsePoints(payload: unknown, definition: Definition, today: string): EconomyPoint[] {
  if (!Array.isArray(payload) || !payload.length || payload.length > MAX_OBSERVATIONS) {
    throw new Error("economy_invalid_response");
  }
  const points = new Map<string, string>();
  for (const row of payload) {
    if (typeof row !== "object" || row === null || Array.isArray(row) || !("data" in row) || !("valor" in row)) {
      throw new Error("economy_invalid_response");
    }
    const date = parseEconomyDate(row.data);
    // SGS may publish projected future dates. They are not observed values today.
    if (date > today) continue;
    const valueScaled = parseEconomyValue(row.valor);
    if (definition.key !== "ipca" && BigInt(valueScaled) < 0n) throw new Error("economy_invalid_value");
    const previous = points.get(date);
    if (previous !== undefined && previous !== valueScaled) throw new Error("economy_conflicting_date");
    points.set(date, valueScaled);
  }
  if (!points.size) throw new Error("economy_empty_observations");
  return [...points].sort(([left], [right]) => left.localeCompare(right)).slice(-definition.count)
    .map(([date, valueScaled]) => ({ date, valueScaled }));
}

function queryUrl(definition: Definition, today: string): string {
  const start = new Date(`${today}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - definition.lookbackDays);
  const date = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  return `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${definition.series}/dados?formato=json&dataInicial=${date(start.toISOString().slice(0, 10))}&dataFinal=${date(today)}`;
}

/** Public SGS series only. Cache is bounded to three series and 114 observations per process. */
export class BcbEconomyClient {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #disabled: () => boolean;
  readonly #cache = new Map<EconomyIndicatorKey, CacheEntry>();

  constructor(options: { fetchImpl?: typeof fetch; now?: () => number; disabled?: () => boolean } = {}) {
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#disabled = options.disabled ?? (() => process.env.MARKET_DATA_DISABLED === "true");
  }

  async getEconomyIndicators(): Promise<EconomyIndicator[]> {
    if (this.#disabled()) return INDICATORS.map(definition => result(definition, "disabled"));
    return Promise.all(INDICATORS.map(definition => this.#get(definition)));
  }

  async #get(definition: Definition): Promise<EconomyIndicator> {
    const now = this.#now();
    const entry = this.#cache.get(definition.key) ?? { retryAfter: 0 };
    this.#cache.set(definition.key, entry);
    if (entry.good && now < entry.good.at + FRESH_FOR_MS) return result(definition, "current", entry.good);
    if (entry.pending) return entry.pending;
    if (now < entry.retryAfter) return result(definition, entry.good ? "stale" : "unavailable", entry.good);
    const pending = this.#refresh(definition, entry);
    entry.pending = pending;
    try { return await pending; }
    finally { entry.pending = undefined; }
  }

  async #refresh(definition: Definition, entry: CacheEntry): Promise<EconomyIndicator> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("economy_timeout"));
      }, TIMEOUT_MS);
    });
    try {
      const query = async () => {
        const today = todayInSaoPaulo(new Date(this.#now()));
        const url = queryUrl(definition, today);
        const response = await this.#fetch(url, {
          method: "GET", cache: "no-store", redirect: "error", signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error("economy_unavailable");
        }
        const payload = await boundedJson(response, controller.signal);
        return parsePoints(payload, definition, today);
      };
      const points = await Promise.race([query(), timeout]);
      const at = this.#now();
      entry.good = { points, at, fetchedAt: new Date(at).toISOString() };
      entry.retryAfter = 0;
      return result(definition, "current", entry.good);
    } catch {
      entry.retryAfter = this.#now() + RETRY_AFTER_MS;
      return result(definition, entry.good ? "stale" : "unavailable", entry.good);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}