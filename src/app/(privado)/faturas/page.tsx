import Link from "next/link";
import { Fragment } from "react";
import { notFound } from "next/navigation";
import { CreditCard, Info } from "lucide-react";

import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { resolveFinanceMonth } from "@/server/finance-month";
import { bankConfigReady, ensureBankSources, getBankRepository } from "@/server/bank-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { formatMoney } from "@/shared/money/money";
import type { BankSource, StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import type { InstallmentPlan } from "@/modules/installments/domain/installment-plan";
import { getPurchasesRepository } from "@/server/purchases-composition";
import { getInstallmentsRepository } from "@/server/installments-composition";
import { DomainError } from "@/shared/domain/domain-error";
import { MonthSelector } from "../month-selector";
import { ExpectedClosingDateForm, SyncBankForm } from "./sync-bank-form";
import { BankLiveRefresh } from "./bank-live-refresh";
import { InvoicePurchases } from "./invoice-purchases";
import { PreviewTotal } from "./preview-check-control";
import { subscriptionWorkspace } from "@/server/subscriptions-composition";

export const dynamic = "force-dynamic";

const institutionNames = { nubank: "Nubank", "mercado-pago": "Mercado Pago" } as const;
const dateTime = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo",
});
const monthName = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "America/Sao_Paulo" });

function dateLabel(date: string) { return date.split("-").reverse().join("/"); }
function periodLabel(period: string) { return monthName.format(new Date(`${period}-01T12:00:00Z`)); }

type PreviewEntry = { source: BankSource; preview: StoredBankOpenPreview; hasUnlinkedStatement: boolean };

function needsPreviewReview({ source, preview, hasUnlinkedStatement }: PreviewEntry, currentMonth: string, today: string) {
  return hasUnlinkedStatement || preview.cancelledAdjustmentNeedsReview
    || preview.observedVersion !== source.lastCompletedVersion
    || preview.expectedClosingDate !== null && preview.expectedClosingDate < today
    || preview.periodKey !== "unassigned" && preview.periodKey < currentMonth;
}

function AmountPrecision({ reportedTotal, roundedToCents, label = "Valor recebido" }: { reportedTotal: string; roundedToCents: boolean; label?: string }) {
  return roundedToCents ? <details className="bank-total-precision"><summary>Precisão do valor</summary>
    <p>{label}: <span className="bank-raw-total">{reportedTotal}</span> BRL. Exibição arredondada para centavos.</p>
  </details> : null;
}

function OpenPreview({ source, preview, hasUnlinkedStatement, currentMonth, today, purchases, plans }: PreviewEntry & {
  currentMonth: string; today: string; purchases: PurchaseView[]; plans: InstallmentPlan[];
}) {
  const assigned = preview.periodKey !== "unassigned";
  const ids = preview.receivedTransactionIds ?? preview.transactionIds;
  const receivedCount = preview.receivedTransactionIds?.length ?? preview.transactionIds.length + (preview.excludedCancelledCount ?? 0);
  const rows = purchases.filter(purchase => purchase.sourceId === source.id && purchase.accountId === preview.accountId && ids.includes(purchase.id));
  const stale = preview.observedVersion !== source.lastCompletedVersion;
  const forecastPassed = preview.expectedClosingDate !== null && preview.expectedClosingDate < today;
  const status = hasUnlinkedStatement ? "Vínculo a conferir" : preview.cancelledAdjustmentNeedsReview ? "Cancelamento a conferir" : stale || forecastPassed ? "Fechamento a confirmar" : preview.periodKey === currentMonth ? "Aberta · prévia"
    : preview.periodKey > currentMonth ? "Prevista" : "Fechamento a confirmar";
  return <article className="bank-preview-row" aria-label={preview.accountLabel}>
    <div className="bank-preview-identity"><span className="bank-institution-name">{institutionNames[source.institution]}</span>
      <h3>{preview.accountLabel}</h3>
      <div className="bank-preview-badges">
        {assigned ? <span className="status-badge">{status}</span> : null}
        {stale ? <span className="status-badge bank-stale">Não retornada na consulta atual</span> : null}
      </div>
      {assigned ? <p className="field-note">Período previsto da fatura: {periodLabel(preview.periodKey)}.</p> : null}
      <p className="field-note">{receivedCount} {preview.excludedCancelledCount
        ? receivedCount === 1 ? "lançamento recebido da conexão" : "lançamentos recebidos da conexão"
        : receivedCount === 1 ? "lançamento disponível" : "lançamentos disponíveis"}</p>
      {preview.excludedPaymentCount > 0 ? <p className="field-note">{preview.excludedPaymentCount} {preview.excludedPaymentCount === 1 ? "lançamento de pagamento fora desta prévia" : "lançamentos de pagamento fora desta prévia"}.</p> : null}
      {(preview.excludedCancelledCount ?? 0) > 0 ? <p className="field-note">{preview.excludedCancelledCount} {preview.excludedCancelledCount === 1 ? "referência retirada por cancelamento" : "referências retiradas por cancelamento"} somente no ajuste local. O parcial recebido da conexão é preservado.</p> : null}
      {preview.cancelledAdjustmentNeedsReview ? <p className="bank-link-warning">Há uma referência retirada por cancelamento, mas o valor ou a consulta mudou. O parcial recebido foi preservado e precisa de conferência antes de retirar esse lançamento.</p> : null}
      {hasUnlinkedStatement ? <p className="bank-link-warning">Há uma fatura fechada deste cartão no mesmo mês, mas a origem ainda não informou o vínculo. Confira os registros sem somá-los.</p> : null}
    </div>
    <PreviewTotal source={source} preview={preview} />
    <div className="bank-preview-closing"><span className="bank-preview-label">Fechamento previsto</span>
      {preview.expectedClosingDate ? <><time dateTime={preview.expectedClosingDate}>{dateLabel(preview.expectedClosingDate)}</time><span className="field-note">Informado por você</span></>
        : <span className="bank-unavailable">Previsão não informada</span>}
      <ExpectedClosingDateForm sourceId={source.id} accountId={preview.accountId} accountLabel={preview.accountLabel}
        periodKey={preview.periodKey} defaultDate={preview.expectedClosingDate} />
    </div>
    <div className="bank-preview-due"><span className="bank-preview-label">Vencimento</span><span className="bank-unavailable">Disponível após o fechamento</span></div>
    <p className="bank-preview-observed">Consultado em <time dateTime={preview.observedAt.toISOString()}>{dateTime.format(preview.observedAt)}</time>. A data da consulta não confirma quando a instituição atualizou os dados.</p>
    <InvoicePurchases purchases={rows} plans={plans} expectedIds={ids} label={`Compras de ${preview.accountLabel} em ${preview.periodKey}`} />
  </article>;
}

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  const currentMonth = today.slice(0, 7);
  let month: string;
  try { month = await resolveFinanceMonth(owner, (await searchParams).mes, today); }
  catch (error) {
    if (error instanceof DomainError && error.code === "invalid_month") notFound();
    throw error;
  }
  const configured = bankConfigReady();
  const sources = await ensureBankSources(owner);
  const repository = getBankRepository();
  const [rawBankPurchases, installmentWorkspace] = await Promise.all([
    getPurchasesRepository(owner).then(repository=>repository.listBankPurchases(owner, month)),
    getInstallmentsRepository(owner).then(repository=>repository.workspace(owner, month, today)),
  ]);
  const { purchases: bankPurchases } = await subscriptionWorkspace(owner, rawBankPurchases, month);
  const details = await Promise.all(sources.map(async (source) => {
    const [statements, previews] = await Promise.all([
      repository.listStatements(owner, source.id, month), repository.listOpenPreviews(owner, source.id),
    ]);
    const unresolved = previews.filter((preview) => preview.resolvedBillId === null);
    const nextByAccount = new Map<string, StoredBankOpenPreview>();
    for (const preview of unresolved) {
      if (preview.periodKey === "unassigned" || preview.periodKey <= month
        || preview.observedVersion !== source.lastCompletedVersion) continue;
      const previous = nextByAccount.get(preview.accountId);
      if (!previous || preview.periodKey < previous.periodKey) nextByAccount.set(preview.accountId, preview);
    }
    return { source, statements, nextPreviews: [...nextByAccount.values()],
      previews: unresolved.filter((preview) => preview.periodKey === month || preview.periodKey === "unassigned") };
  }));
  const statements = details.flatMap(({ source, statements }) => statements.map((statement) => ({ source, statement })))
    .sort((left, right) => left.statement.dueDate.localeCompare(right.statement.dueDate));
  const previews: PreviewEntry[] = details.flatMap(({ source, statements, previews }) => previews.map((preview) => ({
    source, preview, hasUnlinkedStatement: preview.periodKey !== "unassigned"
      && statements.some((statement) => statement.accountId === preview.accountId && statement.dueDate.slice(0, 7) === preview.periodKey),
  })));
  const assignedPreviews = previews.filter((entry) => entry.preview.periodKey !== "unassigned"
    && !needsPreviewReview(entry, currentMonth, today));
  const reviewPreviews = previews.filter((entry) => needsPreviewReview(entry, currentMonth, today));
  const unassignedPreviews = previews.filter((entry) => entry.preview.periodKey === "unassigned"
    && !needsPreviewReview(entry, currentMonth, today));

  return <>
    <BankLiveRefresh />
    <PageHeading title="Faturas" description="Prévias dos lançamentos disponíveis e faturas oficiais, com datas e histórico de consulta.">
      <MonthSelector month={month} label="Mês da fatura" />
    </PageHeading>
    <p className="section-note"><Link href={`/cartoes?mes=${month}`}>Gerenciar cartões, registrar pagamentos e conciliar faturas</Link></p>
    <p className="summary-disclaimer bank-disclaimer"><Info size={15} aria-hidden="true" /><span>
      Faturas disponibilizadas pelos bancos e prévias dos lançamentos disponíveis. Estes valores não comprovam pagamento.
      Em Cartões, registre o que já foi pago ou vincule uma conta que representa a própria fatura.
    </span></p>
    {!configured || sources.length === 0 ? <section className="panel integration-intro" aria-labelledby="bank-setup-title">
      <h2 id="bank-setup-title">Configure a consulta bancária</h2>
      <p>Conclua a configuração privada das conexões para consultar Nubank e Mercado Pago. Uma consulta concluída confirma o acesso aos dados disponibilizados.</p>
      <Link className="button button-secondary" href="/integracoes">Ver integrações</Link>
    </section> : null}
    <section className="panel bank-open-section" aria-labelledby="bank-open-title">
      <div className="section-heading"><div><h2 id="bank-open-title">Faturas em formação <span className="count-badge">{assignedPreviews.length}</span></h2>
        <p>Período previsto: {periodLabel(month)}. Parciais sem pendência de fechamento ou vínculo. Não representam total oficial nem comprovam pagamento.</p></div></div>
      {assignedPreviews.length ? assignedPreviews.map((entry) => <OpenPreview key={`${entry.source.id}/${entry.preview.accountId}/${entry.preview.periodKey}`} {...entry} currentMonth={currentMonth} today={today} purchases={bankPurchases} plans={installmentWorkspace.plans} />)
        : <p className="bank-open-empty">Nenhuma prévia sem pendência para este período. Confira os registros a conferir e os próximos períodos disponíveis.</p>}
    </section>
    {reviewPreviews.length ? <section className="panel bank-open-section" aria-labelledby="bank-review-title">
      <div className="section-heading"><div><h2 id="bank-review-title">Prévias a conferir <span className="count-badge">{reviewPreviews.length}</span></h2>
        <p>Registros preservados com período, fechamento, vínculo ou atualização a conferir. Não indicam a fatura atual nem o valor restante a pagar.</p></div></div>
      {reviewPreviews.map((entry) => <OpenPreview key={`${entry.source.id}/${entry.preview.accountId}/${entry.preview.periodKey}`} {...entry} currentMonth={currentMonth} today={today} purchases={bankPurchases} plans={installmentWorkspace.plans} />)}
    </section> : null}
    {unassignedPreviews.length ? <section className="panel bank-open-section" aria-labelledby="bank-unassigned-title">
      <div className="section-heading"><div><h2 id="bank-unassigned-title">Período a confirmar</h2>
        <p>A origem não informou um período de fatura. A situação de abertura ou fechamento destes lançamentos não está confirmada.</p></div></div>
      {unassignedPreviews.map((entry) => <OpenPreview key={`${entry.source.id}/${entry.preview.accountId}/unassigned`} {...entry} currentMonth={currentMonth} today={today} purchases={bankPurchases} plans={installmentWorkspace.plans} />)}
    </section> : null}
    <div className="integration-grid bank-sources-grid">
      {details.map(({ source, statements, previews, nextPreviews }) => <section className="panel source-panel bank-source-panel" key={source.id}
        aria-labelledby={`bank-source-${source.id}`}>
        <div className="section-heading"><div className="integration-heading">
          <CreditCard size={22} aria-hidden="true" /><h2 id={`bank-source-${source.id}`}>{institutionNames[source.institution]}</h2>
        </div><span className={`status-badge ${source.lastError ? "bank-status-error" : source.lastSuccessfulSync ? "status-paid" : ""}`}>
          {source.lastError ? "Falha na última consulta" : source.lastSuccessfulSync ? "Consulta concluída" : "Ainda não consultado"}
        </span></div>
        <dl className="source-details">
          <div><dt>Última consulta concluída</dt><dd>{source.lastSuccessfulSync ? <time dateTime={source.lastSuccessfulSync.toISOString()}>{dateTime.format(source.lastSuccessfulSync)}</time> : "Ainda não realizada"}</dd></div>
          <div><dt>Última tentativa</dt><dd>{source.lastAttempt ? <time dateTime={source.lastAttempt.toISOString()}>{dateTime.format(source.lastAttempt)}</time> : "Ainda não realizada"}</dd></div>
          <div><dt>Faturas fechadas no mês</dt><dd>{statements.length}</dd></div>
          <div><dt>Prévias exibidas</dt><dd>{previews.length}</dd></div>
        </dl>
        {source.lastError ? <p className="bank-source-error form-error" role="alert">
          Não foi possível atualizar esta fonte. Os últimos dados válidos foram preservados. Confira a conexão em Integrações e tente novamente.
        </p> : null}
        {nextPreviews.length ? <div>
          <h3>Próximos períodos disponíveis</h3>
          {nextPreviews.map((preview) => <p className="field-note" key={preview.accountId}>
            <Link href={`/faturas?mes=${preview.periodKey}`}>Ver {preview.accountLabel} em {periodLabel(preview.periodKey)}: {formatMoney(preview.originalTotalCents ?? preview.totalCents)} de parcial recebido</Link>
          </p>)}
          <p className="field-note">Períodos previstos informados pela conexão. Os parciais não representam total oficial nem comprovam pagamento.</p>
        </div> : null}
        <p className="field-note">Consultar relê os dados disponíveis na conexão. A atualização da instituição pode ocorrer em outro horário e a consulta não garante um novo total.</p>
        <SyncBankForm sourceId={source.id} disabled={!configured} />
      </section>)}
    </div>
    <section className="panel bank-statements" aria-labelledby="bank-statements-title">
      <div className="section-heading"><div><h2 id="bank-statements-title">Faturas fechadas <span className="count-badge">{statements.length}</span></h2>
        <p>Vencimento no mês selecionado. Os totais preservam o valor recebido da instituição.</p></div></div>
      {statements.length ? <table className="bank-statements-table">
        <caption className="sr-only">Faturas bancárias com vencimento em {month}</caption>
        <thead><tr><th scope="col">Instituição e cartão</th><th scope="col">Vencimento</th><th scope="col">Fechamento oficial</th><th scope="col">Total informado</th><th scope="col">Observado em</th></tr></thead>
        <tbody>{statements.map(({ source, statement }) => <Fragment key={`${source.id}/${statement.accountId}/${statement.billId}`}><tr>
          <td className="bank-statement-identity"><span className="bank-institution-name">{institutionNames[source.institution]}</span>
            <h3>{statement.accountLabel}</h3>
            <span className="status-badge bank-closed-status">Fechada</span>
            {statement.observedVersion !== source.lastCompletedVersion
              ? <span className="status-badge bank-stale">Não retornada na consulta atual</span> : null}
          </td>
          <td><span className="bank-field-label" aria-hidden="true">Vencimento</span><time dateTime={statement.dueDate}>{dateLabel(statement.dueDate)}</time></td>
          <td><span className="bank-field-label" aria-hidden="true">Fechamento oficial</span>{statement.closingDate ? <time dateTime={statement.closingDate}>{dateLabel(statement.closingDate)}</time> : <span className="bank-unavailable">Não informado</span>}</td>
          <td className="bank-statement-total"><span className="bank-field-label" aria-hidden="true">Total informado</span>
            <strong>{formatMoney(statement.totalCents)}</strong>{statement.totalCents < 0n ? <span className="field-note">Crédito informado</span> : null}
            <AmountPrecision reportedTotal={statement.reportedTotal} roundedToCents={statement.roundedToCents} /></td>
          <td className="bank-observed"><span className="bank-field-label" aria-hidden="true">Observado em</span><time dateTime={statement.observedAt.toISOString()}>{dateTime.format(statement.observedAt)}</time></td>
        </tr><tr className="bank-statement-purchases-row"><td colSpan={5}>
          <InvoicePurchases purchases={bankPurchases.filter(purchase=>purchase.sourceId===source.id&&purchase.accountId===statement.accountId&&purchase.bankObservation?.billId===statement.billId)}
            plans={installmentWorkspace.plans} label={`Compras de ${statement.accountLabel} com vencimento em ${statement.dueDate}`} />
        </td></tr></Fragment>)}</tbody>
      </table> : <div className="empty-state"><span className="empty-icon" aria-hidden="true"><CreditCard size={24} /></span>
        <h3>Nenhuma fatura fechada neste mês</h3><p>Consulte as fontes ou escolha outro mês. A ausência de um registro não comprova ausência de gastos.</p></div>}
      <p className="panel-footnote">A situação de pagamento depende de conciliação. Registros que não retornam na consulta atual continuam visíveis com a data da última observação.</p>
    </section>
  </>;
}
