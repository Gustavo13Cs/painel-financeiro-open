import { randomUUID } from "node:crypto";
import type { ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, CalendarClock } from "lucide-react";
import type { MonthlyCardDetail } from "@/modules/overview/domain/monthly-card-details";
import { invoiceNeedsCheck, type MonthlyPayment } from "@/modules/overview/domain/monthly-payments";
import type { CardPaymentSignals, QuickReceipts } from "@/server/composition";
import { formatMoney } from "@/shared/money/money";
import { PaymentCheck } from "../payment-check";
import { QuickPayment } from "../quick-payment";
import { BillActions } from "../bills-list";
import { CardPaymentForm } from "../cartoes/card-forms";

const dateLabel = (day: string) => day.split("-").reverse().join("/");
const labels = {
  unpaid: "Em aberto", paid: "Paga", partial: "Parcialmente paga", review: "A conferir",
  unconfirmed: "Saldo a conferir", "no-debt": "Sem valor a pagar",
};

function CardItems({ detail, month, cardId }: {
  detail?: MonthlyCardDetail; month: string; cardId: string | null;
}) {
  return <>
    {detail?.items.length ? (
      <ul className="payment-purchases" aria-label="Compras e previsões do cartão">
        {detail.items.map(item => (
          <li key={item.key}>
            <span>{item.label}
              <small>
                {item.kind === "refund" ? "Estorno" : item.kind === "subscription" ? "Assinatura" :
                  item.installmentNumber ? `Parcela ${item.installmentNumber}${item.totalInstallments ? "/" + item.totalInstallments : ""}` : "Compra"}
                {item.purchaseDate ? ` · ${dateLabel(item.purchaseDate)}` : ""}
                {item.state === "expected" ? " · Previsão" : item.state === "review" ? " · A conferir" : item.state === "pending" ? " · Pendente" : ""}
              </small>
            </span>
            <strong>{item.amountCents === null ? "A conferir" : formatMoney(item.amountCents)}</strong>
          </li>
        ))}
      </ul>
    ) : <p className="field-note">Nenhuma compra vinculada a esta fatura na lista deste mês.</p>}
    <Link className="text-link" href={`/compras?mes=${month}${cardId ? "&cartao=" + cardId : ""}`}>Ver em Compras</Link>
  </>;
}

export function PaymentLine({ row, detail, today, receipts, signals, children }: {
  row: MonthlyPayment; detail?: MonthlyCardDetail; today: string; receipts: QuickReceipts; signals?: CardPaymentSignals; children?: ReactNode;
}) {
  const { item, deferredTo } = row;
  const invoice = "cardName" in item;
  const name = invoice ? item.cardName : item.description;
  const review = invoice && invoiceNeedsCheck(item);
  const status = review ? "review" : item.paymentStatus;
  const paid = status === "paid";
  const partial = status === "partial";
  const signal = invoice && item.apiConnected && !paid && status !== "no-debt"
    ? signals?.get(`${item.cardId}:${item.month}`) : undefined;
  const receipt = receipts.get(row.key);
  const paidOn = receipt?.paidOn ?? (invoice ? item.lastPaidOn : null);
  const open = !review && item.remainingCents > 0n;
  const label = invoice ? `Fatura de ${name} · ${item.month}` : name;
  const remaining = `${item.remainingCents / 100n},${(item.remainingCents % 100n).toString().padStart(2, "0")}`;
  return (
    <article className={`monthly-row${paid ? " is-settled" : signal ? " is-signaled" : ""}`} aria-label={label}>
      <PaymentCheck item={item} receipts={receipts} signals={signals} />
      <details>
        <summary aria-label={`Detalhes de ${name}`}>
          <span className="monthly-identity">
            <strong>{name}</strong>
            <span>
              {invoice ? "Fatura · " : item.purchase ? "Compra · " : ""}
              <span className={item.overdue && !signal ? "monthly-overdue" : undefined}>
                {item.overdue ? "Vencida em " : paid ? "Vencimento " : "Vence em "}
                <time dateTime={item.dueDate}>{dateLabel(item.dueDate).slice(0, 5)}<span className="monthly-year">/{item.dueDate.slice(0, 4)}</span></time>
              </span>
              {deferredTo ? ` · Adiada para ${deferredTo.slice(5)}/${deferredTo.slice(0, 4)}` : ""}
              {invoice && detail?.items.length ? <span className="monthly-item-count">{` · ${detail.items.length} ${detail.items.length === 1 ? "item" : "itens"}`}</span> : null}
              {row.planning?.needsReview ? " · Vínculo a conferir" : ""}
            </span>
          </span>
          <span className="monthly-amount">
            <strong>{formatMoney(open ? item.remainingCents : item.amountCents)}</strong>
            <span className={`status ${signal ? "status-pending-api" : `status-${status}`}`}>
              {signal ? "Aguardando API" : labels[status]}
            </span>
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="monthly-details">
          <div className="monthly-breakdown">
            <div className="bill-value"><span>Total</span><strong>{formatMoney(item.amountCents)}</strong></div>
            <div className="bill-value"><span>Pago</span><strong>{formatMoney(item.paidCents)}</strong></div>
            <div className="bill-value"><span>{review ? "Saldo a conferir" : "Em aberto"}</span><strong>{formatMoney(item.remainingCents)}</strong></div>
          </div>
          {signal && <p className="field-note">Pagamento sinalizado em {dateLabel(signal.markedOn)}. A confirmação exata entra quando a API retornar o pagamento.</p>}
          {paidOn && <p className="field-note">Último pagamento em {dateLabel(paidOn)}{receipt ? ` · ${formatMoney(receipt.amountCents)}` : ""}</p>}
          {partial && !invoice && <p className="field-note">O círculo registra só os {formatMoney(item.remainingCents)} restantes.</p>}
          {partial && invoice && !item.apiConnected && <p className="field-note">O círculo registra só os {formatMoney(item.remainingCents)} restantes.</p>}
          {invoice ? <>
            {review && <p className="field-note">Confira o saldo na instituição antes de registrar o pagamento.</p>}
            {item.overpaidCents > 0n && <p className="form-error">Excesso a conferir de {formatMoney(item.overpaidCents)}.</p>}
            <CardItems detail={detail} month={item.month} cardId={item.cardId} />
            {item.remainingCents > 0n && !item.needsReview && <details className="payment-details">
              <summary>Registrar pagamento com valor ou data diferente</summary>
              <CardPaymentForm invoiceId={item.id} cardName={name} month={item.month} today={today}
                remaining={remaining} operationKey={randomUUID()} />
            </details>}
            <Link className="text-link" href={`/cartoes?mes=${item.month}#card-invoices`}>Conferir fatura em Cartões</Link>
          </> : <>
            {item.purchase && <p className="field-note">Compra em {dateLabel(item.purchase.purchaseDate)}
              {item.purchase.payee ? ` · Para ${item.purchase.payee}` : ""}</p>}
            <BillActions bill={item} today={today} />
          </>}
          {children}
        </div>
      </details>
    </article>
  );
}

export function ForecastLine({ name, description, amount, action, statusLabel, statusClass, signaled, children }: {
  name: string;
  description: string;
  amount: bigint | null;
  action?: ReactNode;
  statusLabel?: string;
  statusClass?: string;
  signaled?: boolean;
  children: ReactNode;
}) {
  return <article className={`monthly-row monthly-forecast${signaled ? " is-signaled" : ""}`} aria-label={name}>
    {action ?? <span className="payment-symbol"><CalendarClock size={19} aria-hidden="true" /></span>}
    <details>
      <summary aria-label={`Detalhes de ${name}`}>
        <span className="monthly-identity">
          <strong role="heading" aria-level={3}>{name}</strong>
          <span>{description}</span>
        </span>
        <span className="monthly-amount">
          <strong>{amount === null ? "A conferir" : formatMoney(amount)}</strong>
          {statusLabel ? <span className={`status ${statusClass ?? ""}`}>{statusLabel}</span> : null}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div className="monthly-details">{children}</div>
    </details>
  </article>;
}

export function CardForecast({ detail, month, signals }: {
  detail: MonthlyCardDetail;
  month: string;
  signals?: CardPaymentSignals;
}) {
  const amount = detail.previewCents ?? detail.forecastCents;
  const signal = detail.cardId !== null && detail.apiConnected
    ? signals?.get(`${detail.cardId}:${month}`) : undefined;
  const action = detail.cardId !== null && detail.apiConnected ? (
    <QuickPayment
      name={detail.cardName}
      amount={amount !== null ? formatMoney(amount) : undefined}
      command={{ intent: signal ? "unmark-signal" : "mark-signal", kind: "card-signal", cardId: detail.cardId, month }}
    />
  ) : undefined;
  return (
    <ForecastLine name={detail.cardName}
      description={detail.needsReview ? "Cartão · A conferir" : detail.previewCents !== null ? "Fatura em formação" : "Cartão · Previsão"}
      amount={amount}
      action={action}
      signaled={Boolean(signal)}
      statusLabel={signal ? "Aguardando API" : undefined}
      statusClass={signal ? "status-pending-api" : undefined}>
      {signal && <p className="field-note">Pagamento sinalizado em {dateLabel(signal.markedOn)}. A confirmação exata entra quando a API retornar o pagamento.</p>}
      <CardItems detail={detail} month={month} cardId={detail.cardId} />
      <p className="field-note">Os lançamentos disponíveis podem mudar até o fechamento da fatura.</p>
    </ForecastLine>
  );
}
