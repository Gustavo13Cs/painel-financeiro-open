import Link from "next/link";
import { formatEconomyPercentage, type EconomyIndicator } from "@/modules/market/domain/economy";
import { normalizeMarketSymbol } from "@/modules/market/domain/widgets";
import { MarketWidgets } from "./market-widgets";
import "./market.css";

function dateLabel(date: string) { return date.split("-").reverse().join("/"); }
function EconomyHistory({ indicator }: { indicator: EconomyIndicator }) {
  if (indicator.points.length < 2) return null;
  const values = indicator.points.map(point => BigInt(point.valueScaled));
  const min = values.reduce((a,b) => a < b ? a : b), max = values.reduce((a,b) => a > b ? a : b);
  const span = max - min;
  const line = values.map((value,index) => `${8 + index * 284 / (values.length - 1)},${span === 0n ? 30 : 54 - Number((value - min) * 4800n / span) / 100}`).join(" ");
  return <figure className="market-economy-history"><svg viewBox="0 0 300 62" role="img" aria-label={`Histórico publicado de ${indicator.label}, de ${dateLabel(indicator.points[0]!.date)} a ${dateLabel(indicator.points.at(-1)!.date)}`}><polyline points={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" /></svg>
    <figcaption>{dateLabel(indicator.points[0]!.date)} — {dateLabel(indicator.points.at(-1)!.date)}</figcaption>
    <details><summary>Ver valores publicados</summary><ul>{indicator.points.map(point=><li key={point.date}><time dateTime={point.date}>{dateLabel(point.date)}</time><strong>{formatEconomyPercentage(point.valueScaled)}</strong></li>)}</ul></details>
  </figure>;
}

export function MarketDashboard({ symbol, error, indicators, trackedSymbols, siteOrigin }: { symbol: string; error: string; indicators: EconomyIndicator[]; trackedSymbols: string[]; siteOrigin: string }) {
  const presets = [{ symbol:"IBOV",label:"Ibovespa" },{symbol:"PETR4",label:"Ações · PETR4"},{symbol:"HGLG11",label:"FIIs · HGLG11"},{symbol:"BOVA11",label:"ETFs · BOVA11"}];
  const tracked = [...new Set(trackedSymbols)].flatMap(value=>{try{return [normalizeMarketSymbol(value)];}catch{return [];}}).slice(0,12);
  return <>
    <section className="market-explorer" aria-label="Consultar mercado">
      <form method="get" className="market-symbol-search" aria-label="Consultar ativo"><label><span className="field-label">Código do ativo</span><input name="ativo" required maxLength={48} defaultValue={symbol.replace("BMFBOVESPA:","")} placeholder="Ex.: PETR4, HGLG11 ou BOVA11" autoCapitalize="characters" /></label><button type="submit">Consultar ativo</button></form>
      {error?<p className="form-error" role="alert">{error} Exibindo o Ibovespa.</p>:null}
      <nav className="market-symbol-links" aria-label="Explorar por tipo">{presets.map(item=><Link key={item.symbol} href={`/mercado?ativo=${encodeURIComponent(item.symbol)}`} aria-current={symbol===normalizeMarketSymbol(item.symbol)?"page":undefined}>{item.label}</Link>)}</nav>
      {tracked.length?<div className="market-tracked-symbols"><span>Da sua carteira e lista</span>{tracked.map(value=><Link className="text-link" key={value} href={`/mercado?ativo=${encodeURIComponent(value)}`}>{value.replace("BMFBOVESPA:","")}</Link>)}</div>:null}
      <p className="market-source-note"><strong>Fonte: TradingView.</strong> Dados da B3 com atraso de 15 minutos. O horário e a situação do mercado aparecem no próprio gráfico. Os ativos abaixo são referências para consulta.</p>
    </section>
    <MarketWidgets key={symbol} symbol={symbol} siteOrigin={siteOrigin} />
    <section className="panel market-economy" aria-labelledby="market-economy-title"><div className="section-heading"><div><h2 id="market-economy-title">Juros e inflação</h2><p>Referências do Banco Central para acompanhar o cenário da renda fixa.</p></div></div>
      <div className="market-economy-ledger">{indicators.map(indicator=>{
        const last=indicator.points.at(-1);
        return <article key={indicator.key} aria-label={`Indicador ${indicator.label}`}><h3>{indicator.label}</h3>
          <p className="market-economy-value">{last?<><strong>{formatEconomyPercentage(last.valueScaled)}</strong><span>{indicator.unit.replace("%","").trim()}</span></>:<strong>Indisponível</strong>}</p>
          {last?<p className="field-note">Referência: <time dateTime={last.date}>{dateLabel(last.date)}</time></p>:<p className="field-note">{indicator.status==="disabled"?"Consulta externa desativada neste ambiente.":"Não foi possível consultar agora. Tente recarregar a página mais tarde."}</p>}
          {indicator.status==="stale"?<p className="form-error">Último dado salvo; a atualização está indisponível.</p>:null}
          <EconomyHistory indicator={indicator} />
          <p className="field-note">{indicator.source}</p>
          {indicator.fetchedAt?<p className="field-note">Consulta: {new Intl.DateTimeFormat("pt-BR",{dateStyle:"short",timeStyle:"short",timeZone:"America/Sao_Paulo"}).format(new Date(indicator.fetchedAt))}</p>:null}
        </article>;
      })}</div>
      <p className="panel-footnote">Selic é a meta anual; CDI é a taxa diária anualizada; IPCA é a variação mensal. Cada série tem sua data de referência. As taxas ajudam na organização e não representam uma oferta de investimento ou o rendimento da sua carteira.</p>
    </section>
  </>;
}
