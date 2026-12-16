"use client";
import type { BankPaymentView } from "@/modules/cards/application/cards-repository";
import { formatMoney } from "@/shared/money/money";
import { SpendingCommandForm, SpendingConfirmation, SpendingHidden } from "../spending-forms";
import { resolveBankPaymentAction } from "./actions";

const labels = { recognized: "Reconhecido pela integração", matched_manual: "Mesmo pagamento já registrado", review: "Conferir vínculo", ignored: "Desconsiderado por você" };
const dateLabel = (value: string) => value.split("-").reverse().join("/");
export function BankPaymentReview({ payments }: { payments: BankPaymentView[] }) {
  return <section className="panel source-panel bank-payment-review" aria-labelledby="bank-payments-title"><h2 id="bank-payments-title">Pagamentos recebidos da instituição</h2>
    <p className="panel-description">A identificação usa os pagamentos oficiais e o ciclo anterior do cartão. Movimentos repetidos nas compras não geram outra baixa. Casos sem vínculo seguro aguardam sua conferência.</p>
    {payments.length ? payments.map(payment => <div className="bank-payment-record" key={`${payment.sourceId}/${payment.accountId}/${payment.paymentId}`}>
      <div className="section-heading"><div><h3>{payment.cardName}</h3><p>{formatMoney(payment.amountCents)} · pago em {dateLabel(payment.paidOn)}</p></div><span className="status-badge">{labels[payment.state]}</span></div>
      {payment.observedAmountCents != null && payment.observedPaidOn != null && (payment.observedAmountCents !== payment.amountCents || payment.observedPaidOn !== payment.paidOn)
        ? <p className="field-note">A instituição atualizou esta observação para {formatMoney(payment.observedAmountCents)} em {dateLabel(payment.observedPaidOn)}. O registro anterior foi preservado; confira antes de aceitar a atualização.</p> : null}
      <details className="plan-cell-editor"><summary>{payment.state === "review" ? "Conferir este pagamento" : "Revisar vínculo do pagamento"}</summary>
        <SpendingCommandForm action={resolveBankPaymentAction} label={`Conferir pagamento ${payment.cardName} de ${dateLabel(payment.paidOn)}`} submit="Salvar conferência do pagamento">
          {values => <><SpendingHidden values={{ sourceId: payment.sourceId, accountId: payment.accountId, paymentId: payment.paymentId, revision: payment.revision }} />
            <label><span className="field-label">Como tratar este pagamento</span><select name="decision" defaultValue={values?.decision ?? (payment.state === "matched_manual" ? "match_manual" : payment.state === "ignored" ? "ignore" : "recognize")}>
              <option value="recognize">É um pagamento desta fatura</option><option value="match_manual">É o mesmo pagamento que já registrei</option><option value="ignore">Desconsiderar esta observação</option>
            </select></label>
            <label><span className="field-label">Fatura que foi paga</span><select name="invoiceId" defaultValue={values?.invoiceId ?? payment.invoiceId ?? ""}><option value="">Selecione para reconhecer ou associar</option>{payment.eligibleInvoices.map(invoice => <option key={invoice.id} value={invoice.id}>{invoice.month} · vence {dateLabel(invoice.dueDate)} · {formatMoney(invoice.amountCents)}</option>)}</select></label>
            <label><span className="field-label">Registro manual equivalente</span><select name="manualOperationKey" defaultValue={values?.manualOperationKey ?? payment.manualOperationKey ?? ""}><option value="">Escolha somente se já registrou este pagamento</option>{payment.manualReceipts.map(receipt => <option key={receipt.operationKey} value={receipt.operationKey}>{dateLabel(receipt.paidOn)} · {formatMoney(receipt.amountCents)}</option>)}</select></label>
            <SpendingConfirmation checked={values?.confirmed === "on"}>Conferi a fatura de destino e se este pagamento já estava registrado.</SpendingConfirmation>
            <p className="field-note">Ao associar um registro manual, o mesmo pagamento contribui uma única vez.</p>
          </>}
        </SpendingCommandForm>
      </details>
    </div>) : <p className="field-note">Nenhum pagamento oficial identificado nesta consulta. Se você já pagou, pode registrar a confirmação na fatura enquanto aguarda a instituição.</p>}
  </section>;
}
