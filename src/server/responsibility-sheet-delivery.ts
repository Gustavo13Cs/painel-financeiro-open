import "server-only";

import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { shiftInstallmentMonth } from "@/modules/installments/domain/installment-plan";
import { getInstallmentsRepository } from "./installments-composition";
import { ensureSheetSources } from "./sheets-composition";
import { syncOverviewToSheets } from "./overview-composition";

/** Delivery follows the committed local decision; a provider failure must never undo that decision. */
export async function deliverResponsibilityToSheets(owner: OwnerContext, month?: string, planId?: string): Promise<boolean> {
  try {
    const today = todayInSaoPaulo();
    const selected = month === undefined ? undefined : parseYearMonth(month);
    if (selected === undefined && planId === undefined) return false;
    let fromYear = Number(selected?.slice(0, 4)), throughYear = fromYear;
    if (planId !== undefined) {
      const workspace = await (await getInstallmentsRepository(owner)).workspace(owner, selected ?? today.slice(0, 7), today);
      const plan = workspace.plans.find(row => row.id === planId);
      if (!plan) return true;
      const anchorYear = Number(plan.anchorMonth.slice(0, 4));
      const last = plan.effectiveLastMonth ?? shiftInstallmentMonth(plan.anchorMonth, plan.totalInstallments - plan.anchorNumber)!;
      fromYear = Math.min(anchorYear,Number(last.slice(0,4)));
      throughYear = Math.max(anchorYear,Number(last.slice(0,4)));
    }
    if (throughYear < 2027) return false;
    const sources = (await ensureSheetSources(owner)).filter(source => source.year >= Math.max(fromYear, 2027) && source.year <= throughYear);
    if (sources.length === 0) return true;
    let pending = false;
    for (const source of sources) {
      const result = await syncOverviewToSheets(owner, source.id, today, planId === undefined ? selected : undefined);
      pending ||= result.deferred.length > 0;
    }
    return pending;
  } catch {
    return true;
  }
}
