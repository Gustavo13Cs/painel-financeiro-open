import Link from "next/link";
import { notFound } from "next/navigation";
import { FileSpreadsheet, Info } from "lucide-react";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { ensureSheetSources, getSheetsRepository, getSheetSyncService } from "@/server/sheets-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import type { SheetMonth } from "@/modules/sheets/domain/sheet-plan";
import { MonthSelector } from "../month-selector";
import { ActivateMonthForm, EditPlanCell, RegisterPlanningBillsForm, SyncSheetsForm } from "../integracoes/sheets-controls";

export const dynamic = "force-dynamic";
function inputMoney(cents: bigint) { return `${cents / 100n},${(cents % 100n).toString().padStart(2, "0")}`; }

export default async function Planning({ searchParams }: { searchParams: Promise<{ mes?: string; previa?: string }> }) {
  const owner = await requireOwnerContext();
  const params = await searchParams;
  let month: string;
  try { month = await resolveFinanceMonth(owner, params.mes, todayInSaoPaulo()); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const repo = getSheetsRepository();
  const [sources, grant] = await Promise.all([ensureSheetSources(owner), repo.getGrant(owner)]);
  const source = sources.find((entry) => String(entry.year) === month.slice(0, 4));
  const cells = source ? await repo.listCells(owner, source.id, month) : [];
  let preview: SheetMonth | undefined;
  let previewError = "";
  if (source && cells.length === 0 && params.previa === "1" && grant) {
    try { preview = await getSheetSyncService().preview(owner, source.id, month); }
    catch (error) { previewError = error instanceof DomainError ? error.message : "Não foi possível consultar a planilha. Tente novamente."; }
  }
  const visibleCells = cells.length ? cells : preview?.cells ?? [];
  const income = visibleCells.filter((cell) => cell.kind === "income").reduce((sum, cell) => sum + cell.amountCents, 0n);
  const expense = visibleCells.filter((cell) => cell.kind === "expense").reduce((sum, cell) => sum + cell.amountCents, 0n);
  const conflicts = cells.filter((cell) => cell.state === "conflict").length;
  const pending = cells.filter((cell) => cell.state === "pending").length;
  return <>
    <PageHeading title="Planejamento" description="Os valores mensais das suas planilhas, com origem e revisão de alterações.">
      <MonthSelector month={month} />
    </PageHeading>
    <div className="planning-source-links" aria-label="Anos disponíveis">{sources.map((entry) => <Link key={entry.id} href={`/planejamento?mes=${entry.year}-${month.slice(5)}`}
      aria-current={source?.id === entry.id ? "page" : undefined}>{entry.label}</Link>)}</div>
    <p className="summary-disclaimer"><Info size={15} aria-hidden="true" /><span>{month >= "2027-01" ? "Este planejamento compõe Contas e Visão do mês, com os cartões contabilizados uma única vez. Ajustes manuais explícitos têm prioridade. Os valores não comprovam recebimento ou pagamento." : "Referência histórica de 2026. A sincronização e a edição continuam disponíveis; a unificação do resumo começa em janeiro de 2027."}</span></p>
    {!source ? <section className="panel integration-intro"><FileSpreadsheet size={26} aria-hidden="true" /><h2>Sem planilha para este ano</h2><p>Escolha um dos anos disponíveis ou confira suas integrações.</p><Link className="button button-secondary" href="/integracoes">Ver integrações</Link></section> : <>
      <section className="panel planning-source-heading"><div><span className="eyebrow">{cells.length ? "Mês ativado" : "Prévia antes de ativar"}</span><h2>{source.label}</h2>
        <p>{source.year === 2026 ? "Referência histórica; os valores não indicam quitação." : "Projeção mensal; os valores não indicam recebimento ou quitação."}</p></div>
        {cells.length ? <SyncSheetsForm sourceId={source.id} disabledReason={!grant ? "disconnected" : undefined} /> : null}</section>
      {!grant ? <p className="planning-notice form-error" role="alert">A sincronização está desconectada. <Link href="/integracoes">Autorize o Google Sheets</Link> para consultar ou editar.</p> : null}
      {previewError ? <p className="planning-notice form-error" role="alert">{previewError}</p> : null}
      {conflicts || pending ? <p className="planning-notice form-error" role="status">{conflicts} conflito(s) para revisar e {pending} alteração(ões) aguardando envio. Os totais abaixo incluem o seu valor local.</p> : null}
      {visibleCells.length ? <>
        <section className="summary-section" aria-label="Projeção da planilha"><dl className="summary-ledger"><div><dt>Receitas planejadas</dt><dd>{formatMoney(income)}</dd></div>
          <div><dt>Despesas planejadas</dt><dd>{formatMoney(expense)}</dd></div><div><dt>Sobra planejada</dt><dd className={income < expense ? "negative" : ""}>{formatMoney(income - expense)}</dd></div></dl></section>
        <section className="panel plan-values" aria-labelledby="plan-values-title"><div className="section-heading"><div><h2 id="plan-values-title">Valores do mês</h2><p>Aba {source.tabTitle} · {month}</p></div><span className="eyebrow">{preview ? "Somente prévia" : "Sincronização nos dois sentidos"}</span></div>
          {visibleCells.map((cell) => {
            const stored = cells.find((entry) => entry.key === cell.key);
            return <div className="plan-value-row" key={cell.key}><div><span className="eyebrow">{cell.kind === "income" ? "Receita" : "Despesa"} · {cell.cell}</span><h3>{cell.label}</h3>
              {stored ? <p className="field-note">{stored.state === "conflict" ? "Conflito: escolha o valor que deve permanecer" : stored.state === "pending" ? "Alteração local aguardando envio" : "Conferido com a planilha"}</p> : null}
            </div><strong className="plan-amount">{formatMoney(cell.amountCents)}</strong>
              {stored && grant && (stored.writable || stored.state === "conflict") ? <EditPlanCell key={`${cell.key}-${stored.revision}`} cell={{
                sourceId: source.id, month, key: cell.key, label: cell.label, amount: inputMoney(stored.amountCents),
                revision: stored.revision, state: stored.state, remoteAmount: inputMoney(stored.remoteCents), remoteCents: stored.remoteCents.toString(),
                localFormatted: formatMoney(stored.amountCents), remoteFormatted: formatMoney(stored.remoteCents),
              }} /> : <span className="field-note">{!cell.writable ? "Fórmula ou validação: editar no Google" : preview ? "Confira antes de ativar" : "Conexão necessária para editar"}</span>}
            </div>;
          })}<p className="panel-footnote">Os totais são calculados em centavos. As fórmulas L/M e os totais anuais não são importados como novas despesas.</p>
        </section>
        {source.year >= 2027 && cells.length > 0 ? <section className="panel integration-intro"><RegisterPlanningBillsForm sourceId={source.id} /></section> : null}
        {preview ? <section className="panel integration-intro"><h2>Ativar este mês</h2><p>Confira os valores acima. A ativação copia este planejamento para o painel e habilita a sincronização deste mês.</p><ActivateMonthForm sourceId={source.id} month={month} fingerprint={preview.fingerprint} /></section> : null}
      </> : <section className="panel integration-intro"><h2>Comece conferindo este mês</h2><p>A prévia permite revisar o mapeamento e os totais antes de ativar a sincronização. Nenhuma conta ou pagamento será criado.</p>
        {grant ? <Link className="button" href={`/planejamento?mes=${month}&previa=1`}>Conferir prévia da planilha</Link> : <Link className="button" href="/integracoes">Conectar Google Sheets</Link>}</section>}
    </>}
  </>;
}
