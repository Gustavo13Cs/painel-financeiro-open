import { notFound } from "next/navigation";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { ArrowUpRight, Info, Plus, Wallet } from "lucide-react";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getMonthOverview } from "@/server/overview-composition";
import { getSheetsRepository } from "@/server/sheets-composition";
import { getPaymentProjection } from "@/server/payment-projection-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import { UnifiedObligationsList } from "../unified-obligations-list";
import { getFinanceServices } from "@/server/composition";
import { IncomeForm } from "../finance-forms";
import { MonthSelector } from "../month-selector";
import { OverviewPanel } from "../overview-panel";
import { ReportSummaryPanel } from "../report-summary-panel";
import { PaymentProjectionPanel } from "../projection-panel";
import { SummaryLedger } from "./summary-ledger";

export const dynamic = "force-dynamic";

export default async function Dashboard({
  searchParams,
}: {
  searchParams: Promise<{ mes?: string }>;
}) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  const selected = (await searchParams).mes;
  let month: string;
  try {
    month = await resolveFinanceMonth(owner, selected, today);
  } catch (error) {
    if (error instanceof DomainError && error.code === "invalid_month") notFound();
    throw error;
  }
  const overview = await getMonthOverview(owner, month, today);
  const { salary } = overview;
  const [projection, range] = await Promise.all([
    month >= "2027-01" ? getPaymentProjection(owner, month, today, overview) : null,
    salary?.writable && salary.state !== "conflict"
      ? getSheetsRepository().salaryRange(owner, salary.sourceIds, month)
      : null,
  ]);
  const summary = projection ? { ...overview.summary, projectedExpenseCents: projection.scheduledOutflowCents,
    projectedSurplusCents: projection.projectedSurplusCents } : overview.summary;
  const listBills = projection ? [...projection.bills, ...projection.overduePriorBills] : overview.bills;
  const listInvoices = projection?.invoices ?? overview.cardsWorkspace.invoices;
  const cardDetails = projection?.monthlyCardDetails ?? overview.monthlyCardDetails;
  const signalPairs = [
    ...listInvoices.map(invoice => ({ cardId: invoice.cardId, month: invoice.month })),
    ...cardDetails.flatMap(detail => detail.cardId ? [{ cardId: detail.cardId, month }] : []),
  ];
  const [receipts, signals] = await Promise.all([
    getFinanceServices().quickPayments.forList(owner, listBills, listInvoices),
    getFinanceServices().quickPayments.cardSignals(owner, signalPairs),
  ]);
  const commitment =
    summary.incomeCents > 0n
      ? (summary.projectedExpenseCents * 100n) / summary.incomeCents
      : null;
  const barWidth =
    commitment === null || commitment < 0n ? 0 : Number(commitment > 100n ? 100n : commitment);
  return (
    <>
      <PageHeading
        title="Visão do mês"
        description="O que está previsto e o que ainda precisa ser pago."
      >
        <MonthSelector month={month} />
      </PageHeading>
      {selected === undefined && month !== today.slice(0, 7) ? <p className="section-note">As obrigações registradas do mês anterior estão quitadas. Você está vendo o próximo mês; o histórico continua no seletor.</p> : null}
      <section className="summary-section" aria-labelledby="monthly-summary">
        <h2 id="monthly-summary" className="sr-only">
          Seu orçamento
        </h2>
        <SummaryLedger
          key={month}
          month={month}
          income={formatMoney(summary.incomeCents)}
          salary={salary && {
            sourceId: salary.sourceId, revision: salary.revision,
            writable: salary.writable, state: salary.state, range,
            amount: `${salary.amountCents / 100n},${(salary.amountCents % 100n).toString().padStart(2, "0")}`,
            otherIncome: formatMoney(summary.incomeCents - salary.amountCents),
          }}
        >
          <div>
            <dt>
              Despesas previstas
              <ArrowUpRight size={18} aria-hidden="true" />
            </dt>
            <dd>{formatMoney(summary.projectedExpenseCents)}</dd>
          </div>
          <div className="metric-balance">
            <dt>
              Sobra projetada
              <Wallet size={18} aria-hidden="true" />
            </dt>
            <dd
              className={summary.projectedSurplusCents < 0n ? "negative" : ""}
            >
              {formatMoney(summary.projectedSurplusCents)}
            </dd>
          </div>
        </SummaryLedger>
        <p className="summary-disclaimer">
          <Info size={14} aria-hidden="true" />
          <span>
            {overview.unified ? "Planejamento da planilha, cartões e contas adicionais deste mês. " : "Projeção orçamentária dos registros deste mês. "}
            Não representa saldo bancário disponível.
          </span>
        </p>
      </section>
      <div className="mobile-quick-actions">
        <a className="button button-secondary button-small" href="#new-income">
          <Plus size={16} aria-hidden="true" />
          Adicionar entrada
        </a>
      </div>
      <div className="dashboard-grid monthly-dashboard">
        <UnifiedObligationsList overview={overview} today={today} projection={projection ?? undefined} receipts={receipts} signals={signals} />
        <div className="dashboard-aside">
          <section
            className="panel budget-panel"
            aria-labelledby="planning-title"
          >
            <h2 id="planning-title">Seu planejamento</h2>
            {commitment === null ? (
              <>
                <p className="planning-empty">
                  Registre uma entrada para comparar suas receitas com as
                  despesas previstas.
                </p>
                <div className="budget-track" aria-hidden="true">
                  <span style={{ width: "0%" }} />
                </div>
              </>
            ) : (
              <>
                <p className="planning-value">
                  <strong>
                    {commitment.toString()}
                    <span>%</span>
                  </strong>
                  <span>da receita comprometida</span>
                </p>
                <div
                  className={`budget-track${commitment > 100n ? " budget-track-exceeded" : ""}`}
                  aria-hidden="true"
                >
                  <span style={{ width: `${barWidth}%` }} />
                </div>
                <p className="planning-note">
                  {commitment > 100n
                    ? "As despesas previstas ultrapassam as entradas deste mês."
                    : "Proporção das despesas previstas em relação às entradas registradas."}
                </p>
              </>
            )}
          </section>
          <section
            id="new-income"
            tabIndex={-1}
            className="panel income-panel"
            aria-labelledby="income-title"
          >
            <h2 id="income-title">Adicionar uma entrada</h2>
            <p className="panel-description">
              Complete o orçamento do mês selecionado.
            </p>
            <IncomeForm month={month} operationKey={randomUUID()} />
          </section>
        </div>
      </div>
      {projection ? <p className="section-note">A projeção considera os meses anteriores pagos em dia, salvo os adiamentos que você indicar.
        {projection.carriedInCents > 0n ? ` Inclui ${formatMoney(projection.carriedInCents)} trazidos de meses anteriores.` : ""}
        {projection.deferredOutflowCents > 0n ? ` Há ${formatMoney(projection.deferredOutflowCents)} previstos para outro mês.` : ""}</p> : null}
      <OverviewPanel overview={overview} showPlanning={false} />
      {overview.subscriptionOccurrences.length ? <section className="panel source-panel subscription-dashboard-panel" aria-labelledby="monthly-subscriptions"><div className="section-heading"><div><h2 id="monthly-subscriptions">Assinaturas previstas nos cartões</h2><p>{overview.unified ? "Valores da sua parte nas assinaturas." : "O orçamento deste período considera apenas os registros manuais."} Cobranças identificadas substituem a previsão.</p></div><Link className="text-link" href={`/cartoes/assinaturas?mes=${month}`}>Gerenciar assinaturas</Link></div>
        <ul className="subscription-month-list">{overview.subscriptionOccurrences.map(row => <li key={row.subscriptionId}><span>{row.name}<small>{row.state === "observed" ? "Cobrança identificada" : row.state === "review" ? "A conferir" : "Prevista"}</small></span><strong>{formatMoney(row.personalCents)}</strong></li>)}</ul>
      </section> : null}
      {overview.spendingReport ? <ReportSummaryPanel report={overview.spendingReport} month={month} /> : null}
      {projection ? <PaymentProjectionPanel projection={projection} /> : null}
    </>
  );
}
