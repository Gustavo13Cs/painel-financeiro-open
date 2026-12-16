import { randomUUID } from "node:crypto";
import { ChevronDown, Plus, ReceiptText } from "lucide-react";
import type { QuickReceipts } from "@/server/composition";
import { PaymentCheck } from "./payment-check";
import { formatMoney } from "@/shared/money/money";
import type { BillView } from "@/modules/bills/application/bills-service";
import { EditBillForm, PaymentForm } from "./finance-forms";

const labels = {
  unpaid: "Em aberto",
  partial: "Parcialmente paga",
  paid: "Paga",
};
const categories: Record<string, string> = {
  moradia: "Moradia", alimentacao: "Alimentação", transporte: "Transporte", saude: "Saúde",
  educacao: "Educação", lazer: "Lazer", outros: "Outros",
};
function dateLabel(date: string) {
  return date.split("-").reverse().join("/");
}
function decimal(cents: bigint) {
  return `${cents / 100n},${(cents % 100n).toString().padStart(2, "0")}`;
}

export function BillsList({
  bills,
  today,
  receipts,
}: {
  bills: BillView[];
  today: string;
  receipts: QuickReceipts;
}) {
  if (!bills.length)
    return (
      <div className="empty-state">
        <span className="empty-icon" aria-hidden="true">
          <ReceiptText size={24} />
        </span>
        <h3>Nenhuma conta neste mês</h3>
        <p>Cadastre a primeira conta para acompanhar os vencimentos.</p>
      </div>
    );
  return (
    <div className="bills-list">
      <div className="bills-table-head" aria-hidden="true">
        <span>Conta</span>
        <span>Previsto</span>
        <span>Pago</span>
        <span>Em aberto</span>
        <span>Situação</span>
      </div>
      {bills.map((bill) => <BillRow key={bill.id} bill={bill} today={today} receipts={receipts} />)}
    </div>
  );
}

function BillRow({ bill, today, receipts }: { bill: BillView; today: string; receipts: QuickReceipts }) {
  return (
    <article
      className="bill-row"
      aria-label={bill.description}
    >
      <div className="bill-description">
        <PaymentCheck item={bill} receipts={receipts} />
        <div className="bill-identity">
          <h3>{bill.description}</h3>
          {bill.purchase ? (
            <p>Compra em <time dateTime={bill.purchase.purchaseDate}>{dateLabel(bill.purchase.purchaseDate)}</time>
              {bill.purchase.payee ? <> · Para {bill.purchase.payee}</> : null}
            </p>
          ) : null}
          <p>
            <span className="bill-category-name">{categories[bill.categoryId] ?? "Outros"}</span>
            <span aria-hidden="true"> · </span>
            Vence em{" "}
            <time dateTime={bill.dueDate}>{dateLabel(bill.dueDate)}</time>
          </p>
        </div>
      </div>
      <div className="bill-value">
        <span>Previsto</span>
        <strong>{formatMoney(bill.amountCents)}</strong>
      </div>
      <div className="bill-value">
        <span>Pago</span>
        <strong>{formatMoney(bill.paidCents)}</strong>
      </div>
      <div className="bill-value">
        <span>Em aberto</span>
        <strong>{formatMoney(bill.remainingCents)}</strong>
      </div>
      <div className="bill-status">
        <span
          className={`status status-${bill.paymentStatus}${bill.overdue ? " status-overdue" : ""}`}
        >
          <span className="status-dot" aria-hidden="true" />
          {labels[bill.paymentStatus]}
          {bill.overdue ? " · Vencida" : ""}
        </span>
      </div>
      <BillActions bill={bill} today={today} />
    </article>
  );
}

export function BillActions({ bill, today }: { bill: BillView; today: string }) {
  return <>
    {bill.remainingCents > 0n && (
      <details className="payment-details">
        <summary>
          <Plus size={16} aria-hidden="true" />
          <span>Registrar pagamento</span>
          <ChevronDown
            size={16}
            className="payment-chevron"
            aria-hidden="true"
          />
        </summary>
        <PaymentForm
          billId={bill.id}
          defaultAmount={decimal(bill.remainingCents)}
          today={today}
          operationKey={randomUUID()}
        />
      </details>
    )}
    <details className="payment-details">
      <summary>
        <span>Editar ou gerenciar conta</span>
        <ChevronDown
          size={16}
          className="payment-chevron"
          aria-hidden="true"
        />
      </summary>
      <EditBillForm
        bill={{
          id: bill.id,
          description: bill.description,
          categoryId: bill.categoryId,
          defaultAmount: decimal(bill.amountCents),
          dueDate: bill.dueDate,
          purchase: bill.purchase,
          today,
          hasPayments: bill.paidCents > 0n,
        }}
      />
    </details>
  </>;
}
