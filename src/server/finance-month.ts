import "server-only";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { financeMonthAfterSettlement } from "@/modules/overview/domain/finance-month";
import { getMonthOverview } from "./overview-composition";

/** Explicit history always wins; automatic selection reads only local records. */
export async function resolveFinanceMonth(context: OwnerContext, selected: string | undefined, today: string): Promise<string> {
  if (selected !== undefined) return parseYearMonth(selected);
  const month = parseLocalDate(today).slice(0, 7);
  const overview = await getMonthOverview(context, month, today, false);
  return financeMonthAfterSettlement({ month, bills: overview.bills,
    cards: overview.cardsWorkspace, planning: overview, planningLinks: overview.billPlanLinks });
}
