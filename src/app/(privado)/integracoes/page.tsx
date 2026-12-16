import Link from "next/link";
import { ArrowUpRight, CreditCard, FileSpreadsheet, Link2 } from "lucide-react";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { ensureSheetSources, getSheetsRepository, sheetsEncryptionReady } from "@/server/sheets-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { bankConfigReady, ensureBankSources } from "@/server/bank-composition";
import { disconnectSheetsAction } from "./actions";
import { ConnectSheetsButton, SyncSheetsForm } from "./sheets-controls";

export const dynamic = "force-dynamic";
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });

export default async function Integrations() {
  const owner = await requireOwnerContext();
  const repo = getSheetsRepository();
  const [sources, grant, bankSources] = await Promise.all([ensureSheetSources(owner), repo.getGrant(owner), ensureBankSources(owner)]);
  const details = await Promise.all(sources.map(async (source) => ({ source, cells: await repo.listCells(owner, source.id) })));
  const currentMonth = todayInSaoPaulo().slice(5, 7);
  return <>
    <PageHeading title="Integrações" description="Suas fontes de planejamento e o estado de cada conexão." />
    <section className="panel integration-intro" aria-labelledby="google-title">
      <div className="section-heading"><div className="integration-heading"><FileSpreadsheet size={23} aria-hidden="true" />
        <div><h2 id="google-title">Google Sheets</h2><p>Planejamento nos dois sentidos</p></div></div>
        <span className={`status-badge ${grant ? "status-paid" : "status-unpaid"}`}>{grant ? "Autorização salva" : "Aguardando autorização"}</span></div>
      <p>Os meses que você ativar serão consultados automaticamente. Alterações salvas no planejamento também são enviadas à célula correspondente da planilha.</p>
      <p className="field-note">O Google solicita permissão de leitura e edição de planilhas. O aplicativo usa somente as fontes anuais configuradas. Fórmulas, totais e a linha anual permanecem no Google.</p>
      <p className="field-note">Por padrão, o agendador local sincroniza a cada cinco minutos. Na nuvem, a frequência depende da configuração do servidor. Você também pode sincronizar manualmente abaixo. Se o projeto OAuth no Google Cloud estiver em modo de teste, a autorização expira após sete dias e pede nova conexão.</p>
      <div className="integration-actions"><ConnectSheetsButton disabled={!sheetsEncryptionReady()} />
        {grant ? <form action={disconnectSheetsAction}><button className="button-secondary" type="submit">Desconectar do painel</button></form> : null}</div>
      {!sheetsEncryptionReady() ? <p className="form-error" role="alert">A chave de proteção da integração precisa ser configurada no servidor.</p> : null}
      {grant ? <p className="field-note">Desconectar interrompe as consultas e remove a credencial armazenada. Os valores já sincronizados são preservados. A permissão também pode ser revogada na sua conta Google.</p> : null}
    </section>
    <div className="integration-grid">
      {details.map(({ source, cells }) => {
        const months = new Set(cells.map((cell) => cell.month)).size;
        const conflicts = cells.filter((cell) => cell.state === "conflict").length;
        const pending = cells.filter((cell) => cell.state === "pending").length;
        return <section className="panel source-panel" key={source.id} aria-labelledby={`source-${source.year}`}>
          <div className="section-heading"><div><span className="eyebrow">Planilha · {source.year}</span><h2 id={`source-${source.year}`}>{source.label}</h2></div><FileSpreadsheet size={20} aria-hidden="true" /></div>
          <dl className="source-details"><div><dt>Meses ativados</dt><dd>{months} de 12</dd></div>
            <div><dt>Última consulta concluída</dt><dd>{source.lastSuccessfulSync ? dateTime.format(source.lastSuccessfulSync) : "Ainda não realizada"}</dd></div>
            <div><dt>Alterações aguardando envio</dt><dd>{pending}</dd></div><div><dt>Conflitos para revisar</dt><dd>{conflicts}</dd></div></dl>
          {source.lastError ? <p className="form-error" role="alert">A última consulta não foi concluída. Conecte novamente se a permissão expirou e tente sincronizar. Os valores anteriores foram preservados.</p> : null}
          <div className="integration-actions"><Link className="button button-secondary" href={`/planejamento?mes=${source.year}-${currentMonth}`}>Abrir planejamento</Link>
            <a className="text-link" href={`https://docs.google.com/spreadsheets/d/${source.spreadsheetId}/edit`} target="_blank" rel="noreferrer">Abrir planilha <ArrowUpRight size={14} aria-hidden="true" /></a></div>
          <SyncSheetsForm sourceId={source.id} disabledReason={!grant ? "disconnected" : months === 0 ? "inactive" : undefined} />
        </section>;
      })}
    </div>
    {sources.length === 0 ? <section className="panel integration-intro"><h2>Nenhuma fonte configurada</h2><p>Configure as planilhas anuais no servidor para começar.</p></section> : null}
    <section className="panel integration-intro" aria-labelledby="banks-title">
      <div className="integration-heading"><CreditCard size={23} aria-hidden="true" /><div><h2 id="banks-title">Nubank e Mercado Pago</h2><p>Faturas via Meu Pluggy</p></div></div>
      {bankConfigReady() ? <>
        <p>As conexões estão configuradas. Confira as faturas fechadas, as prévias das abertas e a data da última consulta.</p>
        <dl className="source-details">{bankSources.map((source) => <div key={source.id}>
          <dt>{source.institution === "nubank" ? "Nubank" : "Mercado Pago"}</dt><dd>{source.lastError ? "A consulta precisa de atenção" : source.lastSuccessfulSync ? `Consulta concluída em ${dateTime.format(source.lastSuccessfulSync)}` : "Aguardando primeira consulta"}</dd>
        </div>)}</dl>
        <div className="integration-actions"><Link className="button" href="/faturas">Abrir faturas</Link></div>
      </> : <>
        <p>Conecte as instituições no Meu Pluggy, autorize o conector MeuPluggy na sua aplicação do Dashboard e configure as credenciais privadas para começar.</p>
        <p className="field-note">As contas ainda não estão conectadas ao painel.</p>
        <a className="button button-secondary" href="https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use" target="_blank" rel="noreferrer"><Link2 size={16} aria-hidden="true" /> Ver guia oficial do Meu Pluggy</a>
      </>}
      <p className="field-note">O Meu Pluggy atualiza os bancos diariamente. Por padrão, o agendador local consulta os dados a cada hora. Na nuvem, a frequência depende da configuração do servidor. Use <Link href="/compras">Compras</Link> ou <Link href="/faturas">Faturas</Link> para consultar os dados já disponíveis a qualquer momento.</p>
      <p className="field-note">Prévias mostram somente os lançamentos disponíveis, com fechamento previsto informado por você. Faturas e prévias permanecem separadas do orçamento manual e de Sheets até a conciliação. O Mercado Crédito requer uma integração específica e fica fora desta conexão de cartões.</p>
    </section>
  </>;
}
