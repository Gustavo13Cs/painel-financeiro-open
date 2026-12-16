import "server-only";

import { and, eq, gte, lt, sql } from "drizzle-orm";

import type { Database } from "@/server/db/client";
import { bills, budgetIncomes } from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import type { AddIncomeInput, BudgetMonth, BudgetRepository } from "../application/budget-repository";

export class PgBudgetRepository implements BudgetRepository {
  constructor(private readonly database: Database) {}

  async addIncome(context: OwnerContext, income: AddIncomeInput): Promise<void> {
    const { ownerId } = context;
    const { description, amountCents, idempotencyKey } = income;
    const monthStart = `${income.month}-01`;
    const values = { ownerId, description, amountCents, monthStart, idempotencyKey };
    if (idempotencyKey === undefined) {
      await this.database.insert(budgetIncomes).values(values);
      return;
    }

    await this.database.transaction(async (transaction) => {
      const [inserted] = await transaction.insert(budgetIncomes).values(values)
        .onConflictDoNothing({ target: [budgetIncomes.ownerId, budgetIncomes.idempotencyKey] })
        .returning({ id: budgetIncomes.id });
      if (inserted) return;

      const [previous] = await transaction.select({
        description: budgetIncomes.description,
        amountCents: budgetIncomes.amountCents,
        monthStart: budgetIncomes.monthStart,
      }).from(budgetIncomes).where(and(
        eq(budgetIncomes.ownerId, ownerId),
        eq(budgetIncomes.idempotencyKey, idempotencyKey),
      ));

      if (!previous || previous.description !== description
        || previous.amountCents !== amountCents || previous.monthStart !== monthStart) {
        throw new DomainError("income_idempotency_conflict", "Este identificador já foi usado no cadastro de outra receita.");
      }
    }, { isolationLevel: "read committed" });
  }

  async getMonth(context: OwnerContext, month: string): Promise<BudgetMonth> {
    const monthStart = `${month}-01`;
    const monthEnd = sql<string>`(${monthStart}::date + interval '1 month')::date`;

    return this.database.transaction(async (transaction) => {
      const [income] = await transaction.select({
        amountCents: sql<bigint>`coalesce(sum(${budgetIncomes.amountCents}), 0)`.mapWith(BigInt),
      }).from(budgetIncomes).where(and(
        eq(budgetIncomes.ownerId, context.ownerId),
        eq(budgetIncomes.monthStart, monthStart),
      ));

      const expenses = await transaction.select({
        categoryId: bills.categoryId,
        amountCents: sql<bigint>`sum(${bills.amountCents})`.mapWith(BigInt),
      }).from(bills).where(and(
        eq(bills.ownerId, context.ownerId),
        gte(bills.dueDate, monthStart),
        lt(bills.dueDate, monthEnd),
      )).groupBy(bills.categoryId);

      return { incomeCents: income?.amountCents ?? 0n, expenses };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }
}
