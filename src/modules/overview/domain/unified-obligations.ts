import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import type { OverviewPlannedRow } from "./month-overview";

type BillIdentity = { id: string; dueDate: string; amountCents: bigint };
export type ObligationPlanLink = { billId: string; planKey: string | null; linkedToInvoice: boolean };
export type UnifiedObligation<TBill extends BillIdentity> = {
  key: string;
  planning: OverviewPlannedRow | null;
  bills: TBill[];
  unassignedForecastCents: bigint;
  needsReview: boolean;
};

/** Display grouping only. The monthly projection and payment records remain authoritative. */
export function unifyObligations<TBill extends BillIdentity>(input: {
  month: string;
  plannedRows: readonly OverviewPlannedRow[];
  bills: readonly TBill[];
  billPlanLinks: readonly ObligationPlanLink[];
}): UnifiedObligation<TBill>[] {
  const month = parseYearMonth(input.month);
  const plans = new Map<string, OverviewPlannedRow>();
  const billIds = new Set<string>();
  const invalid = () => { throw new DomainError("unified_obligations_invalid", "Não foi possível conferir as contas e previsões deste mês."); };
  for (const row of input.plannedRows) {
    // Payable rows are the same Bills already present in input.bills.
    if (row.payable || row.key === "cartao") continue;
    if (plans.has(row.key)) invalid();
    plans.set(row.key, row);
  }
  for (const bill of input.bills) {
    if (!bill.id || billIds.has(bill.id)) invalid();
    billIds.add(bill.id);
    parseLocalDate(bill.dueDate);
  }
  const links = new Map<string, ObligationPlanLink[]>();
  for (const link of input.billPlanLinks) {
    const previous = links.get(link.billId) ?? [];
    previous.push(link);
    links.set(link.billId, previous);
  }
  const grouped = new Map<string, UnifiedObligation<TBill>>();
  const result: UnifiedObligation<TBill>[] = [];
  for (const bill of input.bills) {
    const candidates = links.get(bill.id) ?? [];
    const keys = new Set(candidates.map(link => link.linkedToInvoice ? null : link.planKey));
    const planKey = keys.size === 1 ? [...keys][0] : null;
    const planning = month >= "2027-01" && bill.dueDate.slice(0, 7) === month && planKey !== null && planKey !== undefined
      ? plans.get(planKey) : undefined;
    if (!planning) {
      result.push({ key: `bill:${bill.id}`, planning: null, bills: [bill], unassignedForecastCents: 0n,
        needsReview: keys.size > 1 });
      continue;
    }
    let group = grouped.get(planning.key);
    if (!group) {
      group = { key: `planning:${planning.key}`, planning, bills: [], unassignedForecastCents: 0n, needsReview: false };
      grouped.set(planning.key, group);
      result.push(group);
    }
    group.bills.push(bill);
  }
  for (const planning of plans.values()) {
    let group = grouped.get(planning.key);
    if (!group) {
      group = { key: `planning:${planning.key}`, planning, bills: [], unassignedForecastCents: planning.amountCents, needsReview: false };
      result.push(group);
    } else {
      const known = group.bills.reduce((sum, bill) => sum + bill.amountCents, 0n);
      group.unassignedForecastCents = planning.amountCents > known ? planning.amountCents - known : 0n;
    }
  }
  return result;
}
