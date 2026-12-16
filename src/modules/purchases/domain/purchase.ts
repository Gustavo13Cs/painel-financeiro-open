export const CATEGORY_LABELS = {
  moradia: "Moradia", alimentacao: "Alimentação", transporte: "Transporte", saude: "Saúde",
  educacao: "Educação", lazer: "Lazer", outros: "Outros", "sem-categoria": "Sem categoria",
} as const;
export type ExpenseCategory = keyof typeof CATEGORY_LABELS;
export const EXPENSE_PLAN_KEYS = ["cartao", "agua", "luz", "internet", "doacoes", "tv", "outros", "parcela-veiculo", "adicionais"] as const;
export type ExpensePlanKey = (typeof EXPENSE_PLAN_KEYS)[number];
export type PurchaseKind = "purchase" | "refund" | "payment" | "unknown";
export type PurchaseStatus = "POSTED" | "PENDING";
export type PurchaseResponsibilityDecision = "own" | "third-party" | "inherit";
export type PurchaseResponsibilityView = {
  decision: PurchaseResponsibilityDecision; basis: "purchase" | "plan" | "subscription" | "none"; label: string | null;
  thirdPartyCents: bigint; personalCents: bigint | null; needsReview: boolean;
  revision: number; fingerprint: string; planId: string | null;
};
export type PurchaseBankObservation = {
  /** Original merchant name, independent of a reconciled manual presentation. */
  description?: string | null;
  amountCents: bigint | null; month: string | null; billId: string | null; currency: string;
  status: PurchaseStatus; kind: PurchaseKind; current: boolean;
  /** Original bank date; a linked manual purchase may have a different presentation date. */
  purchaseDate?: string | null;
};
export type CardResponsibilityTotal = {
  cardId: string; month: string; grossCents: bigint; thirdPartyCents: bigint; personalCents: bigint | null;
  needsReview: boolean; transactionIds: string[];
};
export type PurchaseView = {
  id: string; origin: "api" | "manual";
  sourceId: string | null; accountId: string | null; observedVersion: number | null;
  cardId: string | null; cardName: string; description: string;
  purchaseDate: string | null; transactionDate: string | null; month: string | null;
  monthBasis: "official" | "manual" | "forecast" | "unknown";
  amountCents: bigint | null; reportedAmount: string | null; roundedToCents: boolean;
  status: PurchaseStatus; kind: PurchaseKind; categoryId: string; providerCategory: string | null;
  apiBillId: string | null; invoiceId: string | null;
  installmentNumber: number | null; totalInstallments: number | null;
  current: boolean; hasOverride: boolean; revision: number; linkedManualId: string | null; needsReview: boolean;
  adjustment?: { categoryId: string | null; amountCents: bigint | null; month: string | null;
    status: PurchaseStatus | null; kind: PurchaseKind | null; active: boolean } | null;
  /** Original API values remain separate from field overrides and personal attribution. */
  bankObservation?: PurchaseBankObservation;
  responsibility?: PurchaseResponsibilityView;
};
export type DirectExpenseView = {
  billId: string; description: string; month: string; categoryId: string; amountCents: bigint;
  planKey: string | null; confirmed: boolean; revision: number; linkedToInvoice: boolean;
};
export type BudgetTarget = { key: string; amountCents: bigint; revision: number; active: boolean };
export type Coverage = { key: string; confirmed: boolean; fingerprint: string; revision: number };
export type SpendingInvoiceTotal = {
  id: string; cardId: string; month: string; amountCents: bigint;
  current: boolean; needsReview: boolean; apiBillId: string | null; manualAmountCents: bigint | null;
};
export type SpendingWorkspace = {
  month: string; purchases: PurchaseView[]; directExpenses: DirectExpenseView[];
  /** All API rows from the same snapshot, including those whose local month differs from the bank cycle. */
  bankPurchases?: PurchaseView[];
  targets: BudgetTarget[]; coverage: Coverage[]; notices: string[];
  /** Authoritative hashes read with the same database state; coverage itself is excluded. */
  fingerprints?: Record<string, string>;
  invoiceTotals?: SpendingInvoiceTotal[];
  /** Available API composition only; never a claim that the whole invoice was returned. */
  cardResponsibilities?: CardResponsibilityTotal[];
  planningCells?: { key: string; month: string; kind: "income" | "expense"; amountCents: bigint; state: "synced" | "pending" | "conflict" }[];
};
