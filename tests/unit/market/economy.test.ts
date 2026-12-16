import { afterEach, describe, expect, it, vi } from "vitest";
import { formatEconomyPercentage, parseEconomyDate, parseEconomyValue } from "@/modules/market/domain/economy";
import { BcbEconomyClient } from "@/modules/market/infrastructure/bcb-economy-client";

const NOW = Date.parse("2026-12-04T15:00:00.000Z");
const SIX_HOURS = 6 * 60 * 60_000;
const points = [{ data: "03/12/2026", valor: "14.25" }, { data: "04/12/2026", valor: "14.50" }];
function json(payload: unknown, status = 200) { return new Response(JSON.stringify(payload), { status }); }
function fixture(fetchImpl: typeof fetch, now = () => NOW) {
  return new BcbEconomyClient({ fetchImpl, now, disabled: () => false });
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("economy domain", () => {
  it.each([["14.25", "142500"], ["0", "0"], ["-0.56", "-5600"], ["0.0001", "1"], ["999999999999.9999", "9999999999999999"]])(
    "converts %s into exact scaled percentage units", (input, expected) => expect(parseEconomyValue(input)).toBe(expected),
  );
  it.each([1.25, null, "", "1e2", "NaN", "1,25", "1.23456", "01", "1000000000000", "Infinity"])(
    "rejects an invalid source value %s", input => expect(() => parseEconomyValue(input)).toThrow(),
  );
  it.each([["142500", "14,25%"], ["0", "0,00%"], ["-5600", "-0,56%"], ["1", "0,0001%"], ["12340", "1,234%"]])(
    "formats %s without financial floating point", (input, expected) => expect(formatEconomyPercentage(input)).toBe(expected),
  );
  it("validates Gregorian SGS dates", () => {
    expect(parseEconomyDate("29/02/2024")).toBe("2024-02-29");
    for (const date of ["29/02/2025", "31/11/2026", "00/12/2026", "1/12/2026", "2026-12-04"]) {
      expect(() => parseEconomyDate(date)).toThrow();
    }
  });
});

describe("BCB economy adapter", () => {
  it("uses fixed public GET series, exact values, units, dates and no credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const result = await fixture(fetchImpl).getEconomyIndicators();
    expect(result.map(indicator => [indicator.key, indicator.unit, indicator.source])).toEqual([
      ["selic", "% a.a.", "Banco Central do Brasil · SGS 432"],
      ["cdi", "% a.a.", "Banco Central do Brasil · SGS 4389"],
      ["ipca", "% no mês", "Banco Central do Brasil · SGS 433"],
    ]);
    expect(result.every(indicator => indicator.status === "current" && indicator.fetchedAt === new Date(NOW).toISOString())).toBe(true);
    expect(result[0]?.points).toEqual([{ date: "2026-12-03", valueScaled: "142500" }, { date: "2026-12-04", valueScaled: "145000" }]);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.bcb.gov.br/dados/serie/bcdata.sgs.432/dados?formato=json&dataInicial=06/08/2026&dataFinal=04/12/2026",
      "https://api.bcb.gov.br/dados/serie/bcdata.sgs.4389/dados?formato=json&dataInicial=05/10/2026&dataFinal=04/12/2026",
      "https://api.bcb.gov.br/dados/serie/bcdata.sgs.433/dados?formato=json&dataInicial=30/10/2025&dataFinal=04/12/2026",
    ]);
    for (const [, options] of fetchImpl.mock.calls) {
      expect(options).toMatchObject({ method: "GET", cache: "no-store", redirect: "error", headers: { Accept: "application/json" } });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
  });
  it("filters future projections, sorts and deduplicates dates, preserving a reported zero", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json([
      { data: "09/12/2026", valor: "15.00" }, { data: "04/12/2026", valor: "0.00" },
      { data: "03/12/2026", valor: "14.25" }, { data: "03/12/2026", valor: "14.25" },
    ]));
    const result = await fixture(fetchImpl).getEconomyIndicators();
    expect(result[0]?.points).toEqual([{ date: "2026-12-03", valueScaled: "142500" }, { date: "2026-12-04", valueScaled: "0" }]);
  });
  it("uses today's São Paulo date rather than UTC when filtering projections", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const result = await fixture(fetchImpl, () => Date.parse("2026-12-04T01:00:00.000Z")).getEconomyIndicators();
    expect(result[0]?.points).toEqual([{ date: "2026-12-03", valueScaled: "142500" }]);
    expect(fetchImpl.mock.calls.every(([url]) => new URL(String(url)).searchParams.get("dataFinal") === "03/12/2026")).toBe(true);
  });
  it("isolates a failed indicator and accepts negative monthly IPCA", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = String(input);
      return url.includes(".432/") ? json({}, 503) : json([{ data: "04/12/2026", valor: url.includes(".433/") ? "-0.56" : "14.25" }]);
    });
    const result = await fixture(fetchImpl).getEconomyIndicators();
    expect(result.map(indicator => indicator.status)).toEqual(["unavailable", "current", "current"]);
    expect(result[0]).toMatchObject({ points: [], fetchedAt: null });
    expect(result[2]?.points[0]?.valueScaled).toBe("-5600");
  });
  it.each([
    [], {}, [{ data: "09/12/2026", valor: "10" }], [{ data: "31/11/2026", valor: "10" }],
    [{ data: "04/12/2026", valor: 14.5 }], [{ data: "04/12/2026", valor: "1.12345" }],
    [{ data: "04/12/2026", valor: "1" }, { data: "04/12/2026", valor: "2" }],
  ])("does not turn invalid or missing observations into zero: %j", async payload => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(payload));
    expect((await fixture(fetchImpl).getEconomyIndicators()).every(indicator => indicator.status === "unavailable" && indicator.points.length === 0)).toBe(true);
  });
  it("rejects negative interest rates without discarding valid IPCA", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json([{ data: "04/12/2026", valor: "-0.01" }]));
    expect((await fixture(fetchImpl).getEconomyIndicators()).map(indicator => indicator.status)).toEqual(["unavailable", "unavailable", "current"]);
  });
  it("keeps last-good values and dates after six hours, backs off failures, then recovers", async () => {
    let now = NOW;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const client = fixture(fetchImpl, () => now);
    const first = await client.getEconomyIndicators();
    first[0]!.points[0]!.valueScaled = "999";
    now += SIX_HOURS - 1;
    expect((await client.getEconomyIndicators())[0]?.points[0]?.valueScaled).toBe("142500");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    now += 1;
    fetchImpl.mockRejectedValue(new Error("fictional-private-provider-details"));
    const stale = await client.getEconomyIndicators();
    expect(stale.every(indicator => indicator.status === "stale" && indicator.fetchedAt === new Date(NOW).toISOString())).toBe(true);
    expect(JSON.stringify(stale)).not.toContain("fictional-private-provider-details");
    await client.getEconomyIndicators();
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    now += 60_000;
    fetchImpl.mockImplementation(async () => json([{ data: "04/12/2026", valor: "15.00" }]));
    expect((await client.getEconomyIndicators())[0]).toMatchObject({ status: "current", fetchedAt: new Date(now).toISOString(), points: [{ date: "2026-12-04", valueScaled: "150000" }] });
    expect(fetchImpl).toHaveBeenCalledTimes(9);
  });
  it("accepts bounded history beyond the chart length and keeps only the latest observations", async () => {
    const history = Array.from({ length: 100 }, (_, index) => {
      const date = new Date(NOW);
      date.setUTCDate(date.getUTCDate() - index);
      const iso = date.toISOString().slice(0, 10);
      return { data: `${iso.slice(8)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`, valor: "14.25" };
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(history));
    const result = await fixture(fetchImpl).getEconomyIndicators();
    expect(result.map(indicator => indicator.points.length)).toEqual([90, 12, 12]);
    expect(result[0]?.points[0]?.date).toBe("2026-09-06");
    expect(result.every(indicator => indicator.status === "current" && indicator.points.at(-1)?.date === "2026-12-04")).toBe(true);
  });
  it("preserves last-good observations when the source replies 304 with no body", async () => {
    let now = NOW;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const client = fixture(fetchImpl, () => now);
    await client.getEconomyIndicators();
    now += SIX_HOURS;
    fetchImpl.mockImplementation(async () => new Response(null, { status: 304 }));
    const result = await client.getEconomyIndicators();
    expect(result.every(indicator => indicator.status === "stale" && indicator.points.at(-1)?.valueScaled === "145000" && indicator.fetchedAt === new Date(NOW).toISOString())).toBe(true);
  });
  it("shares in-flight requests for concurrent calls", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const client = fixture(fetchImpl);
    const [left, right] = await Promise.all([client.getEconomyIndicators(), client.getEconomyIndicators()]);
    expect(left).toEqual(right);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it("backs off an initially unavailable source", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const client = fixture(fetchImpl);
    await client.getEconomyIndicators(); await client.getEconomyIndicators();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it("times out a fetch that ignores abort without leaving the caller pending", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise<Response>(() => undefined));
    const pending = fixture(fetchImpl).getEconomyIndicators();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).every(indicator => indicator.status === "unavailable")).toBe(true);
    expect(fetchImpl.mock.calls.every(([, options]) => options?.signal?.aborted)).toBe(true);
  });
  it("times out a body that never completes", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream()));
    const pending = fixture(fetchImpl).getEconomyIndicators();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).every(indicator => indicator.status === "unavailable")).toBe(true);
  });
  it.each(["header", "stream", "invalid-json", "invalid-utf8", "too-many-rows"])("bounds and validates the %s response", async kind => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (kind === "header") return new Response("[]", { headers: { "Content-Length": "65537" } });
      if (kind === "stream") return new Response(" ".repeat(65537));
      if (kind === "invalid-json") return new Response("{");
      if (kind === "invalid-utf8") return new Response(new Uint8Array([0xff]));
      return json(Array.from({ length: 513 }, () => points[0]));
    });
    expect((await fixture(fetchImpl).getEconomyIndicators()).every(indicator => indicator.status === "unavailable")).toBe(true);
  });
  it("does not consult an external source or return old cache when explicitly disabled", async () => {
    vi.stubEnv("MARKET_DATA_DISABLED", "true");
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(points));
    const client = new BcbEconomyClient({ fetchImpl, now: () => NOW });
    expect((await client.getEconomyIndicators()).every(indicator => indicator.status === "disabled" && indicator.points.length === 0 && indicator.fetchedAt === null)).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});