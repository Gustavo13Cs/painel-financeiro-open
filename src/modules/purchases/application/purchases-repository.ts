import type { OwnerContext } from "@/shared/auth/owner-context";
import type { PurchaseKind, PurchaseStatus, PurchaseResponsibilityDecision, PurchaseView, SpendingWorkspace } from "../domain/purchase";
export type { PurchaseView, DirectExpenseView, BudgetTarget, Coverage, SpendingWorkspace, SpendingInvoiceTotal, ExpenseCategory, PurchaseKind, PurchaseStatus } from "../domain/purchase";
export { CATEGORY_LABELS, EXPENSE_PLAN_KEYS } from "../domain/purchase";

export type ManualPurchaseInput = {
  cardId: string; description: string; amountCents: bigint; categoryId: string;
  purchaseDate: string; month: string; status: PurchaseStatus; kind: "purchase" | "refund";
};
export type CreateManualPurchaseInput = ManualPurchaseInput & { idempotencyKey: string };
export type EditManualPurchaseInput = ManualPurchaseInput & { id: string; revision: number };
export type PurchaseIdentifier = { sourceId: string; accountId: string; transactionId: string };
export type PurchaseAdjustmentInput = PurchaseIdentifier & {
  categoryId?: string | null; amountCents?: bigint | null; month?: string | null;
  status?: PurchaseStatus | null; kind?: PurchaseKind | null; revision: number; active: boolean;
};
export type LinkManualPurchaseInput = PurchaseIdentifier & { manualId: string; revision: number; confirmed: true };
export type BillExpenseDetailInput = { billId: string; planKey: string | null; categoryId: string; confirmed: boolean; revision: number };
export type ExpenseBudgetTargetInput = { month: string; key: string; amountCents: bigint; active: boolean; revision: number };
export type ExpenseCoverageInput = { month: string; key: string; confirmed: boolean; fingerprint: string; revision: number };
export type SetPurchaseResponsibilityInput = PurchaseIdentifier & {
  decision: PurchaseResponsibilityDecision; label: string | null; amountCents: bigint;
  revision: number; fingerprint: string;
};
export interface PurchasesRepository {
  workspace(context: OwnerContext, month: string): Promise<SpendingWorkspace>;
  createManual(context: OwnerContext, input: CreateManualPurchaseInput): Promise<{ id: string }>;
  editManual(context: OwnerContext, input: EditManualPurchaseInput): Promise<void>;
  setAdjustment(context: OwnerContext, input: PurchaseAdjustmentInput): Promise<void>;
  linkManual(context: OwnerContext, input: LinkManualPurchaseInput): Promise<void>;
  setBillDetail(context: OwnerContext, input: BillExpenseDetailInput): Promise<void>;
  setBudgetTarget(context: OwnerContext, input: ExpenseBudgetTargetInput): Promise<void>;
  setCoverage(context: OwnerContext, input: ExpenseCoverageInput): Promise<void>;
  setResponsibility(context: OwnerContext, input: SetPurchaseResponsibilityInput): Promise<void>;
  listBankPurchases(context: OwnerContext, month: string): Promise<PurchaseView[]>;
}
