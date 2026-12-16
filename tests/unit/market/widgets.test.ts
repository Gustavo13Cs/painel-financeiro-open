import { describe, expect, it } from "vitest";
import { buildMarketWidgetUrl, MARKET_WIDGETS, normalizeMarketSymbol } from "@/modules/market/domain/widgets";
describe("public market widgets", () => {
 it.each([[undefined,"BMFBOVESPA:IBOV"],[" petr4 ","BMFBOVESPA:PETR4"],["HGLG11","BMFBOVESPA:HGLG11"],["BOVA11","BMFBOVESPA:BOVA11"],["nasdaq:aapl","NASDAQ:AAPL"]] as const)("normalizes %s",(input,expected)=>expect(normalizeMarketSymbol(input)).toBe(expected));
 it.each(["https://example.test","//evil.test","PETR4<script>","BMFBOVESPA:PETR4:EXTRA","BAD:PETR4","A".repeat(49),"PETR4\n\" onload=alert(1)"])("rejects invalid symbols %s",input=>expect(()=>normalizeMarketSymbol(input)).toThrow());
 it.each(MARKET_WIDGETS)("uses public-only configuration on a fixed origin for %s",kind=>{
  const url=new URL(buildMarketWidgetUrl(kind,"PETR4")); expect(url.origin).toBe("https://www.tradingview-widget.com"); expect(url.pathname).toBe(`/embed-widget/${kind}/`);
  const data=JSON.parse(decodeURIComponent(url.hash.slice(1))); expect(data.symbol).toBe("BMFBOVESPA:PETR4");expect(data.locale).toBe("br");
  expect(Object.keys(data).some(key=>/owner|token|secret|amount|quantity|position|referr/iu.test(key))).toBe(false);
  expect(url.searchParams.get("locale")).toBe("br");
  expect(url.searchParams.get("symbol")).toBe(["symbol-info","symbol-profile","timeline"].includes(kind)?"BMFBOVESPA:PETR4":null);
 });
 it("keeps chart selection aligned with app selection",()=>{
  const url=new URL(buildMarketWidgetUrl("advanced-chart","BOVA11"));const data=JSON.parse(decodeURIComponent(url.hash.slice(1)));
  expect(data.allow_symbol_change).toBe(false);expect(data.timezone).toBe("America/Sao_Paulo");
 });
 it("sends only the public site host, never a private path or query",()=>{
  const url=buildMarketWidgetUrl("advanced-chart","PETR4","https://finance.example.test/private-owner-fixture?secret=not-for-provider");
  const data=JSON.parse(decodeURIComponent(new URL(url).hash.slice(1)));
  expect(data["page-uri"]).toBe("finance.example.test");expect(url).not.toContain("private-owner-fixture");expect(url).not.toContain("not-for-provider");
 });
 it.each(["file:///private-fixture","https://user:password@example.test"])("rejects a nonpublic site origin %s",origin=>expect(()=>buildMarketWidgetUrl("advanced-chart","PETR4",origin)).toThrow());
});
