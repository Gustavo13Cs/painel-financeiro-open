import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import { financeMonthSettings, sheetSources, sheetPlanCells } from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";

export const MONTH_SETTING_KEYS = ["cartao", "agua", "luz", "internet", "doacoes", "tv", "outros", "parcela-veiculo", "other-cards"] as const;
export type MonthSetting = { key: string; amountCents: bigint; revision: number; active: boolean; description?: string | null };

export function normalizeMonthSettingDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new DomainError("invalid_month_setting_description", "Use uma descrição de até 500 caracteres.");
  const description = value.replace(/\r\n?/gu, "\n");
  if (description.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(description)) {
    throw new DomainError("invalid_month_setting_description", "Use uma descrição de até 500 caracteres, sem caracteres de controle.");
  }
  return description.trim() || null;
}

export class PgMonthSettings {
  constructor(private readonly database: Database) {}

  async list(context: OwnerContext, month: string): Promise<MonthSetting[]> {
    return this.database.select({ key: financeMonthSettings.key, amountCents: financeMonthSettings.amountCents,
      revision: financeMonthSettings.revision, active: financeMonthSettings.active, description: financeMonthSettings.description }).from(financeMonthSettings)
      .where(and(eq(financeMonthSettings.ownerId, context.ownerId), eq(financeMonthSettings.monthStart, `${parseYearMonth(month)}-01`)));
  }

  async save(context: OwnerContext, input: { month: string; key: string; amountCents: bigint; revision: number; active: boolean; description?: string | null }) {
    const month = parseYearMonth(input.month);
    if (month < "2027-01" || !MONTH_SETTING_KEYS.some(key => key === input.key)
      || input.amountCents < 0n || input.amountCents > MAX_SHEET_WRITE_CENTS || !Number.isSafeInteger(input.revision) || input.revision < 0) {
      throw new DomainError("invalid_month_setting", "Confira o mês e o valor do ajuste.");
    }
    const description = input.active && input.description !== undefined ? normalizeMonthSettingDescription(input.description) : undefined;
    const values = { ownerId: context.ownerId, monthStart: `${month}-01`, key: input.key, amountCents: input.amountCents, active: input.active };
    await this.database.transaction(async transaction => {
      // Serialize the short local save with source lease acquisition. While a remote
      // write holds a lease, its guarded target cannot be superseded by another save.
      const [source] = await transaction.select({ busy: sql<boolean>`${sheetSources.leaseUntil} > clock_timestamp()` })
        .from(sheetSources).where(and(eq(sheetSources.ownerId, context.ownerId), eq(sheetSources.year, Number(month.slice(0, 4)))))
        .for("update");
      if (source?.busy) throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde alguns segundos e tente salvar novamente.");
      const [pending] = await transaction.select({ state: sheetPlanCells.state }).from(sheetPlanCells).where(and(
        eq(sheetPlanCells.ownerId, context.ownerId), eq(sheetPlanCells.monthStart, values.monthStart),
        eq(sheetPlanCells.key, input.key === "other-cards" ? "cartao" : input.key),
        sql`${sheetPlanCells.state} <> 'synced'`,
      ));
      if (pending) throw new DomainError("sheet_adjustment_pending", "Há uma alteração pendente ou em conflito nesta linha. Confira Planejamento antes de aplicar outro ajuste.");
      const changed = input.revision === 0
      ? await transaction.insert(financeMonthSettings).values({ ...values, description: description ?? null }).onConflictDoNothing().returning({ revision: financeMonthSettings.revision })
      : await transaction.update(financeMonthSettings).set({ amountCents: input.amountCents, active: input.active,
        description, updatedAt: sql`clock_timestamp()`, revision: sql`${financeMonthSettings.revision} + 1` }).where(and(
        eq(financeMonthSettings.ownerId, context.ownerId), eq(financeMonthSettings.monthStart, values.monthStart),
        eq(financeMonthSettings.key, input.key), eq(financeMonthSettings.revision, input.revision),
      )).returning({ revision: financeMonthSettings.revision });
      if (!changed.length) throw new DomainError("stale_month_setting", "Este ajuste mudou em outra tela. Atualize a página antes de salvar.");
    });
  }
}
