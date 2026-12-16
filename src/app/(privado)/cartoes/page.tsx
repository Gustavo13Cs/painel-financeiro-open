import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getCardsWorkspace } from "@/server/cards-composition";
import { getFinanceServices } from "@/server/composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { MonthSelector } from "../month-selector";
import { BankLiveRefresh } from "../faturas/bank-live-refresh";
import { ConfirmCoverageForm, CreateCardForm, CreateInvoiceForm, EditCardForm } from "./card-forms";
import { CardInvoiceList } from "./card-invoice-list";
import { cardCoverageConfirmed } from "../cards-coverage";
import { BankPaymentReview } from "./bank-payment-review";
import { CardTabs } from "./subscriptions-tabs";

export const dynamic = "force-dynamic";

export default async function CardsPage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  let month: string;
  try { month = await resolveFinanceMonth(owner, (await searchParams).mes, today); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const workspace = await getCardsWorkspace(owner, month, today);
  const [receipts, signals] = await Promise.all([
    getFinanceServices().quickPayments.forList(owner, [], workspace.invoices),
    getFinanceServices().quickPayments.cardSignals(owner, workspace.invoices.map(invoice => ({ cardId: invoice.cardId, month: invoice.month }))),
  ]);
  return <>
    <BankLiveRefresh />
    <PageHeading title="Cartões" description="Cada cartão, sua fatura e o que já foi pago."><MonthSelector month={month} label="Mês das faturas" /></PageHeading>
    <CardTabs month={month} />
    <div className="planning-source-links"><a href="#card-invoices">Ver faturas</a><Link href={`/parcelas?mes=${month}`}>Parcelas futuras</Link><a href="#register-card">Cadastrar cartão</a><a href="#register-invoice">Registrar fatura manual</a><Link href={`/faturas?mes=${month}`}>Consultar dados bancários</Link></div>
    {workspace.notices.length ? <section className="panel integration-intro" aria-label="Informações para conferir"><h2>Confira antes de fechar o mês</h2>{workspace.notices.map(notice => <p key={notice}>{notice}</p>)}</section> : null}
    <section className="panel integration-intro" aria-labelledby="registered-cards"><h2 id="registered-cards">Cartões cadastrados <span className="count-badge">{workspace.cards.length}</span></h2>
      <p>Cartões integrados são identificados pela conexão e pela conta na instituição. Você pode ajustar o nome e cadastrar os demais.</p>
      {workspace.cards.length ? <div className="integration-grid">{workspace.cards.map(card => <div className="source-panel" key={card.id}>
        <span className="eyebrow">{card.sourceId ? "Integração bancária" : "Cadastro manual"}</span><h3>{card.name}</h3>
        <p className="field-note">Fechamento previsto: {card.closingDay ? `dia ${card.closingDay}` : "não informado"} · vencimento previsto: {card.dueDay ? `dia ${card.dueDay}` : "não informado"}</p>
        <details className="plan-cell-editor"><summary>Editar cadastro</summary><EditCardForm card={{ id: card.id, name: card.name,
          closingDay: card.closingDay, dueDay: card.dueDay, revision: card.revision }} month={month} /></details>
      </div>)}</div> : <p>Nenhum cartão cadastrado. As conexões oficiais aparecerão automaticamente quando houver dados disponíveis.</p>}
      {workspace.cards.length && month >= "2027-01" ? <details className="plan-cell-editor"><summary>{cardCoverageConfirmed(workspace) ? "Cobertura confirmada — revisar cartões deste mês" : "Confirmar se todos os cartões estão cadastrados"}</summary>
        <ConfirmCoverageForm month={month} revision={workspace.coverage.revision} />
      </details> : null}
    </section>
    <section id="card-invoices" aria-labelledby="card-invoices-title" tabIndex={-1}>
      <div className="section-heading"><div><h2 id="card-invoices-title">Faturas e pagamentos <span className="count-badge">{workspace.invoices.length}</span></h2><p>Inclui faturas anteriores ainda em aberto. Registrar pagamento não cria outra despesa.</p></div></div>
      <CardInvoiceList invoices={workspace.invoices} bills={workspace.bills} officialCandidates={workspace.officialCandidates} month={month} today={today} receipts={receipts} signals={signals} />
    </section>
    <BankPaymentReview payments={(workspace.bankPayments ?? []).filter(payment => payment.paidOn.slice(0, 7) === month || payment.eligibleInvoices.some(invoice => invoice.id === payment.invoiceId && invoice.month === month))} />
    <div className="integration-grid">
      <section id="register-card" className="panel source-panel" aria-labelledby="register-card-title" tabIndex={-1}>
        <h2 id="register-card-title">Cadastrar outro cartão</h2><p className="panel-description">Para cartões que ainda não estão vinculados à integração.</p>
        <CreateCardForm month={month} operationKey={randomUUID()} />
      </section>
      <section id="register-invoice" className="panel source-panel" aria-labelledby="register-invoice-title" tabIndex={-1}>
        <h2 id="register-invoice-title">Registrar fatura manual</h2><p className="panel-description">Informe o total e o vencimento da fatura deste mês.</p>
        {workspace.cards.length ? <CreateInvoiceForm month={month} cards={workspace.cards.map(({ id, name }) => ({ id, name }))} operationKey={randomUUID()} /> : <p className="section-note">Cadastre um cartão primeiro para registrar a fatura.</p>}
      </section>
    </div>
  </>;
}
