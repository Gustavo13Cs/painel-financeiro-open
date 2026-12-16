import "server-only";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { providerPurchaseCategory } from "../domain/provider-category";
import { PgSubscriptionsRepository } from "@/modules/subscriptions/infrastructure/pg-subscriptions-repository";
import { subscriptionOccurrences, inheritSubscriptionResponsibilities } from "@/modules/subscriptions/domain/subscription";
import { cardUuid } from "@/modules/cards/domain/card-invoice";
import type { BankPurchase } from "@/modules/banking/domain/bank-purchase";
import type { BillExpenseDetailInput, CreateManualPurchaseInput, EditManualPurchaseInput, ExpenseBudgetTargetInput,
  ExpenseCoverageInput, LinkManualPurchaseInput, ManualPurchaseInput, PurchaseAdjustmentInput, PurchaseIdentifier, PurchasesRepository, SetPurchaseResponsibilityInput } from "../application/purchases-repository";
import { CATEGORY_LABELS, EXPENSE_PLAN_KEYS, type BudgetTarget, type Coverage, type DirectExpenseView,
  type PurchaseKind, type PurchaseStatus, type PurchaseView, type SpendingWorkspace, type SpendingInvoiceTotal } from "../domain/purchase";
import { calculateCardResponsibilities, normalizePurchaseResponsibility, purchaseResponsibilityBasis, purchaseResponsibilityError,
  resolvePurchaseResponsibility, type PurchasePlanResponsibility, type StoredPurchaseResponsibility } from "../domain/purchase-responsibility";

type Reader = Pick<Database, "execute">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Observation = Omit<BankPurchase, "amountCents"> & { sourceId: string; amountCents: string | null; observedVersion: number };
type Adjustment = { sourceId: string; accountId: string; transactionId: string; categoryId: string | null;
  amountCents: string | null; month: string | null; status: PurchaseStatus | null; kind: PurchaseKind | null; active: boolean; revision: number };
type Manual = Omit<ManualPurchaseInput, "amountCents"> & { id: string; amountCents: string; operationKey: string;
  creationPayload: Record<string, string | number | null>; revision: number; linkedSourceId: string | null;
  linkedAccountId: string | null; linkedTransactionId: string | null };
type Card = { id: string; name: string; sourceId: string | null; accountId: string | null };
type Source = { id: string; lastSuccessfulSync: Date | null; lastError: string | null; lastCompletedVersion: number };
type Invoice = { id: string; cardId: string; month: string; amountCents: string; apiBillId: string | null;
  apiTotalCents: string | null; apiObservedVersion: number | null; manualTotalCents: string | null; dueDate: string };
type Bill = Omit<DirectExpenseView, "amountCents"> & { amountCents: string };
type State = { observations: Observation[]; adjustments: Adjustment[]; manual: Manual[]; cards: Card[]; sources: Source[];
  responsibilities: StoredPurchaseResponsibility[]; planResponsibilities: PurchasePlanResponsibility[];
  invoices: Invoice[]; bills: Bill[]; targets: BudgetTarget[]; coverage: Coverage[];
  officials: { sourceId:string;accountId:string;billId:string;month:string;dueDate:string;amountCents:string;currency:string;observedVersion:number }[];
  previews: { sourceId:string;accountId:string;periodKey:string }[];
  cells: { key: string; kind:"income"|"expense"; amountCents: string; state: "synced"|"pending"|"conflict" }[] };
async function query<T>(reader: Reader, statement: SQL): Promise<T[]> { return (await reader.execute(statement)).rows as T[]; }
function fail(code = "purchase_invalid_data"): never {
  const messages: Record<string, string> = {
    purchase_not_found: "Compra não encontrada.", purchase_card_not_found: "Cartão não encontrado.",
    purchase_stale_revision: "Este registro mudou. Atualize a tela antes de salvar.",
    purchase_idempotency_conflict: "Este identificador já foi utilizado com outros dados.",
    purchase_link_conflict: "Há um vínculo ou ajuste incompatível. Confira as duas compras antes de conciliar.",
    purchase_payment_excluded: "Pagamentos de fatura não podem ser classificados como compras ou estornos.",
    purchase_bill_linked: "Esta conta representa uma fatura e não pode ser confirmada novamente como consumo.",
    purchase_coverage_stale: "Os dados mudaram desde esta conferência. Atualize e confira os valores novamente.",
  };
  throw new DomainError(code, messages[code] ?? "Confira os dados da compra, da categoria e do mês.");
}
function category(value: string) { if (!Object.hasOwn(CATEGORY_LABELS, value)) fail(); return value; }
function key(value: string) { if (!EXPENSE_PLAN_KEYS.some(key => key === value)) fail(); return value; }
function revision(value: number) { if (!Number.isSafeInteger(value) || value < 0 || value >= 2_147_483_647) fail(); return value; }
function money(value: bigint, signed = false) { if (typeof value !== "bigint" || value > MAX_CENTS || value < (signed ? -MAX_CENTS - 1n : 0n)) fail(); return value; }
function identifier(input: PurchaseIdentifier) { return { sourceId: cardUuid(input.sourceId), accountId: cardUuid(input.accountId), transactionId: cardUuid(input.transactionId) }; }
function identity(row: PurchaseIdentifier) { return `${row.sourceId}/${row.accountId}/${row.transactionId}`; }
function same(first: Record<string, unknown>, second: Record<string, unknown>) {
  return Object.keys(first).length === Object.keys(second).length && Object.keys(first).every(key => first[key] === second[key]);
}
const observationSelect = sql`select source_id as "sourceId",account_id as "accountId",transaction_id as "transactionId",description,
  amount_cents::text as "amountCents",reported_amount as "reportedAmount",rounded_to_cents as "roundedToCents",currency,status,kind,
  purchase_date as "purchaseDate",transaction_date as "transactionDate",bill_id as "billId",forecast_month as "forecastMonth",
  provider_category as "providerCategory",provider_category_id as "providerCategoryId",installment_number as "installmentNumber",
  total_installments as "totalInstallments",observed_version as "observedVersion" from bank_purchase_observations`;
const adjustmentSelect = sql`select source_id as "sourceId",account_id as "accountId",transaction_id as "transactionId",category_id as "categoryId",
  amount_cents::text as "amountCents",left(month_start::text,7) as month,status,kind,active,revision from purchase_adjustments`;
const manualSelect = sql`select id,operation_key as "operationKey",creation_payload as "creationPayload",card_id as "cardId",description,
  amount_cents::text as "amountCents",category_id as "categoryId",purchase_date as "purchaseDate",left(month_start::text,7) as month,status,kind,
  linked_source_id as "linkedSourceId",linked_account_id as "linkedAccountId",linked_transaction_id as "linkedTransactionId",revision from manual_purchases`;

export class PgPurchasesRepository implements PurchasesRepository {
  private readonly allowed: Set<string>;
  constructor(private readonly database: Database, allowedSourceIds: readonly string[] = [], private readonly now = () => new Date()) {
    this.allowed = new Set(allowedSourceIds.map(cardUuid));
  }
  private async lock(transaction: Transaction, context: OwnerContext) {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'purchases:' + context.ownerId},0))`);
  }
  private normalizeManual(input: ManualPurchaseInput) {
    const cardId = cardUuid(input.cardId), purchaseDate = parseLocalDate(input.purchaseDate), month = parseYearMonth(input.month);
    if (typeof input.description !== "string" || !input.description.trim() || input.description.trim().length > 160
      || /[\u0000-\u001f\u007f]/u.test(input.description) || !["POSTED", "PENDING"].includes(input.status)
      || !["purchase", "refund"].includes(input.kind) || input.status === "POSTED" && purchaseDate > todayInSaoPaulo(this.now())) fail();
    return { cardId, description: input.description.trim(), amountCents: money(input.amountCents).toString(),
      categoryId: category(input.categoryId), purchaseDate, month, status: input.status, kind: input.kind };
  }
  async createManual(context: OwnerContext, input: CreateManualPurchaseInput): Promise<{ id: string }> {
    const payload = this.normalizeManual(input), operation = cardUuid(input.idempotencyKey);
    return this.database.transaction(async transaction => {
      await this.lock(transaction, context);
      const [previous] = await query<Manual>(transaction, sql`${manualSelect} where owner_id=${context.ownerId} and operation_key=${operation}`);
      if (previous) { if (!same(previous.creationPayload, payload)) fail("purchase_idempotency_conflict"); return { id: previous.id }; }
      const [card] = await query(transaction, sql`select id from payment_cards where owner_id=${context.ownerId} and id=${payload.cardId} for share`);
      if (!card) fail("purchase_card_not_found");
      const [count] = await query<{ count: string }>(transaction, sql`select count(*)::text as count from manual_purchases where owner_id=${context.ownerId}`);
      if (BigInt(count?.count ?? "0") >= 10000n) fail();
      const [created] = await query<{ id: string }>(transaction, sql`insert into manual_purchases(owner_id,operation_key,creation_payload,card_id,description,amount_cents,category_id,purchase_date,month_start,status,kind)
        values(${context.ownerId},${operation},${JSON.stringify(payload)}::jsonb,${payload.cardId},${payload.description},${payload.amountCents}::bigint,${payload.categoryId},${payload.purchaseDate},${payload.month + "-01"},${payload.status},${payload.kind}) returning id`);
      if (!created) fail(); return created;
    });
  }
  async editManual(context: OwnerContext, input: EditManualPurchaseInput): Promise<void> {
    const payload = this.normalizeManual(input), id = cardUuid(input.id), expected = revision(input.revision);
    await this.database.transaction(async transaction => {
      await this.lock(transaction, context);
      const [previous] = await query<Manual>(transaction, sql`${manualSelect} where owner_id=${context.ownerId} and id=${id} for update`);
      if (!previous) fail("purchase_not_found");
      if (previous.revision !== expected) fail("purchase_stale_revision");
      if (previous.linkedTransactionId !== null) fail("purchase_link_conflict");
      const [card] = await query(transaction, sql`select id from payment_cards where owner_id=${context.ownerId} and id=${payload.cardId} for share`);
      if (!card) fail("purchase_card_not_found");
      await transaction.execute(sql`update manual_purchases set card_id=${payload.cardId},description=${payload.description},amount_cents=${payload.amountCents}::bigint,
        category_id=${payload.categoryId},purchase_date=${payload.purchaseDate},month_start=${payload.month + "-01"},status=${payload.status},kind=${payload.kind},revision=revision+1 where owner_id=${context.ownerId} and id=${id}`);
    });
  }
  private async observation(reader: Reader, context: OwnerContext, input: PurchaseIdentifier) {
    const [row] = await query<Observation>(reader, sql`${observationSelect} where owner_id=${context.ownerId} and source_id=${input.sourceId} and account_id=${input.accountId} and transaction_id=${input.transactionId}`);
    if (!row) fail("purchase_not_found");
    return row;
  }
  private async adjustment(reader: Reader, context: OwnerContext, input: PurchaseIdentifier) {
    const [row] = await query<Adjustment>(reader, sql`${adjustmentSelect} where owner_id=${context.ownerId} and source_id=${input.sourceId} and account_id=${input.accountId} and transaction_id=${input.transactionId}`);
    return row;
  }
  private validateAdjustment(raw: Observation, adjustment: Omit<Adjustment, "sourceId" | "accountId" | "transactionId" | "revision">) {
    if (adjustment.categoryId !== null) category(adjustment.categoryId);
    if (adjustment.month !== null) parseYearMonth(adjustment.month);
    if (adjustment.status !== null && !["POSTED", "PENDING"].includes(adjustment.status)
      || adjustment.kind !== null && !["purchase", "refund", "payment", "unknown"].includes(adjustment.kind) || typeof adjustment.active !== "boolean") fail();
    if (adjustment.amountCents !== null) money(BigInt(adjustment.amountCents), true);
    if (raw.kind === "payment" && adjustment.kind !== null && adjustment.kind !== "payment") fail("purchase_payment_excluded");
    const kind = adjustment.kind ?? raw.kind, amount = adjustment.amountCents ?? raw.amountCents;
    if (amount !== null && (kind === "purchase" && BigInt(amount) < 0n || kind === "refund" && BigInt(amount) > 0n)) fail();
  }
  private async saveAdjustment(transaction: Transaction, context: OwnerContext, id: PurchaseIdentifier,
    value: Omit<Adjustment, "sourceId" | "accountId" | "transactionId" | "revision">, expected: number) {
    const changed = expected === 0 ? await query(transaction, sql`insert into purchase_adjustments(owner_id,source_id,account_id,transaction_id,category_id,amount_cents,month_start,status,kind,active)
      values(${context.ownerId},${id.sourceId},${id.accountId},${id.transactionId},${value.categoryId},${value.amountCents}::bigint,${value.month === null ? null : value.month + "-01"}::date,${value.status},${value.kind},${value.active}) on conflict do nothing returning revision`)
      : await query(transaction, sql`update purchase_adjustments set category_id=${value.categoryId},amount_cents=${value.amountCents}::bigint,month_start=${value.month === null ? null : value.month + "-01"}::date,status=${value.status},kind=${value.kind},active=${value.active},revision=revision+1
        where owner_id=${context.ownerId} and source_id=${id.sourceId} and account_id=${id.accountId} and transaction_id=${id.transactionId} and revision=${expected} returning revision`);
    if (!changed.length) fail("purchase_stale_revision");
  }
  async setAdjustment(context: OwnerContext, input: PurchaseAdjustmentInput): Promise<void> {
    const id = identifier(input), expected = revision(input.revision);
    if (input.amountCents != null) money(input.amountCents, true);
    await this.database.transaction(async transaction => {
      await this.lock(transaction, context);
      const raw = await this.observation(transaction, context, id), previous = await this.adjustment(transaction, context, id);
      if ((previous?.revision ?? 0) !== expected) fail("purchase_stale_revision");
      const value = { categoryId: input.categoryId === undefined ? previous?.categoryId ?? null : input.categoryId,
        amountCents: input.amountCents === undefined ? previous?.amountCents ?? null : input.amountCents?.toString() ?? null,
        month: input.month === undefined ? previous?.month ?? null : input.month,
        status: input.status === undefined ? previous?.status ?? null : input.status,
        kind: input.kind === undefined ? previous?.kind ?? null : input.kind, active: input.active };
      this.validateAdjustment(raw, value);
      await this.saveAdjustment(transaction, context, id, value, expected);
    });
  }
  async setResponsibility(context: OwnerContext, input: SetPurchaseResponsibilityInput): Promise<void> {
    const id = identifier(input), expected = revision(input.revision);
    if (typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(input.fingerprint)) purchaseResponsibilityError("purchase_responsibility_changed");
    await this.database.transaction(async transaction => {
      // A personal-budget change must not race a Sheet write or a newer bank observation.
      const raw = await this.observation(transaction, context, id);
      const [official] = raw.billId === null ? [] : await query<{ month: string }>(transaction, sql`select left(due_date::text,7) as month from bank_statement_observations
        where owner_id=${context.ownerId} and source_id=${id.sourceId} and account_id=${id.accountId} and bill_id=${raw.billId}`);
      const month = official?.month ?? raw.forecastMonth;
      if (month !== null) {
        const sheet = await query<{ busy: boolean }>(transaction, sql`select lease_until>clock_timestamp() as busy from sheet_sources
          where owner_id=${context.ownerId} and year=${Number(month.slice(0,4))} for update`);
        if (sheet.some(row => row.busy)) throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
      }
      await this.lock(transaction, context);
      await transaction.execute(sql`select id from bank_sources where owner_id=${context.ownerId} and id=${id.sourceId} for share`);
      const workspace = await this.readWorkspace(transaction, context, month ?? todayInSaoPaulo(this.now()).slice(0,7), true);
      const purchase = workspace.purchases.find(row => row.origin === "api" && row.sourceId === id.sourceId && row.accountId === id.accountId && row.id === id.transactionId);
      if (!purchase?.responsibility) fail("purchase_not_found");
      if (purchase.bankObservation?.month !== month) purchaseResponsibilityError("purchase_responsibility_changed");
      if (purchase.responsibility.fingerprint !== input.fingerprint) purchaseResponsibilityError("purchase_responsibility_changed");
      const value = normalizePurchaseResponsibility(input, purchase.bankObservation?.amountCents ?? null);
      if (value.decision === "third-party" && (purchase.cardId === null || !purchase.bankObservation?.current || purchase.bankObservation.currency !== "BRL"
        || purchase.bankObservation.kind !== "purchase" || purchase.bankObservation.month === null
        || purchase.amountCents !== purchase.bankObservation.amountCents || purchase.month !== purchase.bankObservation.month
        || purchase.kind !== purchase.bankObservation.kind)) purchaseResponsibilityError("purchase_responsibility_review");
      const [previous] = await query<{ decision: string; label: string | null; amountCents: string; basis: Record<string, unknown>; revision: number }>(transaction, sql`
        select decision,label,amount_cents::text as "amountCents",basis,revision from purchase_responsibilities
        where owner_id=${context.ownerId} and source_id=${id.sourceId} and account_id=${id.accountId} and transaction_id=${id.transactionId} for update`);
      const basis = purchaseResponsibilityBasis(purchase);
      if (previous && previous.decision === value.decision && previous.label === value.label && previous.amountCents === value.amountCents.toString()
        && same(previous.basis, basis)) return;
      if ((previous?.revision ?? 0) !== expected) fail("purchase_stale_revision");
      await transaction.execute(sql`insert into purchase_responsibilities(owner_id,source_id,account_id,transaction_id,decision,label,amount_cents,basis)
        values(${context.ownerId},${id.sourceId},${id.accountId},${id.transactionId},${value.decision},${value.label},${value.amountCents},${JSON.stringify(basis)}::jsonb)
        on conflict(owner_id,source_id,account_id,transaction_id) do update set decision=excluded.decision,label=excluded.label,
          amount_cents=excluded.amount_cents,basis=excluded.basis,revision=purchase_responsibilities.revision+1,updated_at=clock_timestamp()`);
    });
  }
  async linkManual(context: OwnerContext, input: LinkManualPurchaseInput): Promise<void> {
    const id = identifier(input), manualId = cardUuid(input.manualId), expected = revision(input.revision);
    if (input.confirmed !== true) fail();
    await this.database.transaction(async transaction => {
      await this.lock(transaction, context);
      const raw = await this.observation(transaction, context, id), previous = await this.adjustment(transaction, context, id);
      const [manual] = await query<Manual>(transaction, sql`${manualSelect} where owner_id=${context.ownerId} and id=${manualId} for update`);
      if (!manual) fail("purchase_not_found");
      const [card] = await query<Card>(transaction, sql`select id,name,source_id as "sourceId",account_id as "accountId" from payment_cards where owner_id=${context.ownerId} and id=${manual.cardId} for share`);
      if (!card || card.sourceId !== id.sourceId || card.accountId !== id.accountId || raw.kind === "payment") fail("purchase_link_conflict");
      const exactLink = manual.linkedSourceId === id.sourceId && manual.linkedAccountId === id.accountId && manual.linkedTransactionId === id.transactionId;
      if (manual.linkedTransactionId !== null) { if (exactLink) return; fail("purchase_link_conflict"); }
      if ((previous?.revision ?? 0) !== expected) fail("purchase_stale_revision");
      const [other] = await query(transaction, sql`select id from manual_purchases where owner_id=${context.ownerId} and linked_source_id=${id.sourceId} and linked_account_id=${id.accountId} and linked_transaction_id=${id.transactionId}`);
      if (other) fail("purchase_link_conflict");
      const value = { categoryId: manual.categoryId, amountCents: (manual.kind === "refund" ? -BigInt(manual.amountCents) : BigInt(manual.amountCents)).toString(),
        month: manual.month, status: manual.status, kind: manual.kind, active: true };
      if (previous?.active && (previous.categoryId !== null && previous.categoryId !== value.categoryId || previous.amountCents !== null && previous.amountCents !== value.amountCents
        || previous.month !== null && previous.month !== value.month || previous.status !== null && previous.status !== value.status || previous.kind !== null && previous.kind !== value.kind)) fail("purchase_link_conflict");
      this.validateAdjustment(raw, value);
      await this.saveAdjustment(transaction, context, id, value, expected);
      await transaction.execute(sql`update manual_purchases set linked_source_id=${id.sourceId},linked_account_id=${id.accountId},linked_transaction_id=${id.transactionId},revision=revision+1 where owner_id=${context.ownerId} and id=${manualId}`);
    });
  }
  async setBillDetail(context: OwnerContext, input: BillExpenseDetailInput): Promise<void> {
    const billId = cardUuid(input.billId), expected = revision(input.revision), categoryId = category(input.categoryId);
    if (input.planKey !== null && (!EXPENSE_PLAN_KEYS.some(key => key === input.planKey) || ["cartao", "adicionais"].includes(input.planKey)) || typeof input.confirmed !== "boolean") fail();
    await this.database.transaction(async transaction => {
      // Linking a bill changes projection: share the short source-first lock order.
      const [bill] = await query<{ month: string }>(transaction, sql`select left(due_date::text,7) as month from bills where owner_id=${context.ownerId} and id=${billId}`);
      if (!bill) fail("purchase_not_found");
      const sources = await query<{ busy: boolean | null }>(transaction, sql`select lease_until>clock_timestamp() as busy from sheet_sources where owner_id=${context.ownerId} and year=${Number(bill.month.slice(0,4))} for update`);
      if (sources.some(source => source.busy)) throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
      await this.lock(transaction, context);
      const [locked] = await query(transaction, sql`select id from bills where owner_id=${context.ownerId} and id=${billId} for update`);
      if (!locked) fail("purchase_not_found");
      const [linked] = await query(transaction, sql`select 1 from card_invoice_bill_links where owner_id=${context.ownerId} and bill_id=${billId}`);
      if (linked) fail("purchase_bill_linked");
      const [previous] = await query<{ planKey: string | null }>(transaction, sql`select plan_key as "planKey" from bill_expense_details where owner_id=${context.ownerId} and bill_id=${billId}`);
      const keys = [input.planKey, previous?.planKey].filter((key): key is string => typeof key === "string");
      if (keys.length) {
        const pending = await query(transaction, sql`select 1 from sheet_plan_cells where owner_id=${context.ownerId} and month_start=${bill.month + "-01"}
          and key in (${sql.join(keys.map(key => sql`${key}`),sql`,`)}) and state<>'synced' limit 1`);
        if (pending.length) throw new DomainError("sheet_adjustment_pending", "Confira a linha pendente em Planejamento antes de alterar o vínculo.");
      }
      const changed = expected === 0 ? await query(transaction, sql`insert into bill_expense_details(owner_id,bill_id,plan_key,category_id,confirmed) values(${context.ownerId},${billId},${input.planKey},${categoryId},${input.confirmed}) on conflict do nothing returning revision`)
        : await query(transaction, sql`update bill_expense_details set plan_key=${input.planKey},category_id=${categoryId},confirmed=${input.confirmed},revision=revision+1 where owner_id=${context.ownerId} and bill_id=${billId} and revision=${expected} returning revision`);
      if (!changed.length) fail("purchase_stale_revision");
    });
  }
  async setBudgetTarget(context: OwnerContext, input: ExpenseBudgetTargetInput): Promise<void> {
    const month = parseYearMonth(input.month), selectedKey = key(input.key), expected = revision(input.revision);
    money(input.amountCents);
    if (month < "2027-01" || typeof input.active !== "boolean") fail();
    await this.database.transaction(async transaction => {
      await this.lock(transaction, context);
      const changed = expected === 0 ? await query(transaction, sql`insert into expense_budget_targets(owner_id,month_start,key,amount_cents,active) values(${context.ownerId},${month + "-01"},${selectedKey},${input.amountCents},${input.active}) on conflict do nothing returning revision`)
        : await query(transaction, sql`update expense_budget_targets set amount_cents=${input.amountCents},active=${input.active},revision=revision+1 where owner_id=${context.ownerId} and month_start=${month + "-01"} and key=${selectedKey} and revision=${expected} returning revision`);
      if (!changed.length) fail("purchase_stale_revision");
    });
  }
  async setCoverage(context: OwnerContext, input: ExpenseCoverageInput): Promise<void> {
    const month = parseYearMonth(input.month), selectedKey = key(input.key), expected = revision(input.revision);
    if (month < "2027-01" || typeof input.confirmed !== "boolean" || !/^[a-f0-9]{64}$/u.test(input.fingerprint)) fail();
    await this.database.transaction(async transaction => {
      await transaction.execute(sql`select id from sheet_sources where owner_id=${context.ownerId} and year=${Number(month.slice(0,4))} for share`);
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'cards-registry:' + context.ownerId},0))`);
      await this.lock(transaction, context);
      await transaction.execute(sql`select id from bank_sources where owner_id=${context.ownerId} order by id for share`);
      await transaction.execute(sql`select id from card_invoices where owner_id=${context.ownerId} order by id for share`);
      const workspace = await this.readWorkspace(transaction, context, month);
      if (workspace.fingerprints?.[selectedKey] !== input.fingerprint) fail("purchase_coverage_stale");
      const changed = expected === 0 ? await query(transaction, sql`insert into expense_month_coverage(owner_id,month_start,key,confirmed,fingerprint) values(${context.ownerId},${month + "-01"},${selectedKey},${input.confirmed},${input.fingerprint}) on conflict do nothing returning revision`)
        : await query(transaction, sql`update expense_month_coverage set confirmed=${input.confirmed},fingerprint=${input.fingerprint},revision=revision+1 where owner_id=${context.ownerId} and month_start=${month + "-01"} and key=${selectedKey} and revision=${expected} returning revision`);
      if (!changed.length) fail("purchase_stale_revision");
    });
  }
  private async state(reader: Reader, context: OwnerContext, month: string): Promise<State> {
    const observations = await query<Observation>(reader,sql`${observationSelect} where owner_id=${context.ownerId} limit 10001`);
    const adjustments = await query<Adjustment>(reader,sql`${adjustmentSelect} where owner_id=${context.ownerId} limit 10001`);
    const manual = await query<Manual>(reader,sql`${manualSelect} where owner_id=${context.ownerId} limit 10001`);
    const cards = await query<Card>(reader,sql`select id,name,source_id as "sourceId",account_id as "accountId" from payment_cards where owner_id=${context.ownerId} order by id limit 1001`);
    const sources = await query<Source>(reader,sql`select id,last_successful_sync_at as "lastSuccessfulSync",last_error as "lastError",last_completed_version as "lastCompletedVersion" from bank_sources where owner_id=${context.ownerId} limit 1001`);
    const invoices = await query<Invoice>(reader,sql`select id,card_id as "cardId",left(month_start::text,7) as month,coalesce(manual_total_cents,api_total_cents,0)::text as "amountCents",
      api_bill_id as "apiBillId",api_total_cents::text as "apiTotalCents",manual_total_cents::text as "manualTotalCents",api_observed_version as "apiObservedVersion",due_date as "dueDate"
      from card_invoices where owner_id=${context.ownerId} limit 10001`);
    const officials=await query<State["officials"][number]>(reader,sql`select source_id as "sourceId",account_id as "accountId",bill_id as "billId",left(due_date::text,7) as month,due_date as "dueDate",total_cents::text as "amountCents",currency,observed_version as "observedVersion" from bank_statement_observations where owner_id=${context.ownerId} limit 10001`);
    const previews=await query<State["previews"][number]>(reader,sql`select source_id as "sourceId",account_id as "accountId",period_key as "periodKey" from bank_open_previews where owner_id=${context.ownerId} and resolved_bill_id is null limit 10001`);
    const bills = await query<Bill>(reader,sql`select b.id as "billId",b.description,left(b.due_date::text,7) as month,coalesce(d.category_id,b.category_id) as "categoryId",
      b.amount_cents::text as "amountCents",d.plan_key as "planKey",coalesce(d.confirmed,false) as confirmed,coalesce(d.revision,0) as revision,
      exists(select 1 from card_invoice_bill_links l where l.owner_id=b.owner_id and l.bill_id=b.id) as "linkedToInvoice"
      from bills b left join bill_expense_details d on d.owner_id=b.owner_id and d.bill_id=b.id where b.owner_id=${context.ownerId} and left(b.due_date::text,7)=${month} limit 10001`);
    if ([observations,adjustments,manual,invoices,bills,officials,previews].some(rows=>rows.length>10000)||cards.length>1000||sources.length>1000) fail();
    const targetRows = await query<Omit<BudgetTarget,"amountCents"> & {amountCents:string}>(reader,sql`select key,amount_cents::text as "amountCents",revision,active from expense_budget_targets where owner_id=${context.ownerId} and month_start=${month + "-01"} order by key`);
    const targets = targetRows.map(row=>({...row,amountCents:BigInt(row.amountCents)}));
    const coverage = await query<Coverage>(reader,sql`select key,confirmed,fingerprint,revision from expense_month_coverage where owner_id=${context.ownerId} and month_start=${month + "-01"} order by key`);
    const cells = await query<State["cells"][number]>(reader,sql`select key,kind,amount_cents::text as "amountCents",state from sheet_plan_cells where owner_id=${context.ownerId} and month_start=${month + "-01"} order by key`);
    const responsibilityRows = await query<Omit<StoredPurchaseResponsibility,"amountCents"> & {amountCents:string}>(reader,sql`
      select source_id as "sourceId",account_id as "accountId",transaction_id as "transactionId",decision,label,amount_cents::text as "amountCents",basis,revision
      from purchase_responsibilities where owner_id=${context.ownerId} limit 10001`);
    const planRows = await query<Omit<PurchasePlanResponsibility,"amountCents"> & {amountCents:string}>(reader,sql`
      select coalesce(p.source_id,m.linked_source_id) as "sourceId",coalesce(p.account_id,m.linked_account_id) as "accountId",
        coalesce(p.transaction_id,m.linked_transaction_id) as "transactionId",p.id as "planId",p.card_id as "cardId",
        p.anchor_number as "installmentNumber",p.total_installments as "totalInstallments",p.active,p.third_party_label as label,p.third_party_cents::text as "amountCents"
      from installment_plans p left join manual_purchases m on m.owner_id=p.owner_id and m.id=p.manual_purchase_id
      where p.owner_id=${context.ownerId} and coalesce(p.transaction_id,m.linked_transaction_id) is not null
      union all
      select l.source_id,l.account_id,l.transaction_id,p.id,p.card_id,l.installment_number,p.total_installments,p.active,p.third_party_label,p.third_party_cents::text
      from installment_observation_links l join installment_plans p on p.owner_id=l.owner_id and p.id=l.plan_id
      where l.owner_id=${context.ownerId} limit 10001`);
    if (responsibilityRows.length>10000 || planRows.length>10000) fail();
    return { observations,adjustments,manual,cards,sources,invoices,bills,targets,coverage,cells,officials,previews,
      responsibilities:responsibilityRows.map(row=>({...row,amountCents:BigInt(row.amountCents)})),
      planResponsibilities:planRows.map(row=>({...row,amountCents:BigInt(row.amountCents)})) };
  }
  private async readWorkspace(reader: Reader, context: OwnerContext, month: string, allBankPurchases = false): Promise<SpendingWorkspace> {
    const state=await this.state(reader,context,month), today=todayInSaoPaulo(this.now());
    const sources=new Map(state.sources.map(row=>[row.id,row])), adjustments=new Map(state.adjustments.map(row=>[identity(row),row]));
    const cardMap=new Map(state.cards.map(row=>[row.id,row]));
    const linked=new Map(state.manual.filter(row=>row.linkedTransactionId!==null).map(row=>[`${row.linkedSourceId}/${row.linkedAccountId}/${row.linkedTransactionId}`,row]));
    let purchases:PurchaseView[]=state.observations.map((raw):PurchaseView=>{
      const adjustment=adjustments.get(identity(raw)), active=adjustment?.active?adjustment:undefined, manual=linked.get(identity(raw));
      const card=state.cards.find(card=>card.sourceId===raw.sourceId&&card.accountId===raw.accountId);
      const invoice=state.invoices.find(row=>row.cardId===card?.id&&row.apiBillId===raw.billId&&raw.billId!==null);
      const official=raw.billId===null?undefined:state.officials.find(row=>row.sourceId===raw.sourceId&&row.accountId===raw.accountId&&row.billId===raw.billId);
      const source=sources.get(raw.sourceId), current=this.allowed.has(raw.sourceId)&&source?.lastError===null&&source.lastSuccessfulSync!==null&&source.lastCompletedVersion===raw.observedVersion;
      const bankMonth=official?.month??raw.forecastMonth??null;
      const selectedMonth=active?.month??invoice?.month??bankMonth;
      const monthBasis:PurchaseView["monthBasis"]=active?.month?"manual":invoice||official?"official":raw.forecastMonth?"forecast":"unknown";
      const amount=active?.amountCents??raw.amountCents, amountCents=amount===null?null:BigInt(amount);
      const kind=raw.kind==="payment"?"payment":active?.kind??raw.kind, status=active?.status??raw.status;
      const manuallyConfirmed=active?.amountCents!==undefined&&active.amountCents!==null&&active.month!==null&&active.status==="POSTED"&&["purchase","refund"].includes(active.kind??"");
      const needsReview=amountCents===null||card===undefined||kind==="unknown"||(!current&&!manuallyConfirmed)
        ||status==="POSTED"&&!["official","manual"].includes(monthBasis)
        ||raw.currency!=="BRL"&&!manuallyConfirmed
        ||amountCents!==null&&(kind==="purchase"&&amountCents<0n||kind==="refund"&&amountCents>0n);
      return { id:raw.transactionId,origin:"api",sourceId:raw.sourceId,accountId:raw.accountId,observedVersion:raw.observedVersion,
        cardId:card?.id??null,cardName:card?.name??"Cartão não vinculado",description:manual?.description??raw.description??"Lançamento sem descrição",
        purchaseDate:manual?.purchaseDate??raw.purchaseDate,transactionDate:raw.transactionDate,month:selectedMonth,monthBasis,amountCents,
        reportedAmount:raw.reportedAmount,roundedToCents:raw.roundedToCents,status,kind,categoryId:active?.categoryId??providerPurchaseCategory(raw.providerCategory),providerCategory:raw.providerCategory,
        apiBillId:raw.billId,invoiceId:invoice?.id??null,installmentNumber:raw.installmentNumber,totalInstallments:raw.totalInstallments,
        current,hasOverride:active!==undefined,revision:adjustment?.revision??0,linkedManualId:manual?.id??null,needsReview,
        bankObservation:{description:raw.description,amountCents:raw.amountCents===null?null:BigInt(raw.amountCents),month:bankMonth,billId:raw.billId,currency:raw.currency,status:raw.status,kind:raw.kind,current,purchaseDate:raw.purchaseDate},
        adjustment:adjustment?{categoryId:adjustment.categoryId,amountCents:adjustment.amountCents===null?null:BigInt(adjustment.amountCents),month:adjustment.month,status:adjustment.status,kind:adjustment.kind,active:adjustment.active}:null };
    });
    for(const row of state.manual){
      if(row.linkedTransactionId!==null)continue;
      const card=cardMap.get(row.cardId), invoice=state.invoices.find(invoice=>invoice.cardId===row.cardId&&invoice.month===row.month);
      purchases.push({id:row.id,origin:"manual",sourceId:null,accountId:null,observedVersion:null,cardId:row.cardId,cardName:card?.name??"Cartão não encontrado",description:row.description,
        purchaseDate:row.purchaseDate,transactionDate:null,month:row.month,monthBasis:"manual",amountCents:row.kind==="refund"?-BigInt(row.amountCents):BigInt(row.amountCents),reportedAmount:null,roundedToCents:false,
        status:row.status,kind:row.kind,categoryId:row.categoryId,providerCategory:null,apiBillId:invoice?.apiBillId??null,invoiceId:invoice?.id??null,installmentNumber:null,totalInstallments:null,
        current:true,hasOverride:false,revision:row.revision,linkedManualId:null,needsReview:card===undefined||row.status==="POSTED"&&row.purchaseDate>today,adjustment:null});
    }
    for(const purchase of purchases.filter(row=>row.origin==="api")) {
      const stored=state.responsibilities.find(row=>identity(row)===`${purchase.sourceId}/${purchase.accountId}/${purchase.id}`);
      const fingerprint=createHash("sha256").update(JSON.stringify({basis:purchaseResponsibilityBasis(purchase),
        effective:[purchase.amountCents?.toString()??null,purchase.month,purchase.kind],current:purchase.bankObservation?.current??false})).digest("hex");
      purchase.responsibility=resolvePurchaseResponsibility(purchase,stored,state.planResponsibilities,fingerprint);
    }
    const subscriptions = await new PgSubscriptionsRepository(this.database).readSnapshot(reader, context);
    const occurrences = subscriptionOccurrences(subscriptions, purchases, month);
    purchases = inheritSubscriptionResponsibilities(purchases, occurrences);
    for (const purchase of purchases) {
      if (purchase.responsibility?.basis !== "subscription") continue;
      const occurrence = occurrences.find(row => row.cardId === purchase.cardId && row.purchaseIds.includes(purchase.id));
      const subscription = subscriptions.find(row => row.id === occurrence?.subscriptionId);
      purchase.responsibility = { ...purchase.responsibility, fingerprint: createHash("sha256").update(JSON.stringify({ basis: purchase.responsibility.fingerprint,
        subscription: subscription?.id, revision: subscription?.revision, amount: purchase.responsibility.thirdPartyCents.toString() })).digest("hex") };
    }
    const selected=purchases.filter(row=>allBankPurchases&&row.origin==="api"||row.month===month||row.month===null).sort((a,b)=>(b.purchaseDate??"").localeCompare(a.purchaseDate??"")||`${a.origin}/${a.sourceId}/${a.accountId}/${a.id}`.localeCompare(`${b.origin}/${b.sourceId}/${b.accountId}/${b.id}`));
    const directExpenses=state.bills.map(row=>({...row,amountCents:BigInt(row.amountCents)}));
    const invoiceTotals:SpendingInvoiceTotal[]=state.invoices.filter(row=>row.month===month).map(row=>{
      const card=cardMap.get(row.cardId);
      if(!card)fail();
      const source=sources.get(card.sourceId??"");
      const observationCurrent=(official:State["officials"][number])=>this.allowed.has(official.sourceId)&&source?.lastError===null
        &&source.lastSuccessfulSync!==null&&source.lastCompletedVersion>0&&source.lastCompletedVersion===official.observedVersion&&official.currency==="BRL";
      const accountRows=state.officials.filter(official=>official.sourceId===card.sourceId&&official.accountId===card.accountId);
      const candidates=accountRows.filter(official=>official.month===month&&observationCurrent(official));
      const matched=accountRows.find(official=>official.billId===row.apiBillId);
      const apiCurrent=matched!==undefined&&observationCurrent(matched)&&matched.observedVersion===row.apiObservedVersion
        &&matched.amountCents===row.apiTotalCents&&matched.dueDate===row.dueDate;
      const ambiguous=candidates.length>1||matched!==undefined&&matched.month!==month||row.apiBillId===null&&candidates.length>0
        ||row.apiBillId!==null&&candidates.some(official=>official.billId!==row.apiBillId);
      const partial=state.previews.some(preview=>preview.sourceId===card.sourceId&&preview.accountId===card.accountId&&[month,"unassigned"].includes(preview.periodKey));
      return {id:row.id,cardId:row.cardId,amountCents:BigInt(row.amountCents),month:row.month,apiBillId:row.apiBillId,
        manualAmountCents:row.manualTotalCents===null?null:BigInt(row.manualTotalCents),
        current:row.manualTotalCents!==null||apiCurrent,
        needsReview:ambiguous||row.manualTotalCents===null&&(!apiCurrent||partial||row.apiTotalCents===null)};
    }).sort((a,b)=>a.id.localeCompare(b.id));
    const fingerprints:Record<string,string>={};
    for(const envelope of EXPENSE_PLAN_KEYS){
      const effectPurchases=envelope==="cartao"?selected.filter(row=>row.kind!=="payment").map(row=>({id:`${row.origin}/${row.sourceId}/${row.accountId}/${row.id}`,cardId:row.cardId,amount:row.amountCents?.toString()??null,
        category:row.categoryId,month:row.month,basis:row.monthBasis,status:row.status,kind:row.kind,current:row.current||row.hasOverride&&!row.needsReview,override:row.hasOverride,linked:row.linkedManualId,review:row.needsReview,invoice:row.invoiceId,
        responsibility:row.responsibility?{decision:row.responsibility.decision,basis:row.responsibility.basis,label:row.responsibility.label,
          amount:row.responsibility.thirdPartyCents.toString(),review:row.responsibility.needsReview,revision:row.responsibility.revision,plan:row.responsibility.planId}:null})).sort((a,b)=>a.id.localeCompare(b.id)):[];
      const effectBills=directExpenses.filter(row=>(row.planKey??"adicionais")===envelope).map(row=>({id:row.billId,amount:row.amountCents.toString(),category:row.categoryId,key:row.planKey,confirmed:row.confirmed,invoice:row.linkedToInvoice})).sort((a,b)=>a.id.localeCompare(b.id));
      const effectInvoices=envelope==="cartao"?invoiceTotals.map(row=>({...row,amountCents:row.amountCents.toString(),manualAmountCents:row.manualAmountCents?.toString()??null})):[];
      const target=state.targets.find(row=>row.key===envelope);
      const material={month,key:envelope,purchases:effectPurchases,bills:effectBills,invoices:effectInvoices,
        cards:envelope==="cartao"?state.cards.map(row=>({id:row.id,source:row.sourceId,account:row.accountId})):[],
        target:target?.active?target.amountCents.toString():null,cells:state.cells.filter(row=>row.key===envelope)};
      fingerprints[envelope]=createHash("sha256").update(JSON.stringify(material)).digest("hex");
    }
    const notices:string[]=[];
    if(selected.some(row=>row.needsReview))notices.push("Há lançamentos com valor, vínculo, competência ou atualização pendentes de revisão.");
    if(selected.some(row=>row.status==="PENDING"))notices.push("Lançamentos pendentes não compõem o consumo confirmado.");
    if(selected.some(row=>row.kind==="unknown"))notices.push("Créditos sem classificação não foram tratados automaticamente como estorno ou receita.");
    if(selected.some(row=>row.responsibility?.needsReview))notices.push("Há atribuições de terceiros a conferir após mudança na compra ou no vínculo. A compra bruta foi preservada.");
    return {month,purchases:selected,bankPurchases:purchases.filter(row=>row.origin==="api"),directExpenses,targets:state.targets,coverage:state.coverage,notices,fingerprints,invoiceTotals,
      cardResponsibilities:calculateCardResponsibilities(purchases,month),
      planningCells:state.cells.map(row=>({key:row.key,kind:row.kind,month,amountCents:BigInt(row.amountCents),state:row.state}))};
  }
  async workspace(context: OwnerContext, month: string): Promise<SpendingWorkspace> {
    parseYearMonth(month);
    return this.database.transaction(transaction=>this.readWorkspace(transaction,context,month),{isolationLevel:"repeatable read"});
  }
  async listBankPurchases(context: OwnerContext, month: string): Promise<PurchaseView[]> {
    parseYearMonth(month);
    return this.database.transaction(async transaction=>(await this.readWorkspace(transaction,context,month,true)).purchases.filter(row=>row.origin==="api"),{isolationLevel:"repeatable read"});
  }
}
