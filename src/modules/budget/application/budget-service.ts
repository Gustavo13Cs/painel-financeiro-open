import "server-only";

import { z } from "zod";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { calculateMonthlySummary, type MonthlySummary } from "../domain/monthly-summary";
import type { AddIncomeInput, BudgetRepository } from "./budget-repository";

export type { AddIncomeInput } from "./budget-repository";

const idempotencyKeySchema = z.uuid();

export class BudgetService {
  constructor(private readonly repository: BudgetRepository) {}

  async addIncome(context: OwnerContext, input: AddIncomeInput): Promise<void> {
    const { amountCents, idempotencyKey } = input;
    const description = input.description.trim();
    if (!description || description.includes("\0")) {
      throw new DomainError("invalid_description", "Informe uma descrição válida para a receita.");
    }
    if (amountCents <= 0n || amountCents > MAX_CENTS) {
      throw new DomainError("invalid_money", "Informe um valor positivo para a receita dentro do limite permitido.");
    }
    if (idempotencyKey !== undefined && !idempotencyKeySchema.safeParse(idempotencyKey).success) {
      throw new DomainError("invalid_income_key", "Identificador de cadastro de receita inválido.");
    }

    const month = parseYearMonth(input.month);
    await this.repository.addIncome(context, { description, amountCents, month, idempotencyKey });
  }

  async getMonth(context: OwnerContext, month: string): Promise<MonthlySummary> {
    const { incomeCents, expenses } = await this.repository.getMonth(context, parseYearMonth(month));
    return calculateMonthlySummary({ incomeCents, expenses, plans: [] });
  }
}
