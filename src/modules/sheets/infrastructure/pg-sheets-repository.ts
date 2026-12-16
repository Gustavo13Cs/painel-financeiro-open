import "server-only";

import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import { googleSheetGrants, googleSheetOauthIntents, sheetPlanCells, sheetSources } from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { MAX_SHEET_WRITE_CENTS } from "../domain/sheet-plan";
import { validateSheetExtra, type SheetExtraInput, type SheetExtraReceipt } from "../domain/sheet-extra";
import type {
  EnsureSheetSourceInput, Fence, ReplaceSheetMonthCell, SheetGrant,
  SheetSource, SheetStoredCell, SheetsRepository,
} from "../application/sheets-repository";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

type ExtraRow = {
  id: string; sourceId: string; month: string; description: string;
  idempotencyKey: string; amountCents: string; targetCents: string;
};
const extraFields = sql`id, source_id as "sourceId", to_char(month_start, 'YYYY-MM') as month,
  operation_key as "idempotencyKey", description, amount_cents::text as "amountCents",
  target_cents::text as "targetCents"`;
function extraReceipt(row: ExtraRow): SheetExtraReceipt {
  return { ...row, amountCents: BigInt(row.amountCents), targetCents: BigInt(row.targetCents) };
}
function matchingExtra(receipt: SheetExtraReceipt, input: SheetExtraInput) {
  if (receipt.sourceId !== input.sourceId || receipt.month !== input.month
    || receipt.description !== input.description || receipt.amountCents !== input.amountCents) {
    fail("sheet_extra_idempotency_conflict");
  }
  return receipt;
}

const sourceFields = {
  id: sheetSources.id,
  spreadsheetId: sheetSources.spreadsheetId,
  year: sheetSources.year,
  sheetId: sheetSources.sheetId,
  tabTitle: sheetSources.tabTitle,
  label: sheetSources.label,
  lastSuccessfulSync: sheetSources.lastSuccessfulSync,
  lastAttempt: sheetSources.lastAttempt,
  lastError: sheetSources.lastError,
};
const cellFields = {
  sourceId: sheetPlanCells.sourceId,
  month: sql<string>`to_char(${sheetPlanCells.monthStart}, 'YYYY-MM')`,
  key: sheetPlanCells.key,
  label: sheetPlanCells.label,
  kind: sheetPlanCells.kind,
  categoryId: sheetPlanCells.categoryId,
  cell: sheetPlanCells.cell,
  amountCents: sheetPlanCells.amountCents,
  baseCents: sheetPlanCells.baseCents,
  remoteCents: sheetPlanCells.remoteCents,
  projectionBaselineCents: sheetPlanCells.projectionBaselineCents,
  projectionWrittenCents: sheetPlanCells.projectionWrittenCents,
  writable: sheetPlanCells.writable,
  state: sheetPlanCells.state,
  revision: sheetPlanCells.revision,
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validText = (value: string, max = 160) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0");
function fail(code: string): never {
  const messages: Record<string, string> = {
    sheet_sync_busy: "Uma sincronização já está em andamento. Aguarde alguns segundos e tente novamente.",
    sheet_fence_expired: "Esta tentativa perdeu a autorização de sincronização. Atualize a página e tente novamente.",
    sheet_revision_conflict: "Este valor mudou. Atualize a página antes de editar.",
    sheet_month_exists: "Este mês já foi ativado. Sincronize os valores existentes.",
    sheet_source_config_conflict: "A configuração desta fonte mudou. Revise a configuração privada antes de continuar.",
    sheet_invalid_grant_intent: "A autorização expirou ou foi cancelada. Inicie a conexão com o Google novamente.",
    sheet_extra_idempotency_conflict: "Esta entrada já foi enviada com outros dados. Atualize a página antes de registrar outra entrada.",
    sheet_extra_not_active: "Ative o mês deste planejamento antes de registrar uma entrada extra.",
    sheet_extra_conflict: "Revise o conflito em Ganhos Extras antes de registrar outra entrada.",
    sheet_cell_readonly: "Ganhos Extras contém fórmula ou validação. Edite esse valor no Google Sheets.",
    sheet_money_out_of_range: "O total de Ganhos Extras ultrapassa a precisão aceita pelo Google Sheets.",
    salary_range_stale: "O planejamento mudou. Cancele e reabra a edição para conferir os meses antes de salvar.",
    salary_amount_invalid: "Informe um salário a partir de zero, dentro do limite da planilha.",
  };
  throw new DomainError(code, messages[code] ?? "Não foi possível concluir a operação do planejamento.");
}

function salaryFilter(context: OwnerContext, sourceIds: string[], month: string) {
  if (parseYearMonth(month) < "2027-01" || !sourceIds.length || sourceIds.some(id => !uuid.test(id))) {
    fail("salary_range_stale");
  }
  return and(
    eq(sheetPlanCells.ownerId, context.ownerId), inArray(sheetPlanCells.sourceId, sourceIds),
    gte(sheetPlanCells.monthStart, `${month}-01`), eq(sheetPlanCells.key, "salario"), eq(sheetPlanCells.kind, "income"),
    sql`${sheetPlanCells.cell} = 'B' || (extract(month from ${sheetPlanCells.monthStart})::int + 1)::text`,
  );
}

async function readSalaryRange(database: Database | Transaction, filter: ReturnType<typeof salaryFilter>) {
  const rows = await database.select({
    sourceId: cellFields.sourceId, month: cellFields.month, revision: cellFields.revision,
    writable: cellFields.writable, state: cellFields.state,
  }).from(sheetPlanCells).where(filter).orderBy(asc(sheetPlanCells.monthStart));
  const editable = rows.filter(row => row.writable && row.state !== "conflict");
  return {
    first: editable[0],
    range: {
      fingerprint: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
      count: editable.length, lastMonth: editable.at(-1)?.month ?? "", skipped: rows.length - editable.length,
    },
  };
}

function validateCell(month: string, cell: ReplaceSheetMonthCell) {
  const baseline = cell.projectionBaselineCents ?? null, written = cell.projectionWrittenCents ?? null;
  const row = Number(month.slice(5)) + 1;
  if (!validText(cell.key, 128) || !validText(cell.label) || !validText(cell.categoryId, 128)
    || !new RegExp(`^[B-K]${row}$`).test(cell.cell)
    || !["income", "expense"].includes(cell.kind)
    || ((cell.cell.startsWith("B") || cell.cell.startsWith("C")) ? cell.kind !== "income" : cell.kind !== "expense")
    || typeof cell.writable !== "boolean" || !["synced", "pending", "conflict"].includes(cell.state)
    || [cell.amountCents, cell.baseCents, cell.remoteCents].some(amount => typeof amount !== "bigint" || amount < 0n || amount > MAX_CENTS)
    || (cell.state === "synced" && (cell.amountCents !== cell.baseCents || cell.amountCents !== cell.remoteCents))
    || ((baseline !== null || written !== null) && (cell.key !== "cartao" || typeof baseline !== "bigint" || typeof written !== "bigint"
      || baseline < 0n || written < 0n || baseline > MAX_CENTS || written > MAX_CENTS))) {
    fail("sheet_invalid_cells");
  }
}

function sameCell(previous: SheetStoredCell, next: ReplaceSheetMonthCell) {
  return previous.key === next.key && previous.label === next.label && previous.kind === next.kind
    && previous.categoryId === next.categoryId && previous.cell === next.cell
    && previous.amountCents === next.amountCents && previous.baseCents === next.baseCents
    && previous.remoteCents === next.remoteCents && previous.writable === next.writable && previous.state === next.state
    && (previous.projectionBaselineCents ?? null) === (next.projectionBaselineCents ?? null)
    && (previous.projectionWrittenCents ?? null) === (next.projectionWrittenCents ?? null);
}

export class PgSheetsRepository implements SheetsRepository {
  constructor(private readonly database: Database) {}

  async ensureSource(context: OwnerContext, input: EnsureSheetSourceInput): Promise<SheetSource> {
    if (!validText(input.spreadsheetId, 256) || !/^[A-Za-z0-9_-]+$/.test(input.spreadsheetId)
      || !Number.isInteger(input.year) || input.year < 1 || input.year > 9999
      || !Number.isInteger(input.sheetId) || input.sheetId < 0 || input.sheetId > 2_147_483_647
      || !validText(input.tabTitle, 256) || !validText(input.label)) fail("sheet_invalid_source");
    return this.database.transaction(async transaction => {
      const [inserted] = await transaction.insert(sheetSources).values({ ownerId: context.ownerId, ...input })
        .onConflictDoNothing().returning(sourceFields);
      if (inserted) return inserted;
      const previous = await transaction.select(sourceFields).from(sheetSources).where(and(
        eq(sheetSources.ownerId, context.ownerId),
        or(eq(sheetSources.year, input.year), eq(sheetSources.spreadsheetId, input.spreadsheetId)),
      ));
      const source = previous[0];
      if (previous.length !== 1 || !source || source.spreadsheetId !== input.spreadsheetId
        || source.year !== input.year || source.sheetId !== input.sheetId
        || source.tabTitle !== input.tabTitle || source.label !== input.label) fail("sheet_source_config_conflict");
      return source;
    }, { isolationLevel: "read committed" });
  }

  async listSources(context: OwnerContext): Promise<SheetSource[]> {
    return this.database.select(sourceFields).from(sheetSources)
      .where(eq(sheetSources.ownerId, context.ownerId)).orderBy(asc(sheetSources.year));
  }

  async getSource(context: OwnerContext, id: string): Promise<SheetSource | null> {
    if (!uuid.test(id)) return null;
    const [source] = await this.database.select(sourceFields).from(sheetSources)
      .where(and(eq(sheetSources.ownerId, context.ownerId), eq(sheetSources.id, id)));
    return source ?? null;
  }

  async getGrant(context: OwnerContext): Promise<SheetGrant | null> {
    const [grant] = await this.database.select({
      refreshTokenCipher: googleSheetGrants.refreshTokenCipher, scope: googleSheetGrants.scope,
    }).from(googleSheetGrants).where(eq(googleSheetGrants.ownerId, context.ownerId));
    return grant ?? null;
  }

  private async lockGrant(transaction: Transaction, context: OwnerContext) {
    // A stable owner lock also covers the absence of an intent/grant row.
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`sheets-grant:${context.ownerId}`}, 0))`);
  }

  async beginGrantIntent(context: OwnerContext, tokenHash: string, expiresAt: Date): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash) || !(expiresAt instanceof Date)
      || !Number.isFinite(expiresAt.getTime())) fail("sheet_invalid_grant_intent");
    await this.database.transaction(async transaction => {
      await this.lockGrant(transaction, context);
      const result = await transaction.execute(sql`select ${expiresAt.toISOString()}::timestamptz > clock_timestamp()
        and ${expiresAt.toISOString()}::timestamptz <= clock_timestamp() + interval '11 minutes' as valid`);
      if (result.rows[0]?.valid !== true) fail("sheet_invalid_grant_intent");
      await transaction.insert(googleSheetOauthIntents).values({ ownerId: context.ownerId, tokenHash, expiresAt })
        .onConflictDoUpdate({ target: googleSheetOauthIntents.ownerId, set: { tokenHash, expiresAt } });
    });
  }

  async saveGrant(context: OwnerContext, grant: SheetGrant, intentHash: string): Promise<void> {
    if (!validText(grant.refreshTokenCipher, 32_768) || !validText(grant.scope, 2048)) fail("sheet_invalid_grant");
    if (!/^[a-f0-9]{64}$/.test(intentHash)) fail("sheet_invalid_grant_intent");
    await this.database.transaction(async transaction => {
      await this.lockGrant(transaction, context);
      const [intent] = await transaction.select({ ownerId: googleSheetOauthIntents.ownerId }).from(googleSheetOauthIntents)
        .where(and(eq(googleSheetOauthIntents.ownerId, context.ownerId), eq(googleSheetOauthIntents.tokenHash, intentHash),
          sql`${googleSheetOauthIntents.expiresAt} > clock_timestamp()`)).for("update");
      if (!intent) fail("sheet_invalid_grant_intent");
      await transaction.insert(googleSheetGrants).values({ ownerId: context.ownerId, ...grant })
        .onConflictDoUpdate({ target: googleSheetGrants.ownerId, set: grant });
      await transaction.delete(googleSheetOauthIntents).where(eq(googleSheetOauthIntents.ownerId, context.ownerId));
    });
  }

  async deleteGrant(context: OwnerContext): Promise<void> {
    await this.database.transaction(async transaction => {
      await this.lockGrant(transaction, context);
      await transaction.delete(googleSheetOauthIntents).where(eq(googleSheetOauthIntents.ownerId, context.ownerId));
      await transaction.delete(googleSheetGrants).where(eq(googleSheetGrants.ownerId, context.ownerId));
      // Disconnect invalidates in-flight acknowledgements without deleting any plan.
      await transaction.update(sheetSources).set({
        leaseVersion: sql`${sheetSources.leaseVersion} + 1`, leaseUntil: null,
      }).where(eq(sheetSources.ownerId, context.ownerId));
    });
  }

  async listCells(context: OwnerContext, sourceId: string, month?: string): Promise<SheetStoredCell[]> {
    if (!uuid.test(sourceId)) return [];
    return this.database.select(cellFields).from(sheetPlanCells).where(and(
      eq(sheetPlanCells.ownerId, context.ownerId), eq(sheetPlanCells.sourceId, sourceId),
      month === undefined ? undefined : eq(sheetPlanCells.monthStart, `${parseYearMonth(month)}-01`),
    )).orderBy(asc(sheetPlanCells.monthStart), asc(sheetPlanCells.cell));
  }

  async salaryRange(context: OwnerContext, sourceIds: string[], month: string) {
    const { range } = await readSalaryRange(this.database, salaryFilter(context, sourceIds, month));
    return range;
  }

  async queueSalaryRange(context: OwnerContext, input: {
    sourceIds: string[]; sourceId: string; month: string; revision: number; amountCents: bigint; fingerprint: string;
  }) {
    if (typeof input.amountCents !== "bigint" || input.amountCents < 0n || input.amountCents > MAX_SHEET_WRITE_CENTS) {
      fail("salary_amount_invalid");
    }
    const filter = salaryFilter(context, input.sourceIds, input.month);
    return this.database.transaction(async transaction => {
      // All sync writers must lock these same source rows to acquire or use a lease.
      const sources = await transaction.select({
        busy: sql<boolean>`coalesce(${sheetSources.leaseUntil} > clock_timestamp(), false)`,
      }).from(sheetSources).where(and(
        eq(sheetSources.ownerId, context.ownerId), inArray(sheetSources.id, input.sourceIds),
      )).orderBy(asc(sheetSources.year)).for("update");
      if (sources.length !== input.sourceIds.length) fail("salary_range_stale");
      if (sources.some(source => source.busy)) fail("sheet_sync_busy");
      const { first, range } = await readSalaryRange(transaction, filter);
      if (!first || first.month !== input.month || first.sourceId !== input.sourceId ||
        first.revision !== input.revision || range.fingerprint !== input.fingerprint) fail("salary_range_stale");
      const updated = await transaction.update(sheetPlanCells).set({
        amountCents: input.amountCents, state: "pending", revision: sql`${sheetPlanCells.revision} + 1`,
      }).where(and(filter, eq(sheetPlanCells.writable, true), ne(sheetPlanCells.state, "conflict"),
        ne(sheetPlanCells.amountCents, input.amountCents),
      )).returning({ sourceId: cellFields.sourceId, month: cellFields.month });
      return { changed: updated.length, skipped: range.skipped, updated };
    });
  }

  async acquire(context: OwnerContext, sourceId: string): Promise<Fence> {
    if (!uuid.test(sourceId)) fail("sheet_source_not_found");
    const [source] = await this.database.update(sheetSources).set({
      leaseVersion: sql`${sheetSources.leaseVersion} + 1`,
      leaseUntil: sql`clock_timestamp() + interval '180 seconds'`,
      lastAttempt: sql`clock_timestamp()`,
    }).where(and(
      eq(sheetSources.ownerId, context.ownerId), eq(sheetSources.id, sourceId),
      or(isNull(sheetSources.leaseUntil), lte(sheetSources.leaseUntil, sql`clock_timestamp()`)),
    )).returning({ sourceId: sheetSources.id, version: sheetSources.leaseVersion });
    if (source) return source;
    if (!await this.getSource(context, sourceId)) fail("sheet_source_not_found");
    fail("sheet_sync_busy");
  }

  async renew(context: OwnerContext, fence: Fence): Promise<void> {
    if (!uuid.test(fence.sourceId) || !Number.isInteger(fence.version) || fence.version < 1) fail("sheet_fence_expired");
    const [source] = await this.database.update(sheetSources).set({
      leaseUntil: sql`clock_timestamp() + interval '180 seconds'`,
    }).where(this.validFence(context, fence)).returning({ id: sheetSources.id });
    if (!source) fail("sheet_fence_expired");
  }

  async finish(context: OwnerContext, fence: Fence, errorCode?: string): Promise<void> {
    if (!uuid.test(fence.sourceId) || !Number.isInteger(fence.version) || fence.version < 1) fail("sheet_fence_expired");
    if (errorCode !== undefined && !/^[a-z][a-z0-9_]{0,63}$/i.test(errorCode)) fail("sheet_invalid_error_code");
    const [source] = await this.database.update(sheetSources).set({
      leaseUntil: null,
      lastError: errorCode ?? null,
      ...(errorCode === undefined ? { lastSuccessfulSync: sql`clock_timestamp()` } : {}),
    }).where(this.validFence(context, fence)).returning({ id: sheetSources.id });
    if (!source) fail("sheet_fence_expired");
  }

  private validFence(context: OwnerContext, fence: Fence) {
    return and(eq(sheetSources.ownerId, context.ownerId), eq(sheetSources.id, fence.sourceId),
      eq(sheetSources.leaseVersion, fence.version), sql`${sheetSources.leaseUntil} > clock_timestamp()`);
  }

  async release(context: OwnerContext, fence: Fence): Promise<void> {
    if (!uuid.test(fence.sourceId) || !Number.isInteger(fence.version) || fence.version < 1) fail("sheet_fence_expired");
    const [source] = await this.database.update(sheetSources).set({ leaseUntil: null })
      .where(this.validFence(context, fence)).returning({ id: sheetSources.id });
    if (!source) fail("sheet_fence_expired");
  }

  private async withFence<T>(context: OwnerContext, fence: Fence, work: (transaction: Transaction, year: number) => Promise<T>): Promise<T> {
    if (!uuid.test(fence.sourceId) || !Number.isInteger(fence.version) || fence.version < 1) fail("sheet_fence_expired");
    return this.database.transaction(async transaction => {
      const [source] = await transaction.select({ year: sheetSources.year }).from(sheetSources)
        .where(this.validFence(context, fence)).for("update");
      if (!source) fail("sheet_fence_expired");
      const result = await work(transaction, source.year);
      const [stillValid] = await transaction.select({ id: sheetSources.id }).from(sheetSources)
        .where(this.validFence(context, fence));
      if (!stillValid) fail("sheet_fence_expired");
      return result;
    }, { isolationLevel: "read committed" });
  }

  async queueExtra(context: OwnerContext, fence: Fence, command: SheetExtraInput): Promise<SheetExtraReceipt> {
    const input = validateSheetExtra(command);
    if (input.sourceId !== fence.sourceId.toLowerCase()) fail("sheet_revision_conflict");
    return this.withFence(context, fence, async (transaction, year) => {
      if (year < 2027 || Number(input.month.slice(0, 4)) !== year) fail("sheet_invalid_cells");
      const previous = await transaction.execute<ExtraRow>(sql`select ${extraFields} from finance_sheet_extras
        where owner_id = ${context.ownerId} and operation_key = ${input.idempotencyKey}::uuid`);
      if (previous.rows[0]) return matchingExtra(extraReceipt(previous.rows[0]), input);
      const monthStart = input.month + "-01";
      const [stored] = await transaction.select(cellFields).from(sheetPlanCells).where(and(
        eq(sheetPlanCells.ownerId, context.ownerId), eq(sheetPlanCells.sourceId, fence.sourceId),
        eq(sheetPlanCells.monthStart, monthStart), eq(sheetPlanCells.key, "ganhos-extras"),
      )).for("update");
      if (!stored) fail("sheet_extra_not_active");
      validateCell(input.month, stored);
      if (stored.kind !== "income" || stored.categoryId !== "ganhos-extras"
        || stored.cell !== "C" + (Number(input.month.slice(5)) + 1)) fail("sheet_invalid_cells");
      if (!stored.writable) fail("sheet_cell_readonly");
      if (stored.state === "conflict") fail("sheet_extra_conflict");
      const targetCents = stored.amountCents + input.amountCents;
      if (targetCents > MAX_SHEET_WRITE_CENTS) fail("sheet_money_out_of_range");
      const inserted = await transaction.execute<ExtraRow>(sql`insert into finance_sheet_extras
        (owner_id, source_id, month_start, operation_key, description, amount_cents, target_cents)
        values (${context.ownerId}, ${input.sourceId}::uuid, ${monthStart}::date, ${input.idempotencyKey}::uuid,
          ${input.description}, ${input.amountCents.toString()}::bigint, ${targetCents.toString()}::bigint)
        on conflict (owner_id, operation_key) do nothing returning ${extraFields}`);
      if (!inserted.rows[0]) {
        const raced = await transaction.execute<ExtraRow>(sql`select ${extraFields} from finance_sheet_extras
          where owner_id = ${context.ownerId} and operation_key = ${input.idempotencyKey}::uuid`);
        if (!raced.rows[0]) fail("sheet_extra_idempotency_conflict");
        return matchingExtra(extraReceipt(raced.rows[0]), input);
      }
      const [updated] = await transaction.update(sheetPlanCells).set({
        amountCents: targetCents, state: "pending", revision: sql`${sheetPlanCells.revision} + 1`,
      }).where(and(
        eq(sheetPlanCells.ownerId, context.ownerId), eq(sheetPlanCells.sourceId, fence.sourceId),
        eq(sheetPlanCells.monthStart, monthStart), eq(sheetPlanCells.key, "ganhos-extras"),
        eq(sheetPlanCells.revision, stored.revision),
      )).returning({ key: sheetPlanCells.key });
      if (!updated) fail("sheet_revision_conflict");
      return extraReceipt(inserted.rows[0]);
    });
  }

  async replaceMonth(context: OwnerContext, fence: Fence, month: string, cells: ReplaceSheetMonthCell[], expectedEmpty: boolean): Promise<void> {
    const monthStart = `${parseYearMonth(month)}-01`;
    if (cells.length !== 10 || new Set(cells.map(cell => cell.key)).size !== 10
      || new Set(cells.map(cell => cell.cell)).size !== 10) fail("sheet_invalid_cells");
    cells.forEach(cell => validateCell(month, cell));
    await this.withFence(context, fence, async (transaction, year) => {
      if (Number(month.slice(0, 4)) !== year) fail("sheet_invalid_cells");
      const target = and(eq(sheetPlanCells.ownerId, context.ownerId),
        eq(sheetPlanCells.sourceId, fence.sourceId), eq(sheetPlanCells.monthStart, monthStart));
      const previous = await transaction.select(cellFields).from(sheetPlanCells).where(target);
      const byKey = new Map(cells.map(cell => [cell.key, cell]));
      const identical = previous.length === cells.length && previous.every(cell => {
        const incoming = byKey.get(cell.key);
        return incoming !== undefined && cell.state === "synced" && incoming.state === "synced" && sameCell(cell, incoming);
      });
      if (identical) return;
      if (previous.length > 0 && (expectedEmpty || previous.some(cell => cell.state !== "synced"))) fail("sheet_month_exists");
      const revisions = new Map(previous.map(cell => [cell.key, cell.revision]));
      await transaction.delete(sheetPlanCells).where(target);
      await transaction.insert(sheetPlanCells).values(cells.map(cell => ({
        ...cell, ownerId: context.ownerId, sourceId: fence.sourceId, sourceYear: year,
        monthStart, revision: (revisions.get(cell.key) ?? 0) + 1,
      })));
    });
  }

  async saveCell(context: OwnerContext, fence: Fence, cell: SheetStoredCell, expectedRevision: number): Promise<void> {
    const monthStart = `${parseYearMonth(cell.month)}-01`;
    validateCell(cell.month, cell);
    if (cell.sourceId !== fence.sourceId || !Number.isInteger(expectedRevision)
      || expectedRevision < 1 || cell.revision !== expectedRevision) fail("sheet_revision_conflict");
    await this.withFence(context, fence, async (transaction, year) => {
      if (Number(cell.month.slice(0, 4)) !== year) fail("sheet_invalid_cells");
      const [updated] = await transaction.update(sheetPlanCells).set({
        label: cell.label, kind: cell.kind, categoryId: cell.categoryId, cell: cell.cell,
        amountCents: cell.amountCents, baseCents: cell.baseCents, remoteCents: cell.remoteCents,
        projectionBaselineCents: cell.projectionBaselineCents ?? null, projectionWrittenCents: cell.projectionWrittenCents ?? null,
        writable: cell.writable, state: cell.state, revision: sql`${sheetPlanCells.revision} + 1`,
      }).where(and(eq(sheetPlanCells.ownerId, context.ownerId), eq(sheetPlanCells.sourceId, fence.sourceId),
        eq(sheetPlanCells.monthStart, monthStart), eq(sheetPlanCells.key, cell.key),
        eq(sheetPlanCells.revision, expectedRevision))).returning({ key: sheetPlanCells.key });
      if (!updated) fail("sheet_revision_conflict");
    });
  }
}
