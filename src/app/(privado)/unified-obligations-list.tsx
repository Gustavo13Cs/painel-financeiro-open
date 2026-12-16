import { randomUUID } from "node:crypto";
import Link from "next/link";
import { Plus } from "lucide-react";
import { BILL_PLAN_KEYS, type BillPlanKey } from "@/modules/bills/application/bills-repository";
import type { getMonthOverview } from "@/server/overview-composition";
import type { getPaymentProjection } from "@/server/payment-projection-composition";
import type { CardPaymentSignals, QuickReceipts } from "@/server/composition";
import type { OverviewPlannedRow } from "@/modules/overview/domain/month-overview";
import { monthlyPayments, type MonthlyPayment } from "@/modules/overview/domain/monthly-payments";
import { formatMoney } from "@/shared/money/money";
import { PlanningAdjustment, SettingDescription, type MonthSetting } from "./overview-panel";
import { BillProjectionDetails } from "./projection-panel";
import { QuickPayment } from "./quick-payment";
import { CardForecast, ForecastLine, PaymentLine } from "./painel/payment-line";

function isBillPlanKey(key: string): key is BillPlanKey {
  return (BILL_PLAN_KEYS as readonly string[]).includes(key);
}

function ForecastDetails({ row, setting, month, withBills, unassignedCents }: {
  row: OverviewPlannedRow; setting: MonthSetting | undefined; month: string; withBills: boolean; unassignedCents: bigint;
}) {
  return <div className="obligation-planning-context">
    {withBills ? <p className="field-note">Previsão no orçamento de <strong>{formatMoney(row.amountCents)}</strong>. As contas vinculadas fazem parte desta previsão.</p> : null}
    {withBills && unassignedCents > 0n ? <p className="field-note">Há {formatMoney(unassignedCents)} da previsão sem conta com vencimento confirmado. O pagamento das contas vinculadas não comprova a quitação dessa diferença.</p> : null}
    {unassignedCents > 0n && <p className="field-note">
      Toque no círculo para registrar como paga hoje, ou <Link href={`/contas?mes=${month}#new-bill`}>cadastre a conta com vencimento</Link> e escolha “{row.label}” para outra data ou pagamento parcial.
    </p>}
    <SettingDescription setting={setting} />
    <PlanningAdjustment row={row} setting={setting} month={month} />
    {withBills ? <p className="field-note">Ajustar a previsão não altera o valor da conta com vencimento.</p> : null}
  </div>;
}

export function UnifiedObligationsList({ overview, today, projection, receipts, signals }: {
  overview: Awaited<ReturnType<typeof getMonthOverview>>;
  today: string;
  projection?: Awaited<ReturnType<typeof getPaymentProjection>>;
  receipts: QuickReceipts;
  signals?: CardPaymentSignals;
}) {
  const { month, cardsWorkspace } = overview;
  const monthlyCardDetails = projection?.monthlyCardDetails ?? overview.monthlyCardDetails;
  const invoices = projection?.invoices ?? cardsWorkspace.invoices;
  const { current, prior, progress, forecasts } = monthlyPayments({
    month, plannedRows: overview.plannedRows, billPlanLinks: overview.billPlanLinks,
    bills: projection ? [...projection.bills, ...projection.overduePriorBills] : overview.bills,
    invoices, linkedBillIds: cardsWorkspace.linkedBillIds, schedule: projection?.items,
  });
  const settings = new Map(overview.settings.map(setting => [setting.key, setting]));
  const byBill = new Map(projection?.items.flatMap(item => item.billId ? [[item.billId, item] as const] : []));
  const cards = new Map(monthlyCardDetails.map(detail => [detail.invoiceId, detail]));
  const cardPreviews = monthlyCardDetails.filter(detail => detail.invoiceId === null);
  const pending = forecasts.filter(group => group.unassignedForecastCents > 0n);
  const empty = forecasts.filter(group => group.unassignedForecastCents === 0n);
  const cardEstimates = projection?.cardEstimates ?? [];
  const showForecasts = pending.length + cardPreviews.length + cardEstimates.length > 0;
  function line(row: MonthlyPayment) {
    const group = row.planning;
    const item = group && byBill.get(row.item.id);
    const plan = group?.planning;
    return <PaymentLine key={row.key} row={row} today={today} receipts={receipts} signals={signals}
      detail={group ? undefined : cards.get(row.item.id)}>
      {group?.needsReview && <p className="field-note">Confira o vínculo com o planejamento. Os registros ficaram separados.</p>}
      {plan && group.bills[0]?.id === row.item.id && group.unassignedForecastCents === 0n &&
        <ForecastDetails row={plan} setting={settings.get(plan.key)} month={month} withBills unassignedCents={0n} />}
      {projection && item && <BillProjectionDetails item={item} projection={projection} />}
    </PaymentLine>;
  }
  function forecast(group: typeof forecasts[number]) {
    const plan = group.planning!;
    const linked = group.bills.length > 0;
    const canQuickPay = group.unassignedForecastCents > 0n && month >= "2027-01" && isBillPlanKey(plan.key);
    return <ForecastLine key={group.key} name={plan.label} amount={group.unassignedForecastCents}
      description={linked ? "Parte da previsão sem vencimento" : "Sem vencimento informado · planejamento"}
      action={canQuickPay ? (
        <QuickPayment
          name={plan.label}
          amount={formatMoney(group.unassignedForecastCents)}
          command={{
            intent: "pay",
            kind: "forecast",
            planKey: plan.key as BillPlanKey,
            month,
            amountCents: group.unassignedForecastCents,
            idempotencyKey: randomUUID(),
          }}
        />
      ) : undefined}>
      <ForecastDetails row={plan} setting={settings.get(plan.key)} month={month}
        withBills={linked} unassignedCents={group.unassignedForecastCents} />
    </ForecastLine>;
  }
  return <div className="monthly-lists">
    <section className="panel bills-panel monthly-list" aria-labelledby="bills-title">
      <div className="monthly-header">
        <div>
          <h2 id="bills-title">{overview.unified ? "Contas e previsões" : "Contas com vencimento"}</h2>
          <p>Toque no círculo para marcar como pago hoje.</p>
        </div>
        <Link className="text-link" href={`/contas?mes=${month}#new-bill`} aria-label="Cadastrar uma conta">
          <Plus size={16} aria-hidden="true" /> Nova conta
        </Link>
      </div>
      {progress.total > 0 && <div className="monthly-progress">
        <span>{progress.paid} de {progress.total} pagos</span>
        <progress aria-label="Pagamentos registrados" value={progress.paid} max={progress.total} />
        <span>Em aberto <strong>{formatMoney(progress.openCents)}</strong></span>
      </div>}
      {progress.review > 0 && <p className="monthly-caution">
        {progress.review === 1 ? "1 fatura a conferir, fora do total em aberto." : `${progress.review} faturas a conferir, fora do total em aberto.`}
      </p>}
      {current.map(line)}
      {!current.length && <p className="monthly-empty">Nenhuma conta ou fatura com vencimento neste mês.</p>}
      {showForecasts && <>
        <h3 className="monthly-group">Previsões do mês</h3>
        {pending.map(forecast)}
        {cardPreviews.map(detail => <CardForecast key={detail.key} detail={detail} month={month} signals={signals} />)}
        {cardEstimates.map(item => <p key={item.originMonth} className="monthly-estimate">
          {item.otherCards ? "Outros cartões" : "Previsão pessoal dos cartões"}
          {item.originMonth !== month && ` de ${item.originMonth.slice(5)}/${item.originMonth.slice(0, 4)}`}
          {" · "}<strong>{formatMoney(item.amountCents)}</strong>
          <span>Já considerada no orçamento. <Link href={`/cartoes?mes=${item.originMonth}`}>Conferir cartões</Link></span>
        </p>)}
      </>}
      {empty.length > 0 && <details className="empty-forecasts">
        <summary>Previsões sem valor a pagar ({empty.length})</summary>
        {empty.map(forecast)}
      </details>}
      <p className="panel-footnote">O total em aberto considera o saldo das contas e o valor integral devido nas faturas.
        {" "}Previsões e adiamentos ficam fora desse total. O registro no painel não movimenta dinheiro.</p>
    </section>
    {prior.length > 0 && <section className="panel bills-panel monthly-list prior-list" aria-labelledby="overdue-bills-title">
      <div className="monthly-header"><div>
        <h2 id="overdue-bills-title">Pendências vencidas de meses anteriores</h2>
        <p>Os pagamentos mantêm o mês de vencimento original.</p>
      </div></div>
      {prior.map(line)}
    </section>}
  </div>;
}
