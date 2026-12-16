import { DomainError } from "@/shared/domain/domain-error";
export const MARKET_WIDGETS = ["advanced-chart", "symbol-info", "market-overview", "symbol-profile", "financials", "timeline"] as const;
export type MarketWidgetKind = typeof MARKET_WIDGETS[number];
const exchanges = new Set(["BMFBOVESPA", "NASDAQ", "NYSE", "AMEX", "TVC", "FX_IDC"]);
export const MARKET_PROVIDER_ORIGIN = "https://www.tradingview-widget.com";
export function normalizeMarketSymbol(input?: string): string {
  const value = (input ?? "").trim().toUpperCase();
  if (!value) return "BMFBOVESPA:IBOV";
  const symbol = value.includes(":") ? value : `BMFBOVESPA:${value}`;
  const [exchange, ticker, extra] = symbol.split(":");
  if (value.length > 48 || extra !== undefined || !exchange || !exchanges.has(exchange) || !ticker || !/^[A-Z0-9][A-Z0-9._-]{0,23}$/u.test(ticker)) {
    throw new DomainError("market_invalid_symbol", "Informe um código de ativo válido, como PETR4, HGLG11, BOVA11 ou NASDAQ:AAPL.");
  }
  return symbol;
}
/** Public display configuration only: never include private identity or positions. */
export function buildMarketWidgetUrl(kind: MarketWidgetKind, input?: string, siteOrigin = "http://localhost:3000"): string {
  if (!MARKET_WIDGETS.includes(kind)) throw new Error("Invalid market widget.");
  const symbol = normalizeMarketSymbol(input);
  const origin = new URL(siteOrigin);
  if (!["http:","https:"].includes(origin.protocol) || origin.username || origin.password) throw new Error("Invalid public site origin.");
  const configuration: Record<string, unknown> = { locale: "br", width: "100%", height: "100%", autosize: true, colorTheme: "light", isTransparent: false, symbol, "page-uri": origin.host };
  if (kind === "advanced-chart") Object.assign(configuration, {
    theme: "light", timezone: "America/Sao_Paulo", interval: "D", style: "1", allow_symbol_change: false,
    hide_top_toolbar: false, hide_side_toolbar: true, withdateranges: true, calendar: false, details: false, hotlist: false,
    save_image: false, backgroundColor: "#ffffff", support_host: "https://www.tradingview.com",
  });
  if (kind === "market-overview") Object.assign(configuration, {
    showChart: false, showSymbolLogo: false, showFloatingTooltip: true, dateRange: "3M",
    tabs: [
      { title: "Brasil", symbols: [{ s: "BMFBOVESPA:IBOV", d: "Ibovespa" }, { s: "BMFBOVESPA:PETR4", d: "Petrobras PN" }, { s: "BMFBOVESPA:VALE3", d: "Vale ON" }, { s: "BMFBOVESPA:ITUB4", d: "Itaú PN" }] },
      { title: "FIIs", symbols: [{ s: "BMFBOVESPA:HGLG11" }, { s: "BMFBOVESPA:KNRI11" }, { s: "BMFBOVESPA:MXRF11" }] },
      { title: "ETFs", symbols: [{ s: "BMFBOVESPA:BOVA11" }, { s: "BMFBOVESPA:IVVB11" }, { s: "BMFBOVESPA:SMAL11" }] },
    ],
  });
  if (kind === "timeline") Object.assign(configuration, { feedMode: "symbol", displayMode: "regular" });
  if (kind === "financials") Object.assign(configuration, { displayMode: "regular" });
  const url = new URL(`/embed-widget/${kind}/`, MARKET_PROVIDER_ORIGIN);
  url.searchParams.set("locale", "br");
  // These provider widgets resolve their symbol from the query as well as JSON.
  if (kind === "symbol-info" || kind === "symbol-profile" || kind === "timeline") url.searchParams.set("symbol", symbol);
  url.hash = encodeURIComponent(JSON.stringify(configuration));
  return url.toString();
}
