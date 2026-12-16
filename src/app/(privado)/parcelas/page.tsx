import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getInstallmentsRepository } from "@/server/installments-composition";
import { getCardsWorkspace } from "@/server/cards-composition";
import { shiftInstallmentMonth, type InstallmentPlan, type InstallmentResponsibilityRow, type InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import { MonthSelector } from "../month-selector";
import { InstallmentActiveForm, InstallmentCandidatePicker, InstallmentLinkForm, InstallmentPlanForm, InstallmentResponsibilityForm, type PlanFields } from "./plan-forms";

export const dynamic = "force-dynamic";
const inputMoney = (value: bigint) => `${value / 100n},${String(value % 100n).padStart(2, "0")}`;
const monthLabel = (value: string) => `${value.slice(5)}/${value.slice(0, 4)}`;
const basisLabels = { manual: "Plano manual", observed: "Parcela observada", estimated: "Estimativa" };
const lastMonth = (plan: InstallmentPlan) => plan.effectiveLastMonth ?? shiftInstallmentMonth(plan.anchorMonth, plan.totalInstallments - plan.anchorNumber)!;
const fields = (plan: InstallmentPlan): PlanFields => ({ ...plan, amount: inputMoney(plan.installmentCents) });

function ResponsibilityTotals({ rows, cardTotal = false }: { rows: InstallmentResponsibilityRow[]; cardTotal?: boolean }) {
  const gross = rows.reduce((sum, row) => sum + row.grossCents, 0n);
  const review = rows.some(row => row.needsReview);
  const thirdParty = rows.reduce((sum, row) => sum + (row.thirdPartyCents ?? 0n), 0n);
  return <dl className="source-details">
    <div><dt>Total das parcelas acompanhadas</dt><dd className={cardTotal ? "installment-card-total" : undefined}>{formatMoney(gross)}</dd></div>
    <div><dt>Parte própria</dt><dd>{review ? "A conferir" : formatMoney(gross - thirdParty)}</dd></div>
    <div><dt>De terceiros</dt><dd>{review ? "A conferir" : formatMoney(thirdParty)}</dd></div>
  </dl>;
}

function PurchasePlan({ plan, workspace, cards, month }: {
  plan: InstallmentPlan; workspace: InstallmentWorkspace; cards: { id: string; name: string }[]; month: string;
}) {
  const forecasts = workspace.forecasts.filter(row => row.planId === plan.id);
  const responsibilityRows = (workspace.responsibilityRows ?? []).filter(row => row.planId === plan.id);
  const candidates = workspace.candidates.filter(candidate => candidate.cardId === plan.cardId && candidate.month <= month
    && candidate.totalInstallments === plan.totalInstallments && candidate.installmentNumber > plan.anchorNumber);
  const ended = lastMonth(plan) < month;
  const status = !plan.active ? plan.previewWithdrawn ? "Fora da previsão" : "Pausado" : plan.anchorRefunded ? "Referência estornada" : ended ? "Concluída" : "Acompanhando";
  return <article className="panel source-panel installment-plan" aria-label={`Parcelamento ${plan.description}`}>
    <div className="section-heading"><div><h4>{plan.description}</h4><p>{formatMoney(plan.installmentCents)} por parcela · até {monthLabel(lastMonth(plan))}</p></div><span className="status-badge">{status}</span></div>
    <p className="field-note">{plan.cardName} · referência {plan.anchorNumber}/{plan.totalInstallments} em {monthLabel(plan.anchorMonth)}{plan.manualOverride ? " · ajuste manual" : ""}</p>
    {plan.responsibility ? <p className="field-note">{plan.responsibility.label}: {formatMoney(plan.responsibility.amountCents)} por parcela. Atribuição informada por você; recebimento não registrado.</p> : null}
    {plan.anchorRefunded ? <p className="field-note">A integração informou estorno da referência. As previsões estão suspensas; {plan.needsReview ? "a integração está desatualizada, confira a situação com o cartão." : "confira o cancelamento com o cartão."}</p>
      : plan.needsReview ? <p className="field-note">A referência exige conferência. A estimativa foi preservada.</p> : null}
    <details className="plan-cell-editor installment-management"><summary>Ver parcelas e gerenciar</summary>
      {responsibilityRows.length ? <div className="installments-table-scroll"><table className="installments-table"><caption className="sr-only">Parcelas acompanhadas de {plan.description}</caption>
        <thead><tr><th scope="col">Fatura</th><th scope="col">Parcela</th><th scope="col">Valor da parcela</th><th scope="col">Parte própria</th><th scope="col">De terceiros</th><th scope="col">Origem</th></tr></thead>
        <tbody>{responsibilityRows.map(row => {
          const forecast = forecasts.find(value => value.number === row.number);
          return <tr key={row.number}><td>{monthLabel(row.month)}</td><td>{row.number} de {row.totalInstallments}</td><td>{formatMoney(row.grossCents)}</td>
            <td>{row.personalCents === null ? "A conferir" : formatMoney(row.personalCents)}</td><td>{row.thirdPartyCents === null ? "A conferir" : formatMoney(row.thirdPartyCents)}{row.responsibleLabel ? ` · ${row.responsibleLabel}` : ""}</td>
            <td>{row.reference ? "Referência conhecida" : forecast ? basisLabels[forecast.basis] : "Estimativa"}{row.needsReview || forecast?.needsReview || plan.needsReview ? " · conferir" : ""}</td></tr>;
        })}</tbody>
      </table></div> : <p className="field-note">Sem parcelas projetadas nesta consulta.</p>}
      <details className="plan-cell-editor"><summary>{plan.responsibility ? "Editar responsável" : "Atribuir parte a outra pessoa"}</summary>
        <InstallmentResponsibilityForm id={plan.id} revision={plan.revision} description={plan.description}
          label={plan.responsibility?.label ?? null} amount={plan.responsibility ? inputMoney(plan.responsibility.amountCents) : ""} />
      </details>
      <details className="plan-cell-editor"><summary>Editar plano</summary><InstallmentPlanForm cards={cards} month={month} operationKey={randomUUID()} plan={{ ...fields(plan), id: plan.id, revision: plan.revision }} editing /></details>
      {plan.active && !plan.anchorRefunded && candidates.length ? <details className="plan-cell-editor"><summary>Associar próxima parcela recebida</summary><InstallmentLinkForm id={plan.id} revision={plan.revision} description={plan.description} candidates={candidates.map(candidate => ({ value: `${candidate.sourceId}/${candidate.accountId}/${candidate.transactionId}/${candidate.installmentNumber}`, label: `${candidate.description} · ${candidate.installmentNumber}/${candidate.totalInstallments} · ${monthLabel(candidate.month)} · ${formatMoney(candidate.amountCents)}` }))} /></details> : null}
      {!plan.active && !plan.previewWithdrawn ? <details className="plan-cell-editor"><summary>Confirmar cancelamento e ajustar prévia</summary><InstallmentActiveForm id={plan.id} revision={plan.revision} active={false} cancelPaused description={plan.description} /></details> : null}
      <details className="plan-cell-editor"><summary>{plan.active ? "Compra cancelada ou estornada" : "Retomar acompanhamento"}</summary><InstallmentActiveForm id={plan.id} revision={plan.revision} active={plan.active} description={plan.description} /></details>
    </details>
  </article>;
}

export default async function InstallmentsPage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  let month: string;
  try { month = await resolveFinanceMonth(owner, (await searchParams).mes, today); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const [workspace, cardsWorkspace] = await Promise.all([
    (await getInstallmentsRepository(owner)).workspace(owner, month, today), getCardsWorkspace(owner, month, today),
  ]);
  const cards = cardsWorkspace.cards.map(card => ({ id: card.id, name: card.name }));
  const responsibilityRows = (workspace.responsibilityRows ?? []).filter(row => row.month === month);
  const pendingCandidates = workspace.candidates.filter(candidate => candidate.month <= month && candidate.installmentNumber < candidate.totalInstallments
    && (shiftInstallmentMonth(candidate.month, candidate.totalInstallments - candidate.installmentNumber) ?? "") >= month);
  const candidateIdentity = (candidate: { sourceId: string; accountId: string; transactionId: string }) => `${candidate.sourceId}/${candidate.accountId}/${candidate.transactionId}`;
  const shownCandidates = new Set(pendingCandidates.map(candidateIdentity));
  const dismissalCandidates = (workspace.dismissalCandidates ?? []).filter(candidate => !shownCandidates.has(candidateIdentity(candidate))
    && (shiftInstallmentMonth(candidate.month, candidate.totalInstallments - candidate.installmentNumber) ?? "") >= month);
  const currentPlans = workspace.plans.filter(plan => plan.active && !plan.anchorRefunded && lastMonth(plan) >= month);
  const history = workspace.plans.filter(plan => !currentPlans.includes(plan));
  return <div className="installments-surface">
    <PageHeading title="Parcelas futuras" description="Compras parceladas do cartão, organizadas por compra e mês de cobrança."><MonthSelector month={month} label="A partir do mês" /></PageHeading>
    <div className="spending-toolbar"><a className="button button-secondary" href="#new-installment-plan">Projetar compra manual</a><Link className="text-link" href={`/compras?mes=${month}`}>Ver compras</Link></div>
    <section className="panel integration-intro" aria-labelledby="installment-summary-title">
      <h2 id="installment-summary-title">Parcelas de {monthLabel(month)}</h2>
      <ResponsibilityTotals rows={responsibilityRows} />
      <p className="field-note">{responsibilityRows.length} parcelas no mês · {currentPlans.length} compras em acompanhamento. Inclui a referência quando pertence ao mês consultado.</p>
      <p className="field-note">Previsão parcial das compras confirmadas. O total da fatura tem prioridade; cancelar uma previsão não altera a fatura do banco.</p>
      <p className="field-note">Os totais cobrem somente as parcelas acompanhadas. O orçamento usa a parte pessoal conferida; a parte de terceiros não comprova recebimento nem reduz a obrigação de pagar o cartão.</p>
      {workspace.notices.map(notice => <p className="field-note" key={notice}>{notice}</p>)}
    </section>

    <section aria-labelledby="installment-plans-title"><div className="section-heading"><h2 id="installment-plans-title">Compras parceladas por cartão</h2></div>
      {cards.filter(card => currentPlans.some(plan => plan.cardId === card.id)).map(card => {
        const plans = currentPlans.filter(plan => plan.cardId === card.id);
        const cardRows = responsibilityRows.filter(row => row.cardId === card.id);
        return <section className="installment-card-group" key={card.id} aria-label={`Compras parceladas de ${card.name}`}>
          <div className="section-heading"><div><h3>{card.name}</h3><p>{plans.length} {plans.length === 1 ? "compra acompanhada" : "compras acompanhadas"} em {monthLabel(month)}</p></div></div>
          <ResponsibilityTotals rows={cardRows} cardTotal />
          {plans.map(plan => <PurchasePlan key={plan.id} plan={plan} workspace={workspace} cards={cards} month={month} />)}
        </section>;
      })}
      {!currentPlans.length ? <p className="section-note">Nenhuma compra parcelada está em acompanhamento neste período. Confira uma referência da integração ou cadastre uma compra manual.</p> : null}
    </section>

    <section aria-labelledby="installment-candidates-title"><div className="section-heading"><div><h2 id="installment-candidates-title">Compras da integração para conferir</h2><p>Estas referências ainda não entram nas previsões. Confirme uma por compra ou retire as que foram canceladas.</p></div></div>
      {cards.map(card => {
        const candidates = pendingCandidates.filter(candidate => candidate.cardId === card.id);
        return candidates.length ? <InstallmentCandidatePicker key={card.id} card={card} month={month} candidates={candidates.map(candidate => ({ ...candidate,
          amount: inputMoney(candidate.amountCents), anchorMonth: candidate.month, anchorNumber: candidate.installmentNumber, operationKey: randomUUID(), dismissKey: randomUUID() }))} /> : null;
      })}
      {!pendingCandidates.length ? <p className="section-note">Nenhuma nova referência de compra parcelada disponível para este período.</p> : null}
    </section>

    {dismissalCandidates.length ? <details className="installment-pending-references"><summary>Referências pendentes e futuras</summary>
      <p className="field-note">A integração também envia lançamentos previstos. Eles não entram como compras confirmadas; se a compra foi cancelada, retire cada referência correspondente para ajustar as prévias bancárias.</p>
      {cards.map(card => {
        const candidates = dismissalCandidates.filter(candidate => candidate.cardId === card.id);
        return candidates.length ? <InstallmentCandidatePicker key={card.id} card={card} month={month} dismissOnly candidates={candidates.map(candidate => ({ ...candidate,
          amount: inputMoney(candidate.amountCents), anchorMonth: candidate.month, anchorNumber: candidate.installmentNumber, operationKey: randomUUID(), dismissKey: randomUUID() }))} /> : null;
      })}
    </details> : null}

    <section className="panel installments-ledger" aria-labelledby="installment-calendar-title">
      <div className="section-heading"><h2 id="installment-calendar-title">Programação por mês e cartão</h2></div>
      <details className="installment-schedule"><summary>Ver programação completa</summary>
        <p className="field-note">Até {monthLabel(workspace.throughMonth)}. Estimativas serão conferidas com os próximos lançamentos.</p>
        {workspace.totals.length ? <div className="installments-table-scroll"><table className="installments-table"><thead><tr><th scope="col">Mês da fatura</th><th scope="col">Cartão</th><th scope="col">Parcelas acompanhadas</th><th scope="col">Conferência</th></tr></thead>
          <tbody>{workspace.totals.map(row => <tr key={`${row.month}/${row.cardId}`}><td><Link href={`/parcelas?mes=${row.month}`}>{monthLabel(row.month)}</Link></td><td>{row.cardName}</td><td>{formatMoney(row.amountCents)}</td><td>{row.needsReview ? "Revisão necessária" : "Previsão parcial"}</td></tr>)}</tbody></table></div>
          : <p className="panel-footnote">Nenhuma parcela projetada neste período.</p>}
      </details>
    </section>

    {history.length ? <details className="installment-history"><summary>Histórico e compras fora da previsão <span className="count-badge">{history.length}</span></summary>
      <p className="field-note">Compras concluídas, retiradas, pausadas ou com referência estornada. Os lançamentos originais foram preservados.</p>
      {history.map(plan => <PurchasePlan key={plan.id} plan={plan} workspace={workspace} cards={cards} month={month} />)}
    </details> : null}

    <section id="new-installment-plan" className="panel source-panel" aria-labelledby="new-installment-title" tabIndex={-1}><h2 id="new-installment-title">Projetar compra manual</h2><p className="panel-description">Para uma compra feita no cartão em duas ou mais parcelas. Use uma parcela já conhecida como referência.</p>
      {cards.length ? <InstallmentPlanForm cards={cards} month={month} operationKey={randomUUID()} /> : <p>Cadastre primeiro um cartão em <Link href={`/cartoes?mes=${month}`}>Cartões</Link>.</p>}
    </section>
  </div>;
}
