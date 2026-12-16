import "server-only";

import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { calculateMonthOverview, type MonthOverview, type MonthOverviewInput } from "../domain/month-overview";

/** Implementations read owner-scoped local data; this query does not synchronize external providers. */
export interface MonthOverviewReader {
  loadMonth(context: OwnerContext, month: string): Promise<Omit<MonthOverviewInput, "month">>;
}

export class MonthOverviewService {
  constructor(private readonly reader: MonthOverviewReader) {}

  async getMonth(context: OwnerContext, month: string): Promise<MonthOverview> {
    const selected = parseYearMonth(month);
    const input = await this.reader.loadMonth(context, selected);
    return calculateMonthOverview({ ...input, month: selected });
  }
}
