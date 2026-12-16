import type { OwnerContext } from "@/shared/auth/owner-context";
import type { BillPurchase } from "../domain/bill";

export const BILL_PLAN_KEYS = [
  "agua", "luz", "internet", "doacoes", "tv", "outros", "parcela-veiculo",
] as const;
export type BillPlanKey = (typeof BILL_PLAN_KEYS)[number];

export type CreateBillInput = {
  description: string;
  categoryId: string;
  amountCents: bigint;
  dueDate: string;
  purchase?: BillPurchase;
  idempotencyKey?: string;
  planKey?: BillPlanKey;
};

export type UpdateBillInput = {
  billId: string;
  description: string;
  categoryId: string;
  amountCents: bigint;
  dueDate: string;
  purchase?: BillPurchase;
  planKey?: BillPlanKey | null;
  applyToFutureSeries?: boolean;
};

export type DeleteBillInput = {
  billId: string;
  applyToFutureSeries?: boolean;
};

export type PayBillInput = {
  billId: string;
  amountCents: bigint;
  paidOn: string;
  idempotencyKey: string;
  quick?: true;
};
export type PayForecastInput = {
  planKey: BillPlanKey;
  month: string;
  amountCents: bigint;
  paidOn: string;
  idempotencyKey: string;
};
export type UndoBillPaymentInput = Pick<PayBillInput, "billId" | "idempotencyKey">;

export type BillRecord = Omit<CreateBillInput, "idempotencyKey" | "planKey"> & { id: string; paidCents: bigint };

export interface BillsRepository {
  createBill(context: OwnerContext, bill: CreateBillInput): Promise<void>;
  createBills(context: OwnerContext, bills: readonly CreateBillInput[]): Promise<void>;
  listBills(context: OwnerContext, month: string, today: string): Promise<BillRecord[]>;
  payBill(context: OwnerContext, payment: PayBillInput): Promise<void>;
  payForecast?(context: OwnerContext, input: PayForecastInput): Promise<{ billId: string }>;
  undoQuickPayment?(context: OwnerContext, input: UndoBillPaymentInput): Promise<void>;
  updateBill?(context: OwnerContext, input: UpdateBillInput): Promise<void>;
  deleteBill?(context: OwnerContext, input: DeleteBillInput): Promise<void>;
}
