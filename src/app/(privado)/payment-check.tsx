import { randomUUID } from "node:crypto";
import { Check, CircleHelp, Minus } from "lucide-react";
import type { BillView } from "@/modules/bills/application/bills-service";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import type { CardPaymentSignals, QuickReceipts } from "@/server/composition";
import { invoiceNeedsCheck } from "@/modules/overview/domain/monthly-payments";
import { formatMoney } from "@/shared/money/money";
import { QuickPayment } from "./quick-payment";

export function PaymentCheck({ item, receipts, signals }: {
  item: BillView | CardInvoiceView;
  receipts: QuickReceipts;
  signals?: CardPaymentSignals;
}) {
  const invoice = "cardName" in item;
  const kind = invoice ? "invoice" : "bill";
  const name = invoice ? item.cardName : item.description;
  if (item.paymentStatus === "no-debt") {
    return <span className="payment-symbol" title="Sem valor a pagar"><Minus size={20} aria-hidden="true" /></span>;
  }
  if (item.paymentStatus === "paid") {
    const receipt = receipts.get(`${kind}:${item.id}`);
    if (!receipt) return <span className="payment-check is-paid" aria-hidden="true"><span><Check size={16} strokeWidth={3} /></span></span>;
    return <QuickPayment name={name} amount={formatMoney(receipt.amountCents)}
      command={{ intent: "undo", kind, id: item.id, idempotencyKey: receipt.operationKey }} />;
  }
  if (invoice && item.apiConnected) {
    const marked = Boolean(signals?.get(`${item.cardId}:${item.month}`));
    const displayCents = item.remainingCents > 0n ? item.remainingCents : item.amountCents;
    return <QuickPayment name={name} amount={formatMoney(displayCents)}
      command={{ intent: marked ? "unmark-signal" : "mark-signal", kind: "card-signal", cardId: item.cardId, month: item.month }} />;
  }
  if (invoice && invoiceNeedsCheck(item)) {
    return <span className="payment-symbol" title="Confira esta fatura"><CircleHelp size={22} aria-hidden="true" /></span>;
  }
  return <QuickPayment name={name} amount={formatMoney(item.remainingCents)}
    command={{ intent: "pay", kind, id: item.id, amountCents: item.remainingCents, idempotencyKey: randomUUID() }} />;
}
