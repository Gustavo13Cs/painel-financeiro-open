import { parseLocalDate } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

export type BillPurchase = {
  purchaseDate: string;
  payee: string | null;
};

export function assertPurchaseDueDate(purchaseDate: string, dueDate: string): void {
  if (purchaseDate > dueDate) {
    throw new DomainError("purchase_after_due_date", "O vencimento não pode ser anterior à data da compra.");
  }
}

export function normalizeBillPurchase(purchase: BillPurchase, dueDate: string, today: string): BillPurchase {
  const purchaseDate = parseLocalDate(purchase.purchaseDate);
  assertPurchaseDueDate(purchaseDate, dueDate);
  if (purchaseDate > today) {
    throw new DomainError("purchase_date_in_future", "A data da compra não pode ser futura.");
  }
  const { payee } = purchase;
  if (payee !== null && (typeof payee !== "string" || payee.trim().length > 100 || /\p{Cc}/u.test(payee))) {
    throw new DomainError("invalid_bill_payee", "Informe um destinatário válido com até 100 caracteres.");
  }
  return { purchaseDate, payee: payee?.trim() || null };
}

export type BillStatus = {
  paymentStatus: "unpaid" | "partial" | "paid";
  overdue: boolean;
  remainingCents: bigint;
};

type BillAmounts = {
  amountCents: bigint;
  paidCents: bigint;
  dueDate: string;
};

function remainingBalance(amountCents: bigint, paidCents: bigint): bigint {
  if (paidCents < 0n || paidCents > amountCents) {
    throw new DomainError("invalid_bill_balance", "O saldo da conta é inválido.");
  }

  return amountCents - paidCents;
}

export function getBillStatus(
  { amountCents, paidCents, dueDate }: BillAmounts,
  today: string,
): BillStatus {
  const remainingCents = remainingBalance(amountCents, paidCents);
  const due = parseLocalDate(dueDate);
  const currentDate = parseLocalDate(today);
  const paymentStatus = remainingCents === 0n ? "paid" : paidCents > 0n ? "partial" : "unpaid";

  return { paymentStatus, overdue: remainingCents > 0n && due < currentDate, remainingCents };
}

export function assertPaymentAllowed(
  amountCents: bigint,
  paidCents: bigint,
  paymentCents: bigint,
): void {
  if (paymentCents <= 0n) {
    throw new DomainError("invalid_payment_amount", "Informe um valor de pagamento maior que zero.");
  }

  if (paymentCents > remainingBalance(amountCents, paidCents)) {
    throw new DomainError("payment_exceeds_balance", "O pagamento ultrapassa o saldo da conta.");
  }
}
