import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getInvestmentsRepository } from "@/server/investments-composition";
import { INVESTMENT_KINDS, MOVEMENT_KINDS, formatQuantity, summarizePortfolio } from "@/modules/investments/domain/portfolio";
import { formatMoney } from "@/shared/money/money";
import { parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { MonthSelector } from "../month-selector";
import { CancelInvestmentMovementForm, InvestmentMovementForm, PositionForm } from "./investment-forms";

export const dynamic="force-dynamic";
function inputMoney(value:bigint|null){return value===null?"":`${value/100n},${(value%100n).toString().padStart(2,"0")}`;}
function dateLabel(date:string){return date.split("-").reverse().join("/");}

export default async function InvestmentsPage({searchParams}:{searchParams:Promise<{mes?:string}>}){
 const owner=await requireOwnerContext(),today=todayInSaoPaulo();let month:string;
 try{month=parseYearMonth((await searchParams).mes??today.slice(0,7));}catch{notFound();}
 const workspace=await getInvestmentsRepository().workspace(owner,month),summary=summarizePortfolio(workspace);
 const knownCount=workspace.positions.length-summary.missingValues;
 return <div className="investments-surface">
  <PageHeading title="Investimentos" description="Sua carteira com os saldos que você conferiu e o histórico de movimentações."><a className="button button-secondary" href="#new-position">Cadastrar posição</a></PageHeading>
  <div className="spending-toolbar"><Link className="text-link" href="/mercado">Ver mercado e ativos de interesse</Link><a className="text-link" href="https://www.investidor.b3.com.br/login" target="_blank" rel="noreferrer noopener">Conferir extrato na B3 ↗</a></div>
  <section className="summary-section" aria-labelledby="portfolio-summary-title"><h2 id="portfolio-summary-title" className="sr-only">Resumo da carteira</h2>
   <dl className="summary-ledger"><div><dt>Custo das posições informadas</dt><dd>{formatMoney(summary.costCents)}</dd></div>
    <div><dt>{summary.missingValues?"Saldo parcial informado":"Saldo informado nos extratos"}</dt><dd>{summary.missingValues&&knownCount===0?"Não informado":formatMoney(summary.knownValueCents)}</dd></div>
    <div><dt>Diferença entre saldo e custo</dt><dd className={summary.differenceCents!==null&&summary.differenceCents<0n?"negative":""}>{summary.differenceCents===null?"A conferir":formatMoney(summary.differenceCents)}</dd></div></dl>
   <p className="summary-disclaimer">Saldos manuais, com a data de cada posição. {summary.missingValues?`${summary.missingValues} posição(ões) ainda sem saldo informado. `:""}A diferença não representa rentabilidade de um período nem dinheiro disponível para gastar.</p>
  </section>
  <section className="panel portfolio-positions" aria-labelledby="portfolio-positions-title">
   <div className="section-heading"><div><h2 id="portfolio-positions-title">Posições da carteira <span className="count-badge">{workspace.positions.length}</span></h2><p>Ações, FIIs, ETFs e renda fixa, organizados por instituição.</p></div></div>
   {workspace.positions.length?<table className="portfolio-table"><caption className="sr-only">Posições manuais e suas datas de referência</caption><thead><tr><th scope="col">Ativo e instituição</th><th scope="col">Posição</th><th scope="col">Saldo informado</th><th scope="col">Conferência</th></tr></thead>
    {workspace.positions.map(position=><tbody key={position.id}><tr><td><span className="invest-field-label">Ativo e instituição</span><strong>{position.name}</strong><span className="portfolio-meta">{position.symbol??"Título de renda fixa"} · {INVESTMENT_KINDS[position.kind]}</span><span className="portfolio-meta">{position.institution}</span></td>
     <td><span className="invest-field-label">Posição</span><span>{formatQuantity(position.quantityAtoms)}{position.quantityAtoms!==null?" unidade(s)":""}</span><span className="portfolio-meta">Custo: {formatMoney(position.costCents)}</span></td>
     <td><span className="invest-field-label">Saldo informado</span><strong>{position.marketValueCents===null?"Não informado":formatMoney(position.marketValueCents)}</strong><span className="portfolio-meta">Referência: {dateLabel(position.asOf)}</span></td>
     <td><span className="invest-field-label">Conferência</span><span className="status-badge">Informado por você</span></td></tr>
     <tr className="portfolio-editor-row"><td colSpan={4}><details className="plan-cell-editor"><summary>Atualizar posição de {position.name}</summary><PositionForm key={`${position.id}-${position.revision}`} today={today} operationKey={randomUUID()} position={{id:position.id,name:position.name,symbol:position.symbol??"",kind:position.kind,institution:position.institution,quantity:position.quantityAtoms===null?"":formatQuantity(position.quantityAtoms),cost:inputMoney(position.costCents),marketValue:inputMoney(position.marketValueCents),asOf:position.asOf,revision:position.revision}} /></details></td>
    </tr></tbody>)}</table>:<div className="empty-state"><h3>Comece pelo seu último extrato</h3><p>Cadastre uma posição com o nome do ativo, a instituição e o valor aplicado. Informe o saldo quando tiver conferido sua data.</p><a className="button button-secondary" href="#new-position">Cadastrar primeira posição</a></div>}
   {summary.knownValueCents>0n?<div className="portfolio-allocation" aria-label="Composição dos saldos informados"><h3>Composição por tipo</h3>{summary.distribution.map(item=>{
    const points=item.amountCents*10000n/summary.knownValueCents;
    return <div className="portfolio-allocation-row" key={item.kind}><span>{item.label}</span><div className="portfolio-allocation-track" aria-hidden="true"><span style={{width:`${Number(points)/100}%`}} /></div><strong>{formatMoney(item.amountCents)}</strong><span>{points/100n},{(points%100n).toString().padStart(2,"0")}%</span></div>;
   })}<p className="field-note">Proporção dos saldos informados{summary.missingValues?"; composição parcial":""}. Cada saldo mantém sua própria data de referência.</p></div>:null}
  </section>
  <section className="panel portfolio-movements" aria-labelledby="portfolio-movements-title"><div className="section-heading"><div><h2 id="portfolio-movements-title">Movimentações do mês</h2><p>Histórico de aportes, resgates, rendimentos recebidos e taxas.</p></div><MonthSelector month={month} label="Mês das movimentações" /></div>
   <dl className="portfolio-flow-totals"><div><dt>Aportes</dt><dd>{formatMoney(summary.contributionsCents)}</dd></div><div><dt>Resgates</dt><dd>{formatMoney(summary.withdrawalsCents)}</dd></div><div><dt>Rendimentos recebidos</dt><dd>{formatMoney(summary.incomeCents)}</dd></div><div><dt>Taxas</dt><dd>{formatMoney(summary.feesCents)}</dd></div></dl>
   {workspace.movements.length?workspace.movements.map(movement=><div className={`portfolio-movement-row${movement.cancelled?" is-cancelled":""}`} key={movement.operationKey}><div><strong>{MOVEMENT_KINDS[movement.kind]} · {movement.positionName}</strong><span className="portfolio-meta">{dateLabel(movement.occurredOn)}{movement.note?` · ${movement.note}`:""}</span>{movement.cancelled?<span className="status-badge">Registro cancelado</span>:null}</div><strong>{formatMoney(movement.amountCents)}</strong>
    {!movement.cancelled?<details className="plan-cell-editor"><summary>Corrigir registro</summary><CancelInvestmentMovementForm operationKey={movement.operationKey} revision={movement.revision} name={`${movement.positionName} em ${dateLabel(movement.occurredOn)}`} /></details>:null}</div>):<p className="panel-footnote">Nenhuma movimentação registrada neste mês.</p>}
   <p className="panel-footnote">A carteira usa o último saldo conferido. Movimentações são um histórico separado; aportes e resgates permanecem fora das receitas e despesas do orçamento.</p>
   {workspace.positions.length&&month<=today.slice(0,7)?<details className="portfolio-movement-create"><summary>Registrar movimentação já realizada</summary><InvestmentMovementForm positions={workspace.positions.map(p=>({id:p.id,name:`${p.name} · ${p.institution}`}))} today={today} operationKey={randomUUID()} /></details>:null}
  </section>
  <section id="new-position" tabIndex={-1} className="panel portfolio-create" aria-labelledby="new-position-title"><h2 id="new-position-title">Cadastrar posição</h2><p className="panel-description">Transcreva uma posição do extrato para começar a acompanhar sua carteira.</p><PositionForm today={today} operationKey={randomUUID()} /></section>
 </div>;
}
