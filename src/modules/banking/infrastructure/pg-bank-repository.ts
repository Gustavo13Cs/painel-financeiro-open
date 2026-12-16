import "server-only";

import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import { bankOpenPreviews, bankSources, bankStatementObservations, bankPurchaseObservations, installmentPlans, bankPreviewChecks, sheetSources } from "@/server/db/schema";
import { attachPreviewCheck, previewCheckFingerprint } from "../domain/preview-check";
import { validateBankPurchases } from "../domain/bank-purchase";
import { validateBankBillPayments } from "../domain/bank-statement";
import { excludeCancelledPreviewReferences } from "../domain/cancelled-preview";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import type {
  BankFence, BankRepository, BankSnapshot, BankSource, BankStatement, EnsureBankSourceInput,
  StoredBankOpenPreview, StoredBankStatement, BankPreviewChecksRepository, SetPreviewCheck,
} from "../application/bank-repository";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
const sourceFields = {
  id: bankSources.id,
  institution: bankSources.institution,
  itemId: bankSources.itemId,
  lastSuccessfulSync: bankSources.lastSuccessfulSync,
  lastAttempt: bankSources.lastAttempt,
  lastError: bankSources.lastError,
  lastCompletedVersion: bankSources.lastCompletedVersion,
};
const statementFields = {
  sourceId: bankStatementObservations.sourceId,
  accountId: bankStatementObservations.accountId,
  billId: bankStatementObservations.billId,
  accountLabel: bankStatementObservations.accountLabel,
  totalCents: bankStatementObservations.totalCents,
  reportedTotal: bankStatementObservations.reportedTotal,
  roundedToCents: bankStatementObservations.roundedToCents,
  currency: bankStatementObservations.currency,
  dueDate: bankStatementObservations.dueDate,
  closingDate: bankStatementObservations.closingDate,
  payments: bankStatementObservations.payments,
  observedAt: bankStatementObservations.observedAt,
  observedVersion: bankStatementObservations.observedVersion,
};
const previewFields = {
  sourceId: bankOpenPreviews.sourceId,
  accountId: bankOpenPreviews.accountId,
  accountLabel: bankOpenPreviews.accountLabel,
  periodKey: bankOpenPreviews.periodKey,
  totalCents: bankOpenPreviews.totalCents,
  reportedTotal: bankOpenPreviews.reportedTotal,
  roundedToCents: bankOpenPreviews.roundedToCents,
  transactionIds: bankOpenPreviews.transactionIds,
  excludedPaymentCount: bankOpenPreviews.excludedPaymentCount,
  expectedClosingDate: bankOpenPreviews.expectedClosingDate,
  observedAt: bankOpenPreviews.observedAt,
  observedVersion: bankOpenPreviews.observedVersion,
  resolvedBillId: bankOpenPreviews.resolvedBillId,
};
const previewPurchaseFields = {
  sourceId: bankPurchaseObservations.sourceId, accountId: bankPurchaseObservations.accountId,
  transactionId: bankPurchaseObservations.transactionId, observedVersion: bankPurchaseObservations.observedVersion,
  reportedAmount: bankPurchaseObservations.reportedAmount, amountCents: bankPurchaseObservations.amountCents,
  currency: bankPurchaseObservations.currency, kind: bankPurchaseObservations.kind,
};

function fail(code: string): never {
  const messages: Record<string, string> = {
    bank_source_config_conflict: "A configuração desta instituição mudou. Revise a configuração privada.",
    bank_sync_busy: "Uma sincronização desta instituição já está em andamento. Aguarde e tente novamente.",
    bank_fence_expired: "Esta tentativa de sincronização expirou. Tente novamente.",
    bank_open_preview_missing: "Esta prévia não foi encontrada. Atualize a página antes de informar o fechamento.",
    bank_preview_check_stale: "A prévia ou a conferência mudou. Atualize a página e confira o total novamente.",
    bank_preview_check_invalid: "Confira o total e a data informados no aplicativo do banco.",
  };
  throw new DomainError(code, messages[code] ?? "Não foi possível concluir a operação das faturas.");
}

function validateFence(fence: BankFence) {
  if (!uuid.test(fence.sourceId) || !Number.isInteger(fence.version) || fence.version < 1) fail("bank_fence_expired");
}

function validPeriodKey(value: string) {
  return value === "unassigned" || (/^[0-9]{4}-(?:0[1-9]|1[0-2])$/u.test(value) && !value.startsWith("0000"));
}

function validateSnapshot(snapshot: BankSnapshot) {
  if (!Array.isArray(snapshot.openPreviews) || snapshot.openPreviews.length > 1000
    || !Array.isArray(snapshot.transactionBillLinks) || snapshot.transactionBillLinks.length > 10000) fail("bank_invalid_open_previews");
  const identities = new Set<string>();
  const transactions = new Set<string>();
  let totalTransactions = 0;
  for (const preview of snapshot.openPreviews) {
    if (!uuid.test(preview.accountId) || typeof preview.accountLabel !== "string"
      || !preview.accountLabel.trim() || preview.accountLabel.length > 256
      || /[\u0000-\u001f\u007f]/u.test(preview.accountLabel) || !validPeriodKey(preview.periodKey)
      || typeof preview.totalCents !== "bigint" || preview.totalCents > MAX_CENTS || preview.totalCents < -MAX_CENTS - 1n
      || typeof preview.reportedTotal !== "string" || preview.reportedTotal.length > 512
      || !/^-?(0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(preview.reportedTotal)
      || typeof preview.roundedToCents !== "boolean" || !Array.isArray(preview.transactionIds)
      || preview.transactionIds.length === 0 || preview.transactionIds.length > 10000 || !Number.isInteger(preview.excludedPaymentCount)
      || preview.excludedPaymentCount < 0 || preview.excludedPaymentCount > 10000) fail("bank_invalid_open_previews");
    const identity = `${preview.accountId.toLowerCase()}/${preview.periodKey}`;
    if (identities.has(identity)) fail("bank_invalid_open_previews");
    identities.add(identity);
    totalTransactions += preview.transactionIds.length + preview.excludedPaymentCount;
    if (totalTransactions > 10000) fail("bank_invalid_open_previews");
    for (const id of preview.transactionIds) {
      if (!uuid.test(id) || transactions.has(id.toLowerCase())) fail("bank_invalid_open_previews");
      transactions.add(id.toLowerCase());
    }
  }
  if (totalTransactions + snapshot.transactionBillLinks.length > 10000) fail("bank_invalid_open_previews");
  for (const link of snapshot.transactionBillLinks) {
    if (!uuid.test(link.accountId) || !uuid.test(link.billId) || !uuid.test(link.transactionId)
      || transactions.has(link.transactionId.toLowerCase())) fail("bank_invalid_open_previews");
    transactions.add(link.transactionId.toLowerCase());
  }
}

function validateStatements(statements: BankStatement[]) {
  if (!Array.isArray(statements) || statements.length > 1000) fail("bank_invalid_statements");
  const identities = new Set<string>();
  let paymentCount = 0;
  for (const statement of statements) {
    if (!uuid.test(statement.accountId) || !uuid.test(statement.billId)
      || typeof statement.accountLabel !== "string" || statement.accountLabel.trim().length === 0
      || statement.accountLabel.length > 256 || /[\u0000-\u001f\u007f]/u.test(statement.accountLabel)
      || statement.currency !== "BRL" || typeof statement.totalCents !== "bigint"
      || typeof statement.reportedTotal !== "string" || statement.reportedTotal.length > 512
      || !/^-?(0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(statement.reportedTotal)
      || typeof statement.roundedToCents !== "boolean"
      || statement.totalCents > MAX_CENTS || statement.totalCents < -MAX_CENTS - 1n) fail("bank_invalid_statements");
    parseLocalDate(statement.dueDate);
    if (statement.closingDate !== null) parseLocalDate(statement.closingDate);
    validateBankBillPayments(statement.payments);
    paymentCount += statement.payments?.length ?? 0;
    if (paymentCount > 10_000) fail("bank_invalid_statements");
    const identity = `${statement.accountId.toLowerCase()}/${statement.billId.toLowerCase()}`;
    if (identities.has(identity)) fail("bank_invalid_statements");
    identities.add(identity);
  }
}

export class PgBankRepository implements BankRepository, BankPreviewChecksRepository {
  constructor(private readonly database: Database) {}

  async ensureSource(context: OwnerContext, input: EnsureBankSourceInput): Promise<BankSource> {
    if (!["nubank", "mercado-pago"].includes(input.institution) || !uuid.test(input.itemId)) fail("bank_invalid_source");
    const itemId = input.itemId.toLowerCase();
    const matchesConfiguration = and(
      eq(bankSources.ownerId, context.ownerId),
      or(eq(bankSources.institution, input.institution), eq(bankSources.itemId, itemId)),
    );
    const configuredSource = (previous: BankSource[]): BankSource => {
      const source = previous[0];
      if (previous.length !== 1 || !source || source.institution !== input.institution || source.itemId !== itemId) {
        fail("bank_source_config_conflict");
      }
      return source;
    };
    // Reads need current freshness/error fields, but an existing source needs no registration transaction.
    const existing = await this.database.select(sourceFields).from(bankSources).where(matchesConfiguration);
    if (existing.length > 0) return configuredSource(existing);

    return this.database.transaction(async transaction => {
      const [inserted] = await transaction.insert(bankSources).values({
        ownerId: context.ownerId, institution: input.institution, itemId,
      }).onConflictDoNothing().returning(sourceFields);
      if (inserted) return inserted;
      const previous = await transaction.select(sourceFields).from(bankSources).where(matchesConfiguration);
      return configuredSource(previous);
    }, { isolationLevel: "read committed" });
  }

  async listSources(context: OwnerContext): Promise<BankSource[]> {
    return this.database.select(sourceFields).from(bankSources)
      .where(eq(bankSources.ownerId, context.ownerId)).orderBy(asc(bankSources.institution));
  }

  async getSource(context: OwnerContext, id: string): Promise<BankSource | null> {
    if (!uuid.test(id)) return null;
    const [source] = await this.database.select(sourceFields).from(bankSources)
      .where(and(eq(bankSources.ownerId, context.ownerId), eq(bankSources.id, id)));
    return source ?? null;
  }

  async listStatements(context: OwnerContext, sourceId: string, month?: string): Promise<StoredBankStatement[]> {
    if (!uuid.test(sourceId)) return [];
    const monthStart = month === undefined ? undefined : `${parseYearMonth(month)}-01`;
    const statements = await this.database.select(statementFields).from(bankStatementObservations).where(and(
      eq(bankStatementObservations.ownerId, context.ownerId), eq(bankStatementObservations.sourceId, sourceId),
      monthStart === undefined ? undefined : gte(bankStatementObservations.dueDate, monthStart),
      monthStart === undefined ? undefined : lt(bankStatementObservations.dueDate, sql`${monthStart}::date + interval '1 month'`),
    )).orderBy(desc(bankStatementObservations.dueDate), asc(bankStatementObservations.accountId), asc(bankStatementObservations.billId)).limit(1000);
    return statements.map(statement => ({ ...statement,
      payments: statement.payments?.map(payment => ({ id: payment.id, amountCents: BigInt(payment.amountCents), paidOn: payment.paidOn })) ?? null,
    }));
  }

  async listOpenPreviews(context: OwnerContext, sourceId: string, month?: string): Promise<StoredBankOpenPreview[]> {
    if (!uuid.test(sourceId)) return [];
    const period = month === undefined ? undefined : parseYearMonth(month);
    const [rawPreviews, cancelled, checks, source] = await Promise.all([
      this.database.select(previewFields).from(bankOpenPreviews).where(and(
      eq(bankOpenPreviews.ownerId, context.ownerId), eq(bankOpenPreviews.sourceId, sourceId),
      period === undefined ? undefined : or(eq(bankOpenPreviews.periodKey, period), eq(bankOpenPreviews.periodKey, "unassigned")),
      )).orderBy(desc(bankOpenPreviews.periodKey), asc(bankOpenPreviews.accountId)).limit(1000),
      this.database.select(previewPurchaseFields).from(installmentPlans).innerJoin(bankPurchaseObservations, and(
        eq(bankPurchaseObservations.ownerId, installmentPlans.ownerId), eq(bankPurchaseObservations.sourceId, installmentPlans.sourceId),
        eq(bankPurchaseObservations.accountId, installmentPlans.accountId), eq(bankPurchaseObservations.transactionId, installmentPlans.transactionId),
      )).where(and(eq(installmentPlans.ownerId, context.ownerId), eq(installmentPlans.sourceId, sourceId), eq(installmentPlans.active, false),
        sql`coalesce(case when jsonb_typeof(${installmentPlans.creationPayload}->'previewWithdrawal')='boolean'
          then (${installmentPlans.creationPayload}->>'previewWithdrawal')::boolean
          else ${installmentPlans.creationPayload}->'active'='false'::jsonb end,false)`)),
      this.database.select({ accountId: bankPreviewChecks.accountId, periodKey: bankPreviewChecks.periodKey,
        totalCents: bankPreviewChecks.totalCents, checkedOn: bankPreviewChecks.checkedOn,
        basisFingerprint: bankPreviewChecks.basisFingerprint, revision: bankPreviewChecks.revision, active: bankPreviewChecks.active }).from(bankPreviewChecks)
        .where(and(eq(bankPreviewChecks.ownerId, context.ownerId), eq(bankPreviewChecks.sourceId, sourceId))).limit(1000),
      this.getSource(context, sourceId),
    ]);
    const previews = rawPreviews.map(preview => attachPreviewCheck(preview,
      checks.find(check => check.accountId === preview.accountId && check.periodKey === preview.periodKey),
      source !== null && source.lastError === null && source.lastSuccessfulSync !== null
        && preview.observedVersion === source.lastCompletedVersion && preview.resolvedBillId === null));
    const withdrawn = new Set(cancelled.map(row => `${row.accountId}/${row.transactionId}`));
    const affected = previews.filter(preview => preview.resolvedBillId === null && preview.transactionIds.some(id => withdrawn.has(`${preview.accountId}/${id}`)));
    if (affected.length === 0) return previews;
    const ids = [...new Set(affected.flatMap(preview => preview.transactionIds))].slice(0, 10000);
    const observations = ids.length === 0 ? [] : await this.database.select(previewPurchaseFields).from(bankPurchaseObservations).where(and(
      eq(bankPurchaseObservations.ownerId, context.ownerId), eq(bankPurchaseObservations.sourceId, sourceId),
      inArray(bankPurchaseObservations.transactionId, ids),
    )).limit(10000);
    return previews.map(preview => excludeCancelledPreviewReferences(preview, cancelled, observations));
  }

  async setPreviewCheck(context: OwnerContext, input: SetPreviewCheck): Promise<void> {
    if (!uuid.test(input.sourceId) || !uuid.test(input.accountId) || !/^[a-f0-9]{64}$/u.test(input.expectedFingerprint)
      || typeof input.totalCents !== "bigint" || input.totalCents < 0n || input.totalCents > MAX_CENTS
      || !Number.isSafeInteger(input.revision) || input.revision < 0 || input.revision >= 2_147_483_647
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) fail("bank_preview_check_invalid");
    const period = parseYearMonth(input.periodKey), checkedOn = parseLocalDate(input.checkedOn);
    if (checkedOn > todayInSaoPaulo()) fail("bank_preview_check_invalid");
    await this.database.transaction(async tx => {
      await this.lockPreviewProjection(tx, context, period);
      const [source] = await tx.select({ ...sourceFields, busy: sql<boolean>`${bankSources.leaseUntil}>clock_timestamp()` }).from(bankSources)
        .where(and(eq(bankSources.ownerId, context.ownerId), eq(bankSources.id, input.sourceId))).for("update");
      if (!source) fail("bank_open_preview_missing");
      if (source.busy) fail("bank_sync_busy");
      const where = and(eq(bankOpenPreviews.ownerId, context.ownerId), eq(bankOpenPreviews.sourceId, input.sourceId),
        eq(bankOpenPreviews.accountId, input.accountId), eq(bankOpenPreviews.periodKey, period));
      const [preview] = await tx.select(previewFields).from(bankOpenPreviews).where(where).for("update");
      if (!preview || preview.resolvedBillId !== null) fail("bank_open_preview_missing");
      const fingerprint = previewCheckFingerprint(preview);
      if (source.lastError !== null || source.lastSuccessfulSync === null || preview.observedVersion !== source.lastCompletedVersion
        || input.expectedVersion > preview.observedVersion || fingerprint !== input.expectedFingerprint) fail("bank_preview_check_stale");
      const checkWhere = and(eq(bankPreviewChecks.ownerId, context.ownerId), eq(bankPreviewChecks.sourceId, input.sourceId),
        eq(bankPreviewChecks.accountId, input.accountId), eq(bankPreviewChecks.periodKey, period));
      const [previous] = await tx.select().from(bankPreviewChecks).where(checkWhere).for("update");
      if (previous?.active && previous.totalCents === input.totalCents && previous.basisFingerprint === fingerprint && previous.checkedOn === checkedOn) return;
      if ((previous?.revision ?? 0) !== input.revision) fail("bank_preview_check_stale");
      if (previous) await tx.update(bankPreviewChecks).set({ totalCents: input.totalCents, checkedOn, basisFingerprint: fingerprint,
        active: true, revision: previous.revision + 1, updatedAt: sql`clock_timestamp()` }).where(checkWhere);
      else await tx.insert(bankPreviewChecks).values({ ownerId: context.ownerId, sourceId: input.sourceId, accountId: input.accountId,
        periodKey: period, totalCents: input.totalCents, checkedOn, basisFingerprint: fingerprint });
    });
  }

  async removePreviewCheck(context: OwnerContext, input: Pick<SetPreviewCheck, "sourceId" | "accountId" | "periodKey" | "revision">): Promise<void> {
    if (!uuid.test(input.sourceId) || !uuid.test(input.accountId) || !Number.isSafeInteger(input.revision) || input.revision < 1) fail("bank_preview_check_invalid");
    const period = parseYearMonth(input.periodKey);
    await this.database.transaction(async tx => {
      await this.lockPreviewProjection(tx, context, period);
      await tx.select({ id: bankSources.id }).from(bankSources)
        .where(and(eq(bankSources.ownerId, context.ownerId), eq(bankSources.id, input.sourceId))).for("update");
      const where = and(eq(bankPreviewChecks.ownerId, context.ownerId), eq(bankPreviewChecks.sourceId, input.sourceId),
        eq(bankPreviewChecks.accountId, input.accountId), eq(bankPreviewChecks.periodKey, period));
      const [previous] = await tx.select({ revision: bankPreviewChecks.revision, active: bankPreviewChecks.active }).from(bankPreviewChecks).where(where).for("update");
      if (!previous || !previous.active) return;
      if (previous.revision !== input.revision) fail("bank_preview_check_stale");
      await tx.update(bankPreviewChecks).set({ active: false, revision: previous.revision + 1, updatedAt: sql`clock_timestamp()` }).where(where);
    });
  }

  private async lockPreviewProjection(tx: Transaction, context: OwnerContext, month: string) {
    const sources = await tx.select({ busy: sql<boolean>`${sheetSources.leaseUntil}>clock_timestamp()` }).from(sheetSources)
      .where(and(eq(sheetSources.ownerId, context.ownerId), eq(sheetSources.year, Number(month.slice(0, 4))))).for("update");
    if (sources.some(source => source.busy)) throw new DomainError("sheet_sync_busy", "Aguarde o envio à planilha antes de alterar o total conferido.");
  }

  async setExpectedClosingDate(context: OwnerContext, sourceId: string, accountId: string, periodKey: string, date: string | null): Promise<void> {
    if (!uuid.test(sourceId) || !uuid.test(accountId) || !validPeriodKey(periodKey)) fail("bank_open_preview_missing");
    if (date !== null) parseLocalDate(date);
    const [updated] = await this.database.update(bankOpenPreviews).set({ expectedClosingDate: date }).where(and(
      eq(bankOpenPreviews.ownerId, context.ownerId), eq(bankOpenPreviews.sourceId, sourceId),
      eq(bankOpenPreviews.accountId, accountId), eq(bankOpenPreviews.periodKey, periodKey),
    )).returning({ sourceId: bankOpenPreviews.sourceId });
    if (!updated) fail("bank_open_preview_missing");
  }

  async acquire(context: OwnerContext, sourceId: string): Promise<BankFence> {
    if (!uuid.test(sourceId)) fail("bank_source_not_found");
    const [source] = await this.database.update(bankSources).set({
      leaseVersion: sql`${bankSources.leaseVersion} + 1`,
      leaseUntil: sql`clock_timestamp() + interval '180 seconds'`,
      lastAttempt: sql`clock_timestamp()`,
    }).where(and(
      eq(bankSources.ownerId, context.ownerId), eq(bankSources.id, sourceId),
      or(isNull(bankSources.leaseUntil), lte(bankSources.leaseUntil, sql`clock_timestamp()`)),
    )).returning({ sourceId: bankSources.id, version: bankSources.leaseVersion });
    if (source) return source;
    if (!await this.getSource(context, sourceId)) fail("bank_source_not_found");
    fail("bank_sync_busy");
  }

  private validFence(context: OwnerContext, fence: BankFence) {
    return and(eq(bankSources.ownerId, context.ownerId), eq(bankSources.id, fence.sourceId),
      eq(bankSources.leaseVersion, fence.version), sql`${bankSources.leaseUntil} > clock_timestamp()`);
  }

  async renew(context: OwnerContext, fence: BankFence): Promise<void> {
    validateFence(fence);
    const [source] = await this.database.update(bankSources).set({
      leaseUntil: sql`clock_timestamp() + interval '180 seconds'`,
    }).where(this.validFence(context, fence)).returning({ id: bankSources.id });
    if (!source) fail("bank_fence_expired");
  }

  async finishFailure(context: OwnerContext, fence: BankFence, errorCode: string): Promise<void> {
    validateFence(fence);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(errorCode)) fail("bank_invalid_error_code");
    const [source] = await this.database.update(bankSources).set({ leaseUntil: null, lastError: errorCode })
      .where(this.validFence(context, fence)).returning({ id: bankSources.id });
    if (!source) fail("bank_fence_expired");
  }

  private async saveOpenPreviews(transaction: Transaction, context: OwnerContext, fence: BankFence, snapshot: BankSnapshot) {
    if (snapshot.openPreviews.length > 0) {
      await transaction.insert(bankOpenPreviews).values(snapshot.openPreviews.map(preview => ({
        ...preview, ownerId: context.ownerId, sourceId: fence.sourceId,
        expectedClosingDate: null,
        transactionIds: preview.transactionIds.map(id => id.toLowerCase()),
        observedAt: sql`clock_timestamp()`, observedVersion: fence.version, resolvedBillId: null,
      }))).onConflictDoUpdate({
        target: [bankOpenPreviews.ownerId, bankOpenPreviews.sourceId, bankOpenPreviews.accountId, bankOpenPreviews.periodKey],
        set: {
          accountLabel: sql`excluded.account_label`, totalCents: sql`excluded.total_cents`,
          reportedTotal: sql`excluded.reported_total`, roundedToCents: sql`excluded.rounded_to_cents`,
          transactionIds: sql`excluded.transaction_ids`, excludedPaymentCount: sql`excluded.excluded_payment_count`,
          observedAt: sql`excluded.observed_at`, observedVersion: sql`excluded.observed_version`, resolvedBillId: null,
        },
      });
    }
    const statements = new Set(snapshot.statements.map(statement => `${statement.accountId.toLowerCase()}/${statement.billId.toLowerCase()}`));
    const links = snapshot.transactionBillLinks.filter(link => statements.has(`${link.accountId.toLowerCase()}/${link.billId.toLowerCase()}`));
    if (links.length === 0) return;
    // Resolve only an absent preview whose entire membership points to one currently reported bill.
    // The source/owner predicates occur in both the candidate query and the update.
    await transaction.execute(sql`
      with official_links(transaction_id, account_id, bill_id) as (values ${sql.join(links.map(link => sql`
        (${link.transactionId.toLowerCase()}::text, ${link.accountId}::uuid, ${link.billId}::uuid)`), sql`, `)}),
      resolutions as (
        select p.account_id, p.period_key, min(l.bill_id::text)::uuid as bill_id
        from ${bankOpenPreviews} p
        cross join lateral jsonb_array_elements_text(p.transaction_ids) t(transaction_id)
        left join official_links l on l.account_id = p.account_id and l.transaction_id = t.transaction_id
        where p.owner_id = ${context.ownerId} and p.source_id = ${fence.sourceId}::uuid
          and p.observed_version <> ${fence.version}
        group by p.account_id, p.period_key
        having count(*) = count(l.transaction_id) and count(distinct l.bill_id) = 1
      )
      update ${bankOpenPreviews} p set resolved_bill_id = r.bill_id,
        observed_at = clock_timestamp(), observed_version = ${fence.version}
      from resolutions r
      where p.owner_id = ${context.ownerId} and p.source_id = ${fence.sourceId}::uuid
        and p.account_id = r.account_id and p.period_key = r.period_key
    `);
  }

  async complete(context: OwnerContext, fence: BankFence, input: BankStatement[] | BankSnapshot): Promise<void> {
    validateFence(fence);
    const statements = Array.isArray(input) ? input : input.statements;
    validateStatements(statements);
    const snapshot = Array.isArray(input) ? null : input;
    if (snapshot) validateSnapshot(snapshot);
    if (snapshot?.purchases !== undefined) validateBankPurchases(snapshot.purchases);
    await this.database.transaction(async transaction => {
      const [source] = await transaction.select({ id: bankSources.id }).from(bankSources)
        .where(this.validFence(context, fence)).for("update");
      if (!source) fail("bank_fence_expired");
      if (statements.length > 0) {
        await transaction.insert(bankStatementObservations).values(statements.map(statement => ({
          ...statement, ownerId: context.ownerId, sourceId: fence.sourceId,
          payments: statement.payments?.map(payment => ({ id: payment.id, amountCents: payment.amountCents.toString(), paidOn: payment.paidOn })) ?? null,
          observedAt: sql`clock_timestamp()`, observedVersion: fence.version,
        }))).onConflictDoUpdate({
          target: [bankStatementObservations.ownerId, bankStatementObservations.sourceId,
            bankStatementObservations.accountId, bankStatementObservations.billId],
          set: {
            accountLabel: sql`excluded.account_label`, totalCents: sql`excluded.total_cents`,
            reportedTotal: sql`excluded.reported_total`, roundedToCents: sql`excluded.rounded_to_cents`,
            currency: sql`excluded.currency`, dueDate: sql`excluded.due_date`, closingDate: sql`excluded.closing_date`,
            payments: sql`excluded.payments`,
            observedAt: sql`excluded.observed_at`, observedVersion: sql`excluded.observed_version`,
          },
        });
      }
      if (snapshot) await this.saveOpenPreviews(transaction, context, fence, snapshot);
      if (snapshot?.purchases !== undefined) {
        for (let offset = 0; offset < snapshot.purchases.length; offset += 500) {
          await transaction.insert(bankPurchaseObservations).values(snapshot.purchases.slice(offset, offset + 500).map(purchase => ({
            ...purchase, accountId: purchase.accountId.toLowerCase(), transactionId: purchase.transactionId.toLowerCase(),
            billId: purchase.billId?.toLowerCase() ?? null, ownerId: context.ownerId, sourceId: fence.sourceId,
            observedAt: sql`clock_timestamp()`, observedVersion: fence.version,
          }))).onConflictDoUpdate({
            target: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId],
            set: { description: sql`excluded.description`, amountCents: sql`excluded.amount_cents`, reportedAmount: sql`excluded.reported_amount`,
              roundedToCents: sql`excluded.rounded_to_cents`, currency: sql`excluded.currency`, status: sql`excluded.status`, kind: sql`excluded.kind`,
              purchaseDate: sql`excluded.purchase_date`, transactionDate: sql`excluded.transaction_date`, billId: sql`excluded.bill_id`,
              forecastMonth: sql`excluded.forecast_month`, providerCategory: sql`excluded.provider_category`, providerCategoryId: sql`excluded.provider_category_id`,
              installmentNumber: sql`excluded.installment_number`, totalInstallments: sql`excluded.total_installments`,
              observedAt: sql`excluded.observed_at`, observedVersion: sql`excluded.observed_version` },
          });
        }
      }
      const [completed] = await transaction.update(bankSources).set({
        lastSuccessfulSync: sql`clock_timestamp()`, lastCompletedVersion: fence.version,
        leaseUntil: null, lastError: null,
      }).where(this.validFence(context, fence)).returning({ id: bankSources.id });
      if (!completed) fail("bank_fence_expired");
    }, { isolationLevel: "read committed" });
  }
}
