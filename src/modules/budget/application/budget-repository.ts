import type { OwnerContext } from "@/shared/auth/owner-context";

export type AddIncomeInput = {
  description: string;
  amountCents: bigint;
  month: string;
  idempotencyKey?: string;
};

export type BudgetMonth = {
  incomeCents: bigint;
  expenses: { categoryId: string; amountCents: bigint }[];
};

export interface BudgetRepository {
  addIncome(context: OwnerContext, income: AddIncomeInput): Promise<void>;
  getMonth(context: OwnerContext, month: string): Promise<BudgetMonth>;
}
