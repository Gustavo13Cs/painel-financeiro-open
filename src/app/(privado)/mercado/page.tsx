import { randomUUID } from "node:crypto";
import Link from "next/link";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getInvestmentsRepository } from "@/server/investments-composition";
import { INVESTMENT_KINDS } from "@/modules/investments/domain/portfolio";
import { formatMoney } from "@/shared/money/money";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { WatchForm } from "../investimentos/investment-forms";
import { getEconomyIndicators } from "@/server/market-composition";
import { normalizeMarketSymbol } from "@/modules/market/domain/widgets";
import { MarketDashboard } from "./market-dashboard";
export const dynamic="force-dynamic";
function inputMoney(value:bigint|null){return value===null?"":`${value/100n},${(value%100n).toString().padStart(2,"0")}`;}
export default async function MarketPage({searchParams}:{searchParams:Promise<{tipo?:string;ativo?:string}>}){
 const owner=await requireOwnerContext(),today=todayInSaoPaulo(),params=await searchParams,type=params.tipo??"";
 let symbol="BMFBOVESPA:IBOV",error="";
 try{symbol=normalizeMarketSymbol(params.ativo);}catch{error="Código inválido. Informe um ticker como PETR4, HGLG11 ou BOVA11.";}
 const [workspace,indicators]=await Promise.all([getInvestmentsRepository().workspace(owner,today.slice(0,7)),getEconomyIndicators()]);
 const visible=workspace.watchlist.filter(item=>!type||item.kind===type);
 return <div className="investments-surface market-surface">
  <PageHeading title="Mercado" description="Cotações, gráficos e informações dos ativos para organizar suas decisões por aqui."><a className="button button-secondary" href="#new-watch">Acompanhar ativo</a></PageHeading>
  <div className="spending-toolbar"><Link className="text-link" href="/investimentos">Ver minha carteira</Link><a className="text-link" href="#market-watchlist-title">Ver meus ativos acompanhados</a></div>
  <MarketDashboard symbol={symbol} error={error} indicators={indicators} siteOrigin={new URL(process.env.NEXTAUTH_URL??"http://localhost:3000").origin} trackedSymbols={[...workspace.positions,...workspace.watchlist].flatMap(item=>item.kind!=="fixed-income"&&item.symbol?[item.symbol]:[])} />
  <p className="section-note">Suas referências pessoais abaixo são manuais. As cotações de mercado não substituem os valores que você conferiu na carteira.</p>
  <section className="panel market-watchlist" aria-labelledby="market-watchlist-title"><div className="section-heading"><div><h2 id="market-watchlist-title">Ativos acompanhados <span className="count-badge">{visible.length}</span></h2><p>Organize seus interesses antes de conferir os dados nas instituições.</p></div>
   <form method="get" className="market-filter"><input type="hidden" name="ativo" value={symbol}/><label><span className="field-label">Filtrar por tipo</span><select name="tipo" aria-label="Filtrar por tipo" defaultValue={type}><option value="">Todos os tipos</option>{Object.entries(INVESTMENT_KINDS).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label><button type="submit" className="button-secondary">Filtrar</button></form></div>
   {visible.length?visible.map(item=>{
    const inPortfolio=item.symbol!==null&&workspace.positions.some(position=>position.kind===item.kind&&position.symbol===item.symbol);
    const delta=item.quoteCents!==null&&item.targetCents!==null?item.quoteCents-item.targetCents:null;
    return <article className="market-watch-row" key={item.id} aria-label={`Acompanhamento ${item.name}`}><div><h3>{item.name}</h3><p className="portfolio-meta">{item.symbol??"Renda fixa"} · {INVESTMENT_KINDS[item.kind]}</p>{inPortfolio?<span className="status-badge">Também na sua carteira</span>:null}</div>
     <div><span className="field-label">Última referência</span><strong>{item.quoteCents===null?"Sem preço informado":formatMoney(item.quoteCents)}</strong><span className="portfolio-meta">{item.quotedOn?item.quotedOn.split("-").reverse().join("/"):"Data não informada"}</span>{item.quoteSource?<span className="portfolio-meta">Fonte: {item.quoteSource}</span>:null}</div>
     <div><span className="field-label">Preço para acompanhar</span><strong>{item.targetCents===null?"Não definido":formatMoney(item.targetCents)}</strong>{delta!==null?<span className="portfolio-meta">{delta===0n?"Referência igual ao preço acompanhado":`${formatMoney(delta<0n?-delta:delta)} ${delta<0n?"abaixo":"acima"} do preço acompanhado`}</span>:null}</div>
     <details className="plan-cell-editor"><summary>Atualizar referência</summary><WatchForm key={`${item.id}-${item.revision}`} today={today} operationKey={randomUUID()} item={{id:item.id,name:item.name,symbol:item.symbol??"",kind:item.kind,target:inputMoney(item.targetCents),quote:inputMoney(item.quoteCents),quotedOn:item.quotedOn??"",quoteSource:item.quoteSource??"",revision:item.revision}} /></details>
    </article>;
   }):<div className="empty-state"><h3>{type?"Nenhum ativo deste tipo na lista":"Monte sua lista de acompanhamento"}</h3><p>Adicione um ativo de interesse. Você pode registrar uma referência de preço quando tiver sua fonte e data.</p><a className="button button-secondary" href="#new-watch">Acompanhar primeiro ativo</a></div>}
   <p className="panel-footnote">Os preços de acompanhamento são definidos por você. A lista organiza referências; operações continuam nos bancos e corretoras.</p>
  </section>
  <section id="new-watch" tabIndex={-1} className="panel portfolio-create" aria-labelledby="new-watch-title"><h2 id="new-watch-title">Acompanhar um ativo</h2><p className="panel-description">Inclua ações, FIIs, ETFs ou títulos de renda fixa na sua lista.</p><WatchForm today={today} operationKey={randomUUID()} /></section>
 </div>;
}
