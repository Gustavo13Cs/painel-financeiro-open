import { randomUUID } from "node:crypto";
import Link from "next/link";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import type { BillView } from "@/modules/bills/application/bills-service";
import { formatMoney } from "@/shared/money/money";
import type { CardPaymentSignals, QuickReceipts } from "@/server/composition";
import { PaymentCheck } from "../payment-check";
import { CardPaymentForm, InvoiceOverrideForm, LinkOfficialForm, ReconcileBillForm, ConfirmUnpaidForm } from "./card-forms";

const statusLabels = { unpaid: "Em aberto", partial: "Parcialmente paga", paid: "Paga", "no-debt": "Sem valor a pagar", review: "Pagamento a conferir", unconfirmed: "Pagamentos a conferir" } as const;
function dateLabel(date: string) { return date.split("-").reverse().join("/"); }
function inputMoney(cents: bigint) { return `${cents / 100n},${(cents % 100n).toString().padStart(2, "0")}`; }

export function CardInvoiceList({ invoices, month, today, bills, officialCandidates, receipts, signals }: {
  receipts: QuickReceipts;
  signals?: CardPaymentSignals;
  invoices: CardInvoiceView[]; month: string; today: string; bills: BillView[];
  officialCandidates: { billId: string; cardId: string; amountCents: bigint; dueDate: string }[];
}) {
  if (!invoices.length) return <p className="panel-footnote">Nenhuma fatura cadastrada neste mês. As publicações oficiais aparecem automaticamente; para outro cartão, registre uma fatura manual.</p>;
  return <>{invoices.map(invoice => {
    const candidates = bills.filter(bill => !bill.purchase && bill.dueDate.slice(0, 7) === invoice.month);
    const publications = officialCandidates.filter(candidate => candidate.cardId === invoice.cardId && candidate.dueDate.slice(0, 7) === invoice.month);
    const override = invoice.manualAmountCents !== null;
    const paymentName = `${invoice.cardName} · ${invoice.month}`;
    const signal = invoice.apiConnected && invoice.paymentStatus !== "paid" && invoice.paymentStatus !== "no-debt"
      ? signals?.get(`${invoice.cardId}:${invoice.month}`) : undefined;
    return <article className="panel integration-intro" key={invoice.id} aria-label={`Fatura de ${paymentName}`}>
      <div className="section-heading"><div><span className="eyebrow">{invoice.month === month ? "Fatura do mês" : `Competência ${invoice.month} · saldo anterior`}</span>
        <h3>{invoice.cardName}</h3><p>Vence em {dateLabel(invoice.dueDate)} · {invoice.closingDate
          ? `${invoice.apiBillId !== null ? "fechamento oficial" : "fechamento informado"}: ${dateLabel(invoice.closingDate)}`
          : "fechamento não informado"}</p>
      </div><div className="invoice-check"><PaymentCheck item={invoice} receipts={receipts} signals={signals} />
        <span className={`status-badge${invoice.paymentStatus === "paid" && !invoice.quickPaymentBlocked ? " status-paid" : signal ? " status-pending-api" : ""}`}>{signal ? "Aguardando API" : invoice.quickPaymentBlocked ? "Pagamento a conferir" : statusLabels[invoice.paymentStatus]}</span>
      </div></div>
      <dl className="source-details">
        <div><dt>Total da fatura</dt><dd>{formatMoney(invoice.amountCents)}</dd></div>
        <div><dt>Pagamento registrado</dt><dd>{formatMoney(invoice.paidCents)}</dd></div>
        <div><dt>{invoice.paymentStatus === "unconfirmed" ? "Saldo a conferir" : "Em aberto"}</dt><dd>{formatMoney(invoice.remainingCents)}</dd></div>
        <div><dt>Origem do total</dt><dd>{override ? "Informado por você · prioridade manual" : "API da instituição"}</dd></div>
        {invoice.paymentOrigin ? <div><dt>Origem do pagamento</dt><dd>{invoice.paymentOrigin === "api" ? "Reconhecido pela integração" : invoice.paymentOrigin === "mixed" ? "Registros manuais e integração conciliados" : "Informado por você"}</dd></div> : null}
        {invoice.lastPaidOn ? <div><dt>Último pagamento</dt><dd>{dateLabel(invoice.lastPaidOn)}</dd></div> : null}
        {invoice.apiAmountCents !== null && override ? <div><dt>Total recebido da API</dt><dd>{formatMoney(invoice.apiAmountCents)}</dd></div> : null}
      </dl>
      {invoice.paymentStatus === "unconfirmed" ? <p className="field-note">Não há pagamentos registrados no painel para esta fatura. Isso não comprova quitação nem dívida em aberto na instituição; confira o saldo real antes de registrar um pagamento.</p> : null}
      {invoice.paymentCheckedOn && invoice.paidCents === 0n ? <p className="field-note">Você conferiu em {dateLabel(invoice.paymentCheckedOn)} que ainda não havia pagamento.</p> : null}
      {invoice.canConfirmUnpaid ? <details className="plan-cell-editor"><summary>Conferi e ainda não paguei</summary>
        <ConfirmUnpaidForm invoiceId={invoice.id} revision={invoice.revision} checkRevision={invoice.paymentCheckRevision ?? 0} name={paymentName} />
      </details> : null}
      {invoice.overdue ? <p className="form-error">Vencida, com saldo em aberto.</p> : null}
      {invoice.overpaidCents > 0n ? <p className="form-error" role="alert">Os pagamentos superam o total atual em {formatMoney(invoice.overpaidCents)}. Confira a alteração da fatura; nenhum crédito ou receita foi criado.</p> : null}
      {invoice.needsReview ? <p className="field-note">Confira o total e o vínculo desta fatura antes de registrar outro pagamento. O registro e os pagamentos anteriores foram preservados.</p> : null}
      {!invoice.current && invoice.apiBillId !== null ? <p className="field-note">Dados oficiais ainda não conferidos com a consulta atual da integração.</p> : null}
      {invoice.remainingCents > 0n && !invoice.needsReview ? <details className="plan-cell-editor"><summary>Registrar pagamento já feito</summary>
        <CardPaymentForm invoiceId={invoice.id} cardName={paymentName} month={month} remaining={inputMoney(invoice.remainingCents)} today={today} operationKey={randomUUID()} />
      </details> : null}
      <details className="plan-cell-editor"><summary>Ajustar o total desta fatura</summary>
        <InvoiceOverrideForm invoiceId={invoice.id} cardName={paymentName} month={month}
          amount={inputMoney(invoice.amountCents < 0n ? 0n : invoice.amountCents)} revision={invoice.revision} hasOverride={override} removable={invoice.apiAmountCents !== null} />
      </details>
      {invoice.linkedBillId ? <p className="field-note">Conta existente vinculada. Os pagamentos foram reunidos sem copiar lançamentos. <Link href={`/contas?mes=${invoice.month}`}>Ver contas</Link></p>
        : candidates.length ? <details className="plan-cell-editor"><summary>Esta fatura já está nas contas registradas?</summary>
          <ReconcileBillForm invoiceId={invoice.id} cardName={paymentName} month={month} bills={candidates.map(bill => ({ id: bill.id, description: bill.description, dueDate: bill.dueDate, amount: formatMoney(bill.amountCents) }))} />
        </details> : null}
      {invoice.apiBillId === null && publications.length ? <details className="plan-cell-editor"><summary>Associar à fatura publicada pela API</summary>
        <LinkOfficialForm invoiceId={invoice.id} cardName={paymentName} month={month} revision={invoice.revision}
          candidates={publications.map(candidate => ({ billId: candidate.billId, amount: formatMoney(candidate.amountCents), dueDate: candidate.dueDate }))} />
      </details> : null}
    </article>;
  })}</>;
}
