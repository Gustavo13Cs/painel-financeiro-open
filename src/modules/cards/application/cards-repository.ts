import type { OwnerContext } from "@/shared/auth/owner-context";

export type CardRecord = {
  id: string; name: string; closingDay: number | null; dueDay: number | null;
  sourceId: string | null; accountId: string | null; revision: number;
};
export type CardInvoiceView = {
  id: string; cardId: string; cardName: string; month: string; amountCents: bigint;
  apiAmountCents: bigint | null; manualAmountCents: bigint | null;
  dueDate: string; closingDate: string | null; apiBillId: string | null; revision: number;
  paidCents: bigint; remainingCents: bigint; overpaidCents: bigint;
  paymentStatus: "unpaid" | "partial" | "paid" | "no-debt" | "review" | "unconfirmed";
  overdue: boolean; current: boolean; needsReview: boolean; linkedBillId: string | null;
  quickPaymentBlocked?: boolean;
  apiConnected?: boolean;
  paymentCheckedOn?: string | null; paymentCheckRevision?: number; canConfirmUnpaid?: boolean;
  paymentOrigin?: "manual" | "api" | "mixed" | null; lastPaidOn?: string | null;
};
export type BankPaymentView = {
  sourceId: string; accountId: string; paymentId: string; reportingBillId: string;
  invoiceId: string | null; cardId: string | null; cardName: string;
  amountCents: bigint; paidOn: string; state: "recognized" | "matched_manual" | "review" | "ignored";
  observedAmountCents?: bigint | null; observedPaidOn?: string | null;
  manualOperationKey: string | null; manualDecision: boolean; revision: number;
  eligibleInvoices: { id: string; month: string; amountCents: bigint; dueDate: string }[];
  manualReceipts: { operationKey: string; invoiceId: string; amountCents: bigint; paidOn: string }[];
};
export type ResolveBankPaymentInput = {
  sourceId: string; accountId: string; paymentId: string; revision: number;
  invoiceId: string | null; decision: "recognize" | "ignore" | "match_manual"; manualOperationKey?: string | null;
};
export type CardsWorkspace = {
  cards: CardRecord[]; invoices: CardInvoiceView[];
  coverage: { confirmed: boolean; cardIds: string[]; revision: number };
  linkedBillIds: string[]; notices: string[];
  bankPayments?: BankPaymentView[];
};
export type CreateCardInput = {
  name: string; closingDay?: number | null; dueDay?: number | null; idempotencyKey: string;
};
export type UpdateCardInput = Omit<CreateCardInput, "idempotencyKey"> & { cardId: string; revision: number };
export type CreateManualInvoiceInput = {
  cardId: string; month: string; amountCents: bigint; dueDate: string;
  closingDate?: string | null; idempotencyKey: string;
};
export type InvoiceOverrideInput = { invoiceId: string; amountCents: bigint | null; revision: number };
export type LinkOfficialInput = { invoiceId: string; billId: string; revision: number };
export type CardPaymentInput = { invoiceId: string; amountCents: bigint; paidOn: string; idempotencyKey: string; quick?: true };
export type UndoCardPaymentInput = Pick<CardPaymentInput, "invoiceId" | "idempotencyKey">;
export type ReconcileCardBillInput = { invoiceId: string; billId: string; confirmed: true };
export type ConfirmCardCoverageInput = { month: string; confirmed: boolean; revision: number };

export interface CardsRepository {
  createCard(context: OwnerContext, input: CreateCardInput): Promise<CardRecord>;
  updateCard(context: OwnerContext, input: UpdateCardInput): Promise<void>;
  createManualInvoice(context: OwnerContext, input: CreateManualInvoiceInput): Promise<{ id: string }>;
  setInvoiceOverride(context: OwnerContext, input: InvoiceOverrideInput): Promise<void>;
  linkOfficial(context: OwnerContext, input: LinkOfficialInput): Promise<void>;
  pay(context: OwnerContext, input: CardPaymentInput): Promise<void>;
  undoQuickPayment(context: OwnerContext, input: UndoCardPaymentInput): Promise<void>;
  reconcileBill(context: OwnerContext, input: ReconcileCardBillInput): Promise<void>;
  confirmCoverage(context: OwnerContext, input: ConfirmCardCoverageInput): Promise<void>;
  confirmUnpaid(context: OwnerContext, input: { invoiceId: string; revision: number; checkRevision: number; confirmedOn: string; confirmed: true }): Promise<void>;
  synchronizeObserved(context: OwnerContext, sourceIds: readonly string[]): Promise<void>;
  synchronizePayments(context: OwnerContext, sourceIds: readonly string[]): Promise<void>;
  resolveBankPayment(context: OwnerContext, input: ResolveBankPaymentInput): Promise<void>;
  workspace(context: OwnerContext, month: string, today: string): Promise<CardsWorkspace>;
}

export type CardRepository = CardsRepository;
