import Link from "next/link";
import type { CardsWorkspace } from "@/modules/cards/application/cards-repository";
import { formatMoney } from "@/shared/money/money";
import { cardCoverageConfirmed } from "./cards-coverage";

export function CardsPanel({ workspace, month }: { workspace: CardsWorkspace; month: string; today?: string }) {
  return <section className="panel plan-values" aria-labelledby="cards-payments-title">
    <div className="section-heading"><div><h2 id="cards-payments-title">Cartões e pagamentos</h2><p>Faturas individuais e pagamentos registrados, sem duplicar despesas.</p></div>
      <Link className="button button-secondary button-small" href={`/cartoes?mes=${month}`}>Gerenciar cartões</Link></div>
    {workspace.invoices.length ? workspace.invoices.map(invoice => <div className="plan-value-row" key={invoice.id}>
      <div><span className="eyebrow">{invoice.month === month ? "Neste mês" : `Competência ${invoice.month}`}</span><h3>{invoice.cardName}</h3>
        <p className="field-note">Vence em {invoice.dueDate.split("-").reverse().join("/")}{invoice.manualAmountCents !== null ? " · total manual" : " · API"}</p>
        {invoice.needsReview ? <p className="field-note">Informações a conferir</p> : null}
      </div><strong className="plan-amount">{formatMoney(invoice.amountCents)}</strong>
      <div><p className="field-note">Pagamento registrado: {formatMoney(invoice.paidCents)}</p><p className="field-note">{invoice.paymentStatus === "unconfirmed" ? "Saldo a conferir" : "Em aberto"}: {formatMoney(invoice.remainingCents)}</p>
        {invoice.paymentStatus === "unconfirmed" ? <p className="field-note">Sem pagamentos locais; o saldo real precisa de conferência.</p> : null}
        {invoice.overpaidCents > 0n ? <p className="form-error">Excesso a conferir: {formatMoney(invoice.overpaidCents)}</p> : null}
      </div>
    </div>) : <p className="panel-footnote">As faturas oficiais serão cadastradas quando publicadas. Você também pode cadastrar outros cartões e suas faturas.</p>}
    <p className="panel-footnote">{cardCoverageConfirmed(workspace) ? "Cobertura dos cartões confirmada para este mês. A projeção ainda depende de faturas completas e sem conflitos." : "Confira todos os cartões antes de substituir a provisão agregada da planilha."}</p>
  </section>;
}
