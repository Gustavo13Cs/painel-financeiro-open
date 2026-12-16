import { DomainError } from "@/shared/domain/domain-error";

type CategorizedAmount = {
  categoryId: string;
  amountCents: bigint;
};

type MonthlySummaryInput = {
  incomeCents: bigint;
  expenses: readonly CategorizedAmount[];
  plans: readonly CategorizedAmount[];
  hasIncompleteStatements?: boolean;
};

export type MonthlySummary = {
  incomeCents: bigint;
  committedCents: bigint;
  reserveCents: bigint;
  projectedExpenseCents: bigint;
  projectedSurplusCents: bigint;
  coverage: "complete" | "incomplete";
};

export function calculateMonthlySummary({
  incomeCents,
  expenses,
  plans,
  hasIncompleteStatements = false,
}: MonthlySummaryInput): MonthlySummary {
  const committedByCategory = new Map<string, bigint>();
  let committedCents = 0n;
  for (const { categoryId, amountCents } of expenses) {
    const previous = committedByCategory.get(categoryId) ?? 0n;
    committedByCategory.set(categoryId, previous + amountCents);
    committedCents += amountCents;
  }

  const plannedCategories = new Set<string>();
  let reserveCents = 0n;
  for (const { categoryId, amountCents } of plans) {
    if (plannedCategories.has(categoryId)) {
      throw new DomainError("duplicate_category_plan", "Informe um único plano por categoria.");
    }
    plannedCategories.add(categoryId);

    const uncommittedCents = amountCents - (committedByCategory.get(categoryId) ?? 0n);
    if (uncommittedCents > 0n) {
      reserveCents += uncommittedCents;
    }
  }

  const projectedExpenseCents = committedCents + reserveCents;
  return {
    incomeCents,
    committedCents,
    reserveCents,
    projectedExpenseCents,
    projectedSurplusCents: incomeCents - projectedExpenseCents,
    coverage: hasIncompleteStatements ? "incomplete" : "complete",
  };
}
