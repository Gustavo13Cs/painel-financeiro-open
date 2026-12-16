import "server-only";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import { lockAndReplayQuickPayment, staleQuickPayment, undoQuickReceipt } from "@/server/db/quick-payments";
import { quickPayments } from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import type {
  CardInvoiceView, CardPaymentInput, CardRecord, CardsRepository, CardsWorkspace,
  ConfirmCardCoverageInput, CreateCardInput, CreateManualInvoiceInput, InvoiceOverrideInput,
  LinkOfficialInput, ReconcileCardBillInput, UpdateCardInput, BankPaymentView, ResolveBankPaymentInput, UndoCardPaymentInput,
} from "../application/cards-repository";
import { cardAmount, cardCycleDay, cardError, cardName, cardRevision, cardUuid, invoiceBalance } from "../domain/card-invoice";
import { bankPaymentHash, bankPaymentId, equivalentReceipt, paidBillFromCycles, storedBillPayments, type BillPaymentEvidence, type PaymentReceipt } from "../domain/bank-payments";

type Reader = Pick<Database, "execute">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type CardRow = {
  id: string; name: string; closing_day: number | null; due_day: number | null;
  source_id: string | null; account_id: string | null; revision: number;
  operation_key: string; creation_payload: Record<string, string | number | null>;
};
type InvoiceRow = {
  id: string; card_id: string; month_start: string; due_date: string; closing_date: string | null;
  api_bill_id: string | null; api_total_cents: string | null; api_observed_version: number | null;
  manual_total_cents: string | null; revision: number; operation_key: string | null;
  creation_payload: Record<string, string | number | null>;
};
type SourceRow = { id: string; last_error: string | null; last_completed_version: number; last_successful_sync_at: Date | null };
type Observation = {
  source_id: string; account_id: string; bill_id: string; account_label: string;
  total_cents: string; due_date: string; closing_date: string | null; currency: string; observed_version: number;
  payments: unknown;
};
type Preview = { source_id: string; account_id: string; period_key: string; account_label: string; resolved_bill_id: string | null };
type PaymentRow = { invoice_id: string; paid_cents: string; linked_bill_id: string | null; quick_payment_blocked: boolean };
type CoverageRow = { card_ids: string[]; confirmed: boolean; revision: number };
type UnpaidCheck = { invoice_id: string; amount_cents: string; due_date: string; checked_on: string; revision: number };
type BankPaymentRow = {
  source_id: string; account_id: string; payment_id: string; reporting_bill_id: string; invoice_id: string | null;
  amount_cents: string; paid_on: string; payload_hash: string; observed_version: number;
  state: "recognized" | "matched_manual" | "review" | "ignored"; manual_operation_key: string | null; manual_decision: boolean; revision: number;
};
type State = { cards: CardRow[]; invoices: InvoiceRow[]; sources: SourceRow[]; observations: Observation[]; previews: Preview[]; payments: PaymentRow[]; checks: UnpaidCheck[]; bankPayments: BankPaymentRow[]; receipts: PaymentReceipt[] };

async function query<T>(reader: Reader, statement: SQL): Promise<T[]> {
  return (await reader.execute(statement)).rows as T[];
}
function samePayload(first: Record<string, string | number | null>, second: Record<string, string | number | null>) {
  const keys = Object.keys(first).sort();
  return keys.length === Object.keys(second).length && keys.every(key => first[key] === second[key]);
}
function record(row: CardRow): CardRecord {
  return { id: row.id, name: row.name, closingDay: row.closing_day, dueDay: row.due_day,
    sourceId: row.source_id, accountId: row.account_id, revision: row.revision };
}
function receiptKey(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) cardError("card_bank_payment_invalid");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) ? value.toLowerCase() : value;
}

/** Local obligations and liquidations. Provider observations remain immutable evidence in banking. */
export class PgCardsRepository implements CardsRepository {
  private readonly allowedSourceIds: Set<string>;
  constructor(private readonly database: Database, allowedSourceIds: readonly string[] = [], private readonly now = () => new Date()) {
    this.allowedSourceIds = new Set(allowedSourceIds.map(cardUuid));
  }

  private async registryLock(transaction: Transaction, context: OwnerContext) {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'cards-registry:' + context.ownerId}, 0))`);
  }

  private async guardSheetLeases(transaction: Transaction, context: OwnerContext, months: readonly string[] | null) {
    const relevant = months?.filter(month => month >= "2027-01");
    if (relevant?.length === 0) return;
    const years = relevant ? [...new Set(relevant.map(month => Number(month.slice(0, 4))))].sort() : null;
    const sources = await query<{ busy: boolean | null }>(transaction, sql`
      select lease_until > clock_timestamp() as busy from sheet_sources
      where owner_id=${context.ownerId} and ${years ? sql`year in (${sql.join(years.map(year => sql`${year}`), sql`, `)})` : sql`year >= 2027`}
      order by year for update`);
    if (sources.some(source => source.busy)) throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
  }

  private async guardProjection(transaction: Transaction, context: OwnerContext, months: readonly string[] | null) {
    const relevant = months?.filter(month => month >= "2027-01");
    if (relevant?.length === 0) return;
    await this.guardSheetLeases(transaction, context, relevant ?? null);
    const pending = await query(transaction, sql`select 1 from sheet_plan_cells where owner_id=${context.ownerId}
      and key='cartao' and state <> 'synced'
      and ${relevant ? sql`month_start in (${sql.join(relevant.map(month => sql`${month + "-01"}::date`), sql`, `)})` : sql`month_start >= date '2027-01-01'`} limit 1`);
    if (pending.length) throw new DomainError("sheet_adjustment_pending", "Há uma alteração de Cartão pendente ou em conflito. Confira Planejamento antes de continuar.");
  }

  async createCard(context: OwnerContext, input: CreateCardInput): Promise<CardRecord> {
    const key = cardUuid(input.idempotencyKey);
    const payload = { name: cardName(input.name), closingDay: cardCycleDay(input.closingDay), dueDay: cardCycleDay(input.dueDay) };
    return this.database.transaction(async transaction => {
      await this.guardSheetLeases(transaction, context, null);
      const confirmedMonths = await query<{ month: string }>(transaction, sql`
        select to_char(month_start, 'YYYY-MM') as month from card_month_coverage
        where owner_id=${context.ownerId} and confirmed = true and month_start >= date '2027-01-01'`);
      if (confirmedMonths.length) await this.guardProjection(transaction, context, confirmedMonths.map(row => row.month));
      await this.registryLock(transaction, context);
      const [previous] = await query<CardRow>(transaction, sql`select * from payment_cards where owner_id=${context.ownerId} and operation_key=${key}`);
      if (previous) {
        if (!samePayload(previous.creation_payload, payload)) cardError("card_idempotency_conflict");
        return record(previous);
      }
      const [count] = await query<{ total: string }>(transaction, sql`select count(*)::text as total from payment_cards where owner_id=${context.ownerId}`);
      if (BigInt(count?.total ?? "0") >= 1000n) cardError("card_invalid_data");
      const [created] = await query<CardRow>(transaction, sql`insert into payment_cards
        (owner_id,operation_key,name,closing_day,due_day,creation_payload)
        values (${context.ownerId},${key},${payload.name},${payload.closingDay},${payload.dueDay},${JSON.stringify(payload)}::jsonb) returning *`);
      if (!created) cardError("card_invalid_data");
      return record(created);
    });
  }

  async updateCard(context: OwnerContext, input: UpdateCardInput): Promise<void> {
    const id = cardUuid(input.cardId), revision = cardRevision(input.revision);
    const name = cardName(input.name), closingDay = cardCycleDay(input.closingDay), dueDay = cardCycleDay(input.dueDay);
    const changed = await query(this.database, sql`update payment_cards set name=${name},closing_day=${closingDay},due_day=${dueDay},revision=revision+1
      where owner_id=${context.ownerId} and id=${id} and revision=${revision} returning id`);
    if (!changed.length) cardError("card_stale_revision");
  }

  async createManualInvoice(context: OwnerContext, input: CreateManualInvoiceInput): Promise<{ id: string }> {
    const cardId = cardUuid(input.cardId), key = cardUuid(input.idempotencyKey), month = parseYearMonth(input.month);
    const dueDate = parseLocalDate(input.dueDate), closingDate = input.closingDate == null ? null : parseLocalDate(input.closingDate);
    cardAmount(input.amountCents);
    if (dueDate.slice(0, 7) !== month) cardError("card_invalid_data");
    const payload = { cardId, month, amountCents: input.amountCents.toString(), dueDate, closingDate };
    return this.database.transaction(async transaction => {
      await this.guardProjection(transaction, context, [month]);
      await this.registryLock(transaction, context);
      const [previous] = await query<InvoiceRow>(transaction, sql`select * from card_invoices where owner_id=${context.ownerId} and operation_key=${key}`);
      if (previous) {
        if (!samePayload(previous.creation_payload, payload)) cardError("card_idempotency_conflict");
        return { id: previous.id };
      }
      const [card] = await query(transaction, sql`select id from payment_cards where owner_id=${context.ownerId} and id=${cardId} for update`);
      if (!card) cardError("card_not_found");
      const [existing] = await query(transaction, sql`select id from card_invoices where owner_id=${context.ownerId} and card_id=${cardId} and month_start=${month + "-01"}`);
      if (existing) cardError("card_invoice_exists");
      const [created] = await query<{ id: string }>(transaction, sql`insert into card_invoices
        (owner_id,card_id,month_start,due_date,closing_date,manual_total_cents,operation_key,creation_payload)
        values (${context.ownerId},${cardId},${month + "-01"},${dueDate},${closingDate},${input.amountCents},${key},${JSON.stringify(payload)}::jsonb) returning id`);
      if (!created) cardError("card_invalid_data");
      return created;
    });
  }

  private async invoice(reader: Reader, context: OwnerContext, id: string, lock = false) {
    const [invoice] = await query<InvoiceRow>(reader, sql`select * from card_invoices where owner_id=${context.ownerId} and id=${id} ${lock ? sql`for update` : sql``}`);
    if (!invoice) cardError("card_invoice_not_found");
    return invoice;
  }

  async setInvoiceOverride(context: OwnerContext, input: InvoiceOverrideInput): Promise<void> {
    const id = cardUuid(input.invoiceId), revision = cardRevision(input.revision);
    if (input.amountCents !== null) cardAmount(input.amountCents);
    await this.database.transaction(async transaction => {
      const before = await this.invoice(transaction, context, id);
      await this.guardProjection(transaction, context, [before.month_start.slice(0, 7)]);
      const invoice = await this.invoice(transaction, context, id, true);
      if (invoice.revision !== revision || invoice.month_start !== before.month_start) cardError("card_stale_revision");
      if (input.amountCents === null && invoice.api_bill_id === null) cardError("card_official_unavailable");
      await transaction.execute(sql`update card_invoices set manual_total_cents=${input.amountCents},revision=revision+1 where owner_id=${context.ownerId} and id=${id}`);
    });
  }

  private observationCurrent(observation: Observation, sources: Map<string, SourceRow>) {
    const source = sources.get(observation.source_id);
    return this.allowedSourceIds.has(observation.source_id) && source !== undefined && source.last_error === null
      && source.last_successful_sync_at !== null && source.last_completed_version > 0
      && observation.observed_version === source.last_completed_version && observation.currency === "BRL";
  }

  async linkOfficial(context: OwnerContext, input: LinkOfficialInput): Promise<void> {
    const id = cardUuid(input.invoiceId), billId = cardUuid(input.billId), revision = cardRevision(input.revision);
    await this.database.transaction(async transaction => {
      const before = await this.invoice(transaction, context, id);
      const preliminary = await this.readState(transaction, context);
      const card = preliminary.cards.find(card => card.id === before.card_id);
      const observation = preliminary.observations.find(row => row.source_id === card?.source_id && row.account_id === card.account_id && row.bill_id === billId);
      if (!observation || !this.observationCurrent(observation, new Map(preliminary.sources.map(source => [source.id, source])))) cardError("card_official_unavailable");
      const month = observation.due_date.slice(0, 7);
      await this.guardProjection(transaction, context, [before.month_start.slice(0, 7), month]);
      await this.registryLock(transaction, context);
      const invoice = await this.invoice(transaction, context, id, true);
      if (invoice.revision !== revision || invoice.month_start !== before.month_start) cardError("card_stale_revision");
      const state = await this.readState(transaction, context);
      const latest = state.observations.find(row => row.source_id === card?.source_id && row.account_id === card.account_id && row.bill_id === billId);
      const sources = new Map(state.sources.map(source => [source.id, source]));
      if (!latest || !this.observationCurrent(latest, sources) || latest.due_date.slice(0, 7) !== month) cardError("card_official_unavailable");
      const candidates = state.observations.filter(row => row.source_id === latest.source_id && row.account_id === latest.account_id
        && row.due_date.slice(0, 7) === month && this.observationCurrent(row, sources));
      if (candidates.length !== 1 || (invoice.api_bill_id !== null && invoice.api_bill_id !== billId)
        || state.invoices.some(row => row.id !== id && row.card_id === invoice.card_id && (row.month_start.slice(0, 7) === month || row.api_bill_id === billId))) cardError("card_official_ambiguous");
      await transaction.execute(sql`update card_invoices set month_start=${month + "-01"},due_date=${latest.due_date},closing_date=${latest.closing_date},
        api_bill_id=${billId},api_total_cents=${latest.total_cents}::bigint,api_observed_version=${latest.observed_version},revision=revision+1
        where owner_id=${context.ownerId} and id=${id}`);
    });
  }

  private async readState(reader: Reader, context: OwnerContext): Promise<State> {
    const cards = await query<CardRow>(reader, sql`select * from payment_cards where owner_id=${context.ownerId} order by id limit 1001`);
    const invoices = await query<InvoiceRow>(reader, sql`select * from card_invoices where owner_id=${context.ownerId} order by due_date,id limit 10001`);
    const sources = await query<SourceRow>(reader, sql`select id,last_error,last_completed_version,last_successful_sync_at from bank_sources where owner_id=${context.ownerId} limit 1001`);
    const observations = await query<Observation>(reader, sql`select source_id,account_id,bill_id,account_label,total_cents::text,due_date,closing_date,currency,observed_version,payments
      from bank_statement_observations where owner_id=${context.ownerId} limit 10001`);
    const previews = await query<Preview>(reader, sql`select source_id,account_id,period_key,account_label,resolved_bill_id from bank_open_previews where owner_id=${context.ownerId} and resolved_bill_id is null limit 10001`);
    if (cards.length > 1000 || invoices.length > 10000 || sources.length > 1000 || observations.length > 10000 || previews.length > 10000) cardError("card_invalid_data");
    const sourceIds = [...this.allowedSourceIds];
    const activeSource = sourceIds.length ? sql`p.source_id in (${sql.join(sourceIds.map(id => sql`${id}::uuid`), sql`, `)})` : sql`false`;
    // A disabled source cannot contribute amounts to the workspace. Its evidence
    // can still make a one-tap confirmation or reversal unsafe.
    const payments = await query<PaymentRow>(reader, sql`select i.id as invoice_id,
      (coalesce((select sum(p.amount_cents) from card_invoice_payments p where p.owner_id=i.owner_id and p.invoice_id=i.id),0)
       +coalesce((select sum(p.amount_cents) from card_invoice_bill_links l join bill_payments p on p.owner_id=l.owner_id and p.bill_id=l.bill_id
         where l.owner_id=i.owner_id and l.invoice_id=i.id),0))::text as paid_cents,
      (select l.bill_id from card_invoice_bill_links l where l.owner_id=i.owner_id and l.invoice_id=i.id) as linked_bill_id,
      exists(select 1 from card_bank_payments p where p.owner_id=i.owner_id and p.invoice_id=i.id
        and (p.state='review' or (p.state='recognized' and not (${activeSource})))) as quick_payment_blocked
      from card_invoices i where i.owner_id=${context.ownerId}`);
    const checks = await query<UnpaidCheck>(reader, sql`select invoice_id,amount_cents::text,due_date,checked_on,revision from card_invoice_checks where owner_id=${context.ownerId}`);
    const bankPayments = sourceIds.length ? await query<BankPaymentRow>(reader, sql`select * from card_bank_payments p where owner_id=${context.ownerId}
      and ${activeSource} order by source_id,account_id,payment_id limit 10001`) : [];
    const receiptRows = await query<{ operation_key: string; invoice_id: string; amount_cents: string; paid_on: string }>(reader, sql`
      select operation_key::text,invoice_id,amount_cents::text,paid_on from card_invoice_payments where owner_id=${context.ownerId}
      union all select p.idempotency_key,l.invoice_id,p.amount_cents::text,p.paid_on from bill_payments p
      join card_invoice_bill_links l on l.owner_id=p.owner_id and l.bill_id=p.bill_id where p.owner_id=${context.ownerId} limit 100001`);
    if (bankPayments.length > 10000 || receiptRows.length > 100000) cardError("card_invalid_data");
    const receipts = receiptRows.map(row => ({ operationKey: receiptKey(row.operation_key), invoiceId: row.invoice_id, amountCents: BigInt(row.amount_cents), paidOn: row.paid_on }));
    return { cards, invoices, sources, observations, previews, payments, checks, bankPayments, receipts };
  }

  private invoiceViews(state: State, today: string): CardInvoiceView[] {
    const sources = new Map(state.sources.map(source => [source.id, source]));
    const payments = new Map(state.payments.map(payment => [payment.invoice_id, payment]));
    return state.invoices.map(invoice => {
      const card = state.cards.find(card => card.id === invoice.card_id);
      if (!card) cardError("card_invalid_data");
      const month = invoice.month_start.slice(0, 7);
      const all = state.observations.filter(row => row.source_id === card.source_id && row.account_id === card.account_id);
      const official = all.find(row => row.bill_id === invoice.api_bill_id);
      const candidates = all.filter(row => row.due_date.slice(0, 7) === month && this.observationCurrent(row, sources));
      const apiAmountCents = invoice.api_total_cents === null ? null : BigInt(invoice.api_total_cents);
      const manualAmountCents = invoice.manual_total_cents === null ? null : BigInt(invoice.manual_total_cents);
      const amountCents = manualAmountCents ?? apiAmountCents ?? 0n;
      const current = invoice.api_bill_id === null ? manualAmountCents !== null : official !== undefined
        && this.observationCurrent(official, sources) && invoice.api_observed_version === official.observed_version
        && invoice.api_total_cents === official.total_cents && invoice.due_date === official.due_date;
      const ambiguous = candidates.length > 1 || (official !== undefined && official.due_date.slice(0, 7) !== month)
        || (invoice.api_bill_id === null && candidates.length > 0)
        || (invoice.api_bill_id !== null && candidates.some(row => row.bill_id !== invoice.api_bill_id));
      const preview = state.previews.some(row => row.source_id === card.source_id && row.account_id === card.account_id
        && (row.period_key === month || row.period_key === "unassigned"));
      const manualPaidCents = BigInt(payments.get(invoice.id)?.paid_cents ?? "0");
      const recognized = state.bankPayments.filter(payment => payment.invoice_id === invoice.id && payment.state === "recognized");
      const apiPaidCents = recognized.reduce((sum, payment) => sum + BigInt(payment.amount_cents), 0n);
      const paidCents = manualPaidCents + apiPaidCents;
      const lastPaidOn = [...state.receipts.filter(receipt => receipt.invoiceId === invoice.id).map(receipt => receipt.paidOn), ...recognized.map(payment => payment.paid_on)].sort().at(-1) ?? null;
      const paymentOrigin = manualPaidCents > 0n ? apiPaidCents > 0n ? "mixed" as const : "manual" as const : apiPaidCents > 0n ? "api" as const : null;
      const linkedBillId = payments.get(invoice.id)?.linked_bill_id ?? null;
      // The provider reports an invoice total, not its outstanding bank balance.
      // A local amount override does not establish whether it was already paid.
      const check = state.checks.find(check => check.invoice_id === invoice.id);
      const checked = check !== undefined && check.amount_cents === amountCents.toString() && check.due_date === invoice.due_date && check.checked_on <= today;
      const unconfirmed = invoice.api_bill_id !== null && amountCents > 0n && paidCents === 0n && linkedBillId === null && !checked;
      const paymentReview = manualPaidCents === 0n && state.bankPayments.some(payment => payment.invoice_id === invoice.id && payment.state === "review");
      let needsReview = ambiguous || paymentReview || (manualAmountCents === null && (!current || (preview && !checked && paidCents === 0n) || apiAmountCents === null));
      const balance = invoiceBalance(amountCents, paidCents, invoice.due_date, today, needsReview);
      needsReview ||= balance.overpaidCents > 0n;
      const quickPaymentBlocked = (invoice.api_bill_id !== null && !current)
        || payments.get(invoice.id)?.quick_payment_blocked
        || recognized.some(payment => payment.paid_on === today && BigInt(payment.amount_cents) === balance.remainingCents);
      return { id: invoice.id, cardId: card.id, cardName: card.name, month, amountCents, apiAmountCents, manualAmountCents,
        dueDate: invoice.due_date, closingDate: invoice.closing_date, apiBillId: invoice.api_bill_id,
        revision: invoice.revision, paidCents, ...balance, paymentOrigin, lastPaidOn,
        paymentStatus: unconfirmed && !needsReview ? "unconfirmed" : balance.paymentStatus,
        overdue: !unconfirmed && balance.overdue, current, needsReview, linkedBillId, quickPaymentBlocked,
        apiConnected: card.source_id !== null,
        paymentCheckedOn: checked ? check.checked_on : null, paymentCheckRevision: check?.revision ?? 0,
        canConfirmUnpaid: !checked && invoice.api_bill_id !== null && amountCents > 0n && paidCents === 0n && !ambiguous && (manualAmountCents !== null || current && apiAmountCents !== null) };
    });
  }

  async confirmUnpaid(context: OwnerContext, input: { invoiceId: string; revision: number; checkRevision: number; confirmedOn: string; confirmed: true }): Promise<void> {
    const id = cardUuid(input.invoiceId), expected = cardRevision(input.revision), checkRevision = cardRevision(input.checkRevision, true);
    const checkedOn = parseLocalDate(input.confirmedOn), today = todayInSaoPaulo(this.now());
    if (input.confirmed !== true || checkedOn > today) cardError("card_invalid_data");
    await this.database.transaction(async transaction => {
      const [invoice] = await query<InvoiceRow>(transaction, sql`select * from card_invoices where owner_id=${context.ownerId} and id=${id} for update`);
      if (!invoice) cardError("card_invoice_not_found");
      if (invoice.revision !== expected) cardError("card_stale_revision");
      const state=await this.readState(transaction, context);
      // The owner checks the displayed total/due date. A parallel preview alone is
      // a detail-coverage issue; it must not force a frozen manual amount override.
      const view = this.invoiceViews({...state,previews:[]}, today).find(row => row.id === id);
      if (!view || view.paidCents > 0n || view.amountCents <= 0n || view.needsReview) cardError("card_payment_needs_review");
      const changed = checkRevision === 0 ? await query(transaction, sql`insert into card_invoice_checks(owner_id,invoice_id,amount_cents,due_date,checked_on) values(${context.ownerId},${id},${view.amountCents},${view.dueDate},${checkedOn}) on conflict do nothing returning revision`)
        : await query(transaction, sql`update card_invoice_checks set amount_cents=${view.amountCents},due_date=${view.dueDate},checked_on=${checkedOn},revision=revision+1 where owner_id=${context.ownerId} and invoice_id=${id} and revision=${checkRevision} returning revision`);
      if (!changed.length) cardError("card_stale_revision");
    });
  }

  async pay(context: OwnerContext, input: CardPaymentInput): Promise<void> {
    const id = cardUuid(input.invoiceId), key = cardUuid(input.idempotencyKey);
    cardAmount(input.amountCents, true);
    const paidOn = parseLocalDate(input.paidOn), today = todayInSaoPaulo(this.now());
    if (paidOn > today || (input.quick && paidOn !== today)) cardError("card_invalid_data");
    await this.database.transaction(async transaction => {
      if (await lockAndReplayQuickPayment(transaction, context.ownerId, key, "invoice", id, input)) return;
      const oldReceipts = await query<{ invoice_id: string | null; amount_cents: string; paid_on: string }>(transaction, sql`
        select l.invoice_id,p.amount_cents::text,p.paid_on from bill_payments p
        left join card_invoice_bill_links l on l.owner_id=p.owner_id and l.bill_id=p.bill_id
        where p.owner_id=${context.ownerId} and lower(p.idempotency_key)=${key} limit 2`);
      if (oldReceipts.length) {
        const [old] = oldReceipts;
        const duplicate = await query(transaction, sql`select 1 from card_invoice_payments where owner_id=${context.ownerId} and operation_key=${key} limit 1`);
        if (input.quick || oldReceipts.length !== 1 || duplicate.length || old?.invoice_id !== id
          || BigInt(old.amount_cents) !== input.amountCents || old.paid_on !== paidOn) cardError("card_idempotency_conflict");
        return;
      }
      const replay = async () => {
        const [previous] = await query<{ invoice_id: string; amount_cents: string; paid_on: string }>(transaction, sql`
          select invoice_id,amount_cents::text,paid_on from card_invoice_payments where owner_id=${context.ownerId} and operation_key=${key}`);
        if (!previous) return false;
        if (input.quick || previous.invoice_id !== id || BigInt(previous.amount_cents) !== input.amountCents || previous.paid_on !== paidOn) cardError("card_idempotency_conflict");
        return true;
      };
      if (await replay()) return;
      await this.invoice(transaction, context, id, true);
      if (await replay()) return;
      const state = await this.readState(transaction, context);
      const equivalents = state.bankPayments.filter(payment => payment.invoice_id === id && ["recognized", "review"].includes(payment.state)
        && BigInt(payment.amount_cents) === input.amountCents && payment.paid_on === paidOn);
      // Only the explicit form can associate a receipt with existing bank evidence.
      if (input.quick && equivalents.length) cardError("card_payment_needs_review");
      for (const payment of equivalents) {
        const changed: BankPaymentRow = { ...payment, state: equivalents.length === 1 ? "matched_manual" : "review",
          manual_operation_key: equivalents.length === 1 ? key : null, manual_decision: equivalents.length === 1 };
        await this.saveBankPayment(transaction, context, changed, payment);
        state.bankPayments[state.bankPayments.indexOf(payment)] = changed;
      }
      // A local confirmation takes priority over unresolved bank evidence and parallel detail previews.
      // It still cannot bypass a conflicting total or ambiguous invoice identity.
      const view = this.invoiceViews(input.quick ? state : {
        ...state, previews: [], bankPayments: state.bankPayments.filter(payment => payment.state !== "review"),
      }, today).find(invoice => invoice.id === id);
      if (!view) cardError("card_invoice_not_found");
      if (view.needsReview) cardError("card_payment_needs_review");
      if (input.quick && (view.quickPaymentBlocked || (view.paymentStatus !== "unpaid" && view.paymentStatus !== "partial"))) cardError("card_payment_needs_review");
      if (input.quick && input.amountCents !== view.remainingCents) staleQuickPayment();
      if (input.amountCents > view.remainingCents) cardError("card_payment_exceeds_balance");
      const inserted = await query(transaction, sql`insert into card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on)
        values (${context.ownerId},${key},${id},${input.amountCents},${paidOn}) on conflict do nothing returning operation_key`);
      if (!inserted.length) { if (await replay()) return; cardError("card_idempotency_conflict"); }
      if (input.quick) {
        await transaction.insert(quickPayments).values({
          ownerId: context.ownerId, operationKey: key, kind: "invoice", targetId: id, linkedBillId: view.linkedBillId,
          amountCents: input.amountCents, totalCents: view.amountCents, paidOn,
        });
      }
      await transaction.execute(sql`update card_invoices set revision=revision+1 where owner_id=${context.ownerId} and id=${id}`);
    });
  }

  async undoQuickPayment(context: OwnerContext, input: UndoCardPaymentInput): Promise<void> {
    const id = cardUuid(input.invoiceId), key = cardUuid(input.idempotencyKey);
    const { ownerId } = context;
    await this.database.transaction(transaction =>
      undoQuickReceipt(transaction, ownerId, key, "invoice", id, async payment => {
        await this.invoice(transaction, context, id, true);
        // Include disabled connections. A known bank match must survive a configuration change.
        const evidence = await query(transaction, sql`select 1 from card_bank_payments where owner_id=${ownerId}
          and manual_operation_key=${key} limit 1`);
        if (evidence.length) cardError("card_payment_needs_review");
        const state = await this.readState(transaction, context);
        const view = this.invoiceViews(state, todayInSaoPaulo(this.now())).find(invoice => invoice.id === id);
        if (view?.quickPaymentBlocked) cardError("card_payment_needs_review");
        if (!view || view.needsReview || view.paymentStatus !== "paid" || view.amountCents !== payment.totalCents
          || view.linkedBillId !== payment.linkedBillId) staleQuickPayment();
        const removed = await query(transaction, sql`delete from card_invoice_payments
          where owner_id=${ownerId} and operation_key=${key} and invoice_id=${id}
            and amount_cents=${payment.amountCents} and paid_on=${payment.paidOn} returning operation_key`);
        if (!removed.length) staleQuickPayment();
        await transaction.execute(sql`update card_invoices set revision=revision+1 where owner_id=${ownerId} and id=${id}`);
      }));
  }

  async reconcileBill(context: OwnerContext, input: ReconcileCardBillInput): Promise<void> {
    const id = cardUuid(input.invoiceId), billId = cardUuid(input.billId);
    if (input.confirmed !== true) cardError("card_invalid_data");
    await this.database.transaction(async transaction => {
      const before = await this.invoice(transaction, context, id);
      const [beforeBill] = await query<{ due_date: string }>(transaction, sql`select due_date from bills where owner_id=${context.ownerId} and id=${billId}`);
      if (!beforeBill) cardError("card_bill_not_found");
      await this.guardProjection(transaction, context, [before.month_start.slice(0, 7), beforeBill.due_date.slice(0, 7)]);
      const [bill] = await query<{ direct_purchase: boolean }>(transaction, sql`select purchase_date is not null as direct_purchase
        from bills where owner_id=${context.ownerId} and id=${billId} for update`);
      if (!bill) cardError("card_bill_not_found");
      if (bill.direct_purchase) cardError("card_bill_direct_purchase");
      const invoice = await this.invoice(transaction, context, id, true);
      if (invoice.month_start !== before.month_start) cardError("card_stale_revision");
      const duplicate = await query(transaction, sql`select 1 from bill_payments p
        join card_invoice_payments c on c.owner_id=p.owner_id and c.operation_key::text=lower(p.idempotency_key)
        where p.owner_id=${context.ownerId} and p.bill_id=${billId} limit 1`);
      if (duplicate.length) cardError("card_idempotency_conflict");
      const links = await query<{ bill_id: string; invoice_id: string }>(transaction, sql`select bill_id,invoice_id from card_invoice_bill_links
        where owner_id=${context.ownerId} and (bill_id=${billId} or invoice_id=${id})`);
      if (links.some(link => link.bill_id !== billId || link.invoice_id !== id)) cardError("card_bill_already_linked");
      if (links.length) return;
      const state = await this.readState(transaction, context);
      const incoming = await query<{ operation_key: string; amount_cents: string; paid_on: string }>(transaction, sql`
        select idempotency_key as operation_key,amount_cents::text,paid_on from bill_payments where owner_id=${context.ownerId} and bill_id=${billId}`);
      const bank = state.bankPayments.filter(payment => payment.invoice_id === id && ["recognized", "review"].includes(payment.state));
      for (const payment of bank) {
        const matches = incoming.filter(receipt => receipt.amount_cents === payment.amount_cents && receipt.paid_on === payment.paid_on);
        if (!matches.length) continue;
        const sameBank = bank.filter(other => other.amount_cents === payment.amount_cents && other.paid_on === payment.paid_on);
        const unique = matches.length === 1 && sameBank.length === 1;
        const changed: BankPaymentRow = { ...payment, state: unique ? "matched_manual" : "review",
          manual_operation_key: unique ? receiptKey(matches[0]!.operation_key) : null, manual_decision: unique };
        await this.saveBankPayment(transaction, context, changed, payment);
        state.bankPayments[state.bankPayments.indexOf(payment)] = changed;
      }
      const view = this.invoiceViews({ ...state, previews: [], bankPayments: state.bankPayments.filter(payment => payment.state !== "review") }, todayInSaoPaulo(this.now())).find(invoice => invoice.id === id);
      if (!view || view.needsReview) cardError("card_payment_needs_review");
      const [existing] = await query<{ paid: string }>(transaction, sql`select coalesce(sum(amount_cents),0)::text as paid from bill_payments where owner_id=${context.ownerId} and bill_id=${billId}`);
      if (BigInt(existing?.paid ?? "0") + view.paidCents > (view.amountCents > 0n ? view.amountCents : 0n)) cardError("card_payment_exceeds_balance");
      await transaction.execute(sql`insert into card_invoice_bill_links(owner_id,bill_id,invoice_id) values (${context.ownerId},${billId},${id})`);
      await transaction.execute(sql`update card_invoices set revision=revision+1 where owner_id=${context.ownerId} and id=${id}`);
    });
  }

  async confirmCoverage(context: OwnerContext, input: ConfirmCardCoverageInput): Promise<void> {
    const month = parseYearMonth(input.month), revision = cardRevision(input.revision, true);
    if (month < "2027-01" || typeof input.confirmed !== "boolean") cardError("card_invalid_data");
    await this.database.transaction(async transaction => {
      await this.guardProjection(transaction, context, [month]);
      await this.registryLock(transaction, context);
      const cards = await query<{ id: string }>(transaction, sql`select id from payment_cards where owner_id=${context.ownerId} order by id limit 1001`);
      if (!cards.length || cards.length > 1000) cardError("card_invalid_data");
      const ids = JSON.stringify(cards.map(card => card.id));
      const changed = revision === 0
        ? await query(transaction, sql`insert into card_month_coverage(owner_id,month_start,card_ids,confirmed)
          values (${context.ownerId},${month + "-01"},${ids}::jsonb,${input.confirmed}) on conflict do nothing returning revision`)
        : await query(transaction, sql`update card_month_coverage set card_ids=${ids}::jsonb,confirmed=${input.confirmed},revision=revision+1
          where owner_id=${context.ownerId} and month_start=${month + "-01"} and revision=${revision} returning revision`);
      if (!changed.length) cardError("card_coverage_stale");
    });
  }

  async synchronizeObserved(context: OwnerContext, sourceIds: readonly string[]): Promise<void> {
    if (!Array.isArray(sourceIds) || sourceIds.length > 1000) cardError("card_invalid_data");
    const ids = sourceIds.map(cardUuid);
    if (new Set(ids).size !== ids.length) cardError("card_invalid_data");
    if (!ids.length) return;
    let blockedByPendingSheet = false;
    await this.database.transaction(async transaction => {
      await this.guardSheetLeases(transaction, context, null);
      await this.registryLock(transaction, context);
      const unsyncedRows = await query<{ month: string }>(transaction, sql`
        select to_char(month_start, 'YYYY-MM') as month from sheet_plan_cells
        where owner_id=${context.ownerId} and key='cartao' and state <> 'synced' and month_start >= date '2027-01-01'`);
      const unsyncedMonths = new Set(unsyncedRows.map(row => row.month));
      const confirmedCoverageRows = unsyncedMonths.size > 0 ? await query<{ month: string }>(transaction, sql`
        select to_char(month_start, 'YYYY-MM') as month from card_month_coverage
        where owner_id=${context.ownerId} and confirmed = true and month_start >= date '2027-01-01'`) : [];
      const cardCreationBlocked = confirmedCoverageRows.some(row => unsyncedMonths.has(row.month));
      const state = await this.readState(transaction, context);
      if (ids.some(id => !state.sources.some(source => source.id === id))) cardError("card_invalid_data");
      const sources = new Map(state.sources.map(source => [source.id, source]));
      const observations = state.observations.filter(row => ids.includes(row.source_id) && this.observationCurrent(row, sources));
      const previews = state.previews.filter(row => ids.includes(row.source_id) && this.allowedSourceIds.has(row.source_id));
      const accounts = new Map([...observations, ...previews].map(row => [`${row.source_id}/${row.account_id}`, row]));
      for (const account of accounts.values()) {
        if (state.cards.some(card => card.source_id === account.source_id && card.account_id === account.account_id)) continue;
        if (cardCreationBlocked) { blockedByPendingSheet = true; continue; }
        if (state.cards.length >= 1000) cardError("card_invalid_data");
        const name = account.account_label.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 100) || "Cartão integrado";
        const [created] = await query<CardRow>(transaction, sql`insert into payment_cards(owner_id,operation_key,name,source_id,account_id,creation_payload)
          values (${context.ownerId},${randomUUID()},${name},${account.source_id},${account.account_id},'{}'::jsonb) returning *`);
        if (!created) cardError("card_invalid_data");
        state.cards.push(created);
      }
      for (const card of state.cards) {
        if (card.source_id === null || !ids.includes(card.source_id)) continue;
        const accountRows = observations.filter(row => row.source_id === card.source_id && row.account_id === card.account_id);
        for (const observation of accountRows) {
          const month = observation.due_date.slice(0, 7);
          if (accountRows.filter(row => row.due_date.slice(0, 7) === month).length !== 1) continue;
          const linked = state.invoices.find(invoice => invoice.card_id === card.id && invoice.api_bill_id === observation.bill_id);
          const slot = state.invoices.find(invoice => invoice.card_id === card.id && invoice.month_start.slice(0, 7) === month);
          if ((linked && slot && linked.id !== slot.id) || (!linked && slot)) continue;
          if (linked) {
            if (linked.due_date === observation.due_date && linked.closing_date === observation.closing_date
              && linked.api_total_cents === observation.total_cents && linked.api_observed_version === observation.observed_version) continue;
            if (unsyncedMonths.has(month) || unsyncedMonths.has(linked.month_start.slice(0, 7))) { blockedByPendingSheet = true; continue; }
            const [updated] = await query<InvoiceRow>(transaction, sql`update card_invoices set month_start=${month + "-01"},due_date=${observation.due_date},closing_date=${observation.closing_date},
              api_total_cents=${observation.total_cents}::bigint,api_observed_version=${observation.observed_version},revision=revision+1
              where owner_id=${context.ownerId} and id=${linked.id} returning *`);
            if (!updated) cardError("card_invalid_data");
            state.invoices[state.invoices.indexOf(linked)] = updated;
          } else {
            if (unsyncedMonths.has(month)) { blockedByPendingSheet = true; continue; }
            const [created] = await query<InvoiceRow>(transaction, sql`insert into card_invoices
              (owner_id,card_id,month_start,due_date,closing_date,api_bill_id,api_total_cents,api_observed_version,creation_payload)
              values (${context.ownerId},${card.id},${month + "-01"},${observation.due_date},${observation.closing_date},${observation.bill_id},${observation.total_cents}::bigint,${observation.observed_version},'{}'::jsonb) returning *`);
            if (!created) cardError("card_invalid_data");
            state.invoices.push(created);
          }
        }
      }
    });
    if (blockedByPendingSheet) {
      throw new DomainError("sheet_adjustment_pending", "Há uma alteração de Cartão pendente ou em conflito. Confira Planejamento antes de continuar.");
    }
  }

  private paymentKey(payment: Pick<BankPaymentRow, "source_id" | "account_id" | "payment_id">) {
    return `${payment.source_id}/${payment.account_id}/${payment.payment_id}`;
  }

  private currentPaymentEvidence(state: State, payment: BankPaymentRow): BillPaymentEvidence | null {
    const sources = new Map(state.sources.map(source => [source.id, source]));
    const matches = state.observations.filter(observation => observation.source_id === payment.source_id
      && observation.account_id === payment.account_id && this.observationCurrent(observation, sources))
      .flatMap(observation => (storedBillPayments(observation.payments) ?? []).filter(evidence => evidence.id === payment.payment_id)
        .map(evidence => ({ reportingBillId: observation.bill_id, evidence })));
    return matches.length === 1 && matches[0]!.reportingBillId === payment.reporting_bill_id ? matches[0]!.evidence : null;
  }

  private async saveBankPayment(transaction: Transaction, context: OwnerContext, row: BankPaymentRow, previous: BankPaymentRow | undefined) {
    if (!previous) {
      await transaction.execute(sql`insert into card_bank_payments(owner_id,source_id,account_id,payment_id,reporting_bill_id,invoice_id,amount_cents,paid_on,payload_hash,observed_version,state,manual_operation_key,manual_decision)
        values(${context.ownerId},${row.source_id},${row.account_id},${row.payment_id},${row.reporting_bill_id},${row.invoice_id},${row.amount_cents}::bigint,${row.paid_on},${row.payload_hash},${row.observed_version},${row.state},${row.manual_operation_key},${row.manual_decision})`);
    } else {
      const changed = previous.state !== row.state || previous.invoice_id !== row.invoice_id || previous.manual_operation_key !== row.manual_operation_key || previous.manual_decision !== row.manual_decision
        || previous.payload_hash !== row.payload_hash || previous.amount_cents !== row.amount_cents || previous.paid_on !== row.paid_on;
      row.revision = previous.revision + (changed ? 1 : 0);
      await transaction.execute(sql`update card_bank_payments set state=${row.state},invoice_id=${row.invoice_id},manual_operation_key=${row.manual_operation_key},manual_decision=${row.manual_decision},observed_version=${row.observed_version},revision=${row.revision},amount_cents=${row.amount_cents}::bigint,paid_on=${row.paid_on},payload_hash=${row.payload_hash}
        where owner_id=${context.ownerId} and source_id=${row.source_id} and account_id=${row.account_id} and payment_id=${row.payment_id}`);
      if (!changed) return;
    }
    const invoices = [...new Set([row.invoice_id, previous?.invoice_id].filter((id): id is string => id !== null && id !== undefined))];
    if (invoices.length) await transaction.execute(sql`update card_invoices set revision=revision+1 where owner_id=${context.ownerId}
      and id in (${sql.join(invoices.map(id => sql`${id}::uuid`), sql`, `)})`);
  }

  /** Bank evidence has its own ledger and does not wait for a Sheets write lease. */
  async synchronizePayments(context: OwnerContext, sourceIds: readonly string[]): Promise<void> {
    if (!Array.isArray(sourceIds) || sourceIds.length > 1000) cardError("card_invalid_data");
    const ids = sourceIds.map(cardUuid).filter(id => this.allowedSourceIds.has(id));
    if (new Set(ids).size !== ids.length) cardError("card_invalid_data");
    if (!ids.length) return;
    const today = todayInSaoPaulo(this.now());
    await this.database.transaction(async transaction => {
      await this.registryLock(transaction, context);
      // Freeze the completed source versions for this short local reconciliation.
      await query(transaction, sql`select id from bank_sources where owner_id=${context.ownerId}
        and id in (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)}) order by id for share`);
      await query(transaction, sql`select id from card_invoices where owner_id=${context.ownerId} order by id for update`);
      const state = await this.readState(transaction, context);
      if (ids.some(id => !state.sources.some(source => source.id === id))) cardError("card_invalid_data");
      const sources = new Map(state.sources.map(source => [source.id, source]));
      const observations = state.observations.filter(row => ids.includes(row.source_id) && this.observationCurrent(row, sources));
      type Candidate = { observation: Observation; evidence: BillPaymentEvidence; target: InvoiceRow | null };
      const incoming = new Map<string, Candidate[]>();
      for (const observation of observations) {
        for (const evidence of storedBillPayments(observation.payments) ?? []) {
          const accountRows = observations.filter(row => row.source_id === observation.source_id && row.account_id === observation.account_id);
          const paidBill = paidBillFromCycles(observation.bill_id, evidence.paidOn, today, accountRows.map(row => ({ billId: row.bill_id, dueDate: row.due_date, closingDate: row.closing_date })));
          const card = state.cards.find(card => card.source_id === observation.source_id && card.account_id === observation.account_id);
          const target = paidBill && card ? state.invoices.find(invoice => invoice.card_id === card.id && invoice.api_bill_id === paidBill) ?? null : null;
          const key = this.paymentKey({ source_id: observation.source_id, account_id: observation.account_id, payment_id: evidence.id });
          incoming.set(key, [...incoming.get(key) ?? [], { observation, evidence, target }]);
          if (incoming.size > 10000) cardError("card_invalid_data");
        }
      }
      // Only an explicit payment list from the same current reporting Bill can
      // establish removal. A missing field/Bill is unavailable coverage, not zero.
      for (const previous of [...state.bankPayments]) {
        const source = sources.get(previous.source_id);
        if (!ids.includes(previous.source_id) || previous.manual_decision || previous.state === "ignored"
          || !source || source.last_error !== null || source.last_completed_version <= previous.observed_version
          || incoming.has(this.paymentKey(previous))) continue;
        const reporting = observations.find(observation => observation.source_id === previous.source_id
          && observation.account_id === previous.account_id && observation.bill_id === previous.reporting_bill_id);
        if (!reporting || !Array.isArray(reporting.payments)) continue;
        const changed = { ...previous, state: "review" as const, observed_version: source.last_completed_version };
        await this.saveBankPayment(transaction, context, changed, previous);
        state.bankPayments[state.bankPayments.indexOf(previous)] = changed;
      }
      for (const [key, candidates] of incoming) {
        const candidate = candidates[0]!;
        const { observation, evidence, target } = candidate;
        const previous = state.bankPayments.find(row => this.paymentKey(row) === key);
        if (!previous && state.bankPayments.length >= 10000) cardError("card_invalid_data");
        const hash = bankPaymentHash(observation.bill_id, evidence);
        if (previous?.manual_decision) {
          if (candidates.length === 1) {
            // The decision and accepted amount stay manual. Refresh only the
            // observed fingerprint so a form cannot accept an unseen correction.
            const changed = { ...previous, payload_hash: hash, observed_version: observation.observed_version };
            await this.saveBankPayment(transaction, context, changed, previous);
            state.bankPayments[state.bankPayments.indexOf(previous)] = changed;
          }
          continue;
        }
        let row: BankPaymentRow = previous ? { ...previous, observed_version: observation.observed_version } : {
          source_id: observation.source_id, account_id: observation.account_id, payment_id: evidence.id,
          reporting_bill_id: observation.bill_id, invoice_id: candidates.length === 1 ? target?.id ?? null : null, amount_cents: evidence.amountCents.toString(), paid_on: evidence.paidOn,
          payload_hash: hash, observed_version: observation.observed_version, state: "review", manual_operation_key: null, manual_decision: false, revision: 1,
        };
        const changedEvidence = previous !== undefined && previous.payload_hash !== hash;
        const changedTarget = previous?.invoice_id !== undefined && previous.invoice_id !== (target?.id ?? null);
        if (candidates.length > 1 || changedEvidence || changedTarget || !target || previous?.state === "review" || evidence.paidOn > today) {
          row = { ...row, state: "review", manual_operation_key: null, payload_hash: hash };
        } else {
          const receipt = equivalentReceipt(evidence, target.id, state.receipts);
          const competing = [...incoming.values()].filter(entries => entries.some(entry => entry.target?.id === target.id
            && entry.evidence.amountCents === evidence.amountCents && entry.evidence.paidOn === evidence.paidOn)).length;
          const alreadyMatched = receipt && receipt !== "ambiguous" && state.bankPayments.some(payment => this.paymentKey(payment) !== key
            && payment.state === "matched_manual" && payment.invoice_id === target.id && payment.manual_operation_key === receipt.operationKey);
          const otherLocalReceipts = state.receipts.some(receipt => receipt.invoiceId === target.id);
          if (receipt === "ambiguous" || receipt !== null && (competing > 1 || alreadyMatched)) {
            row = { ...row, state: "review", manual_operation_key: null };
          } else if (receipt !== null) {
            row = { ...row, state: "matched_manual", manual_operation_key: receipt.operationKey };
          } else if (otherLocalReceipts) {
            // A different local amount/date can describe the same payment. The
            // owner decides before two representations are added together.
            row = { ...row, state: "review", manual_operation_key: null };
          } else {
            const withoutCurrent = { ...state, bankPayments: state.bankPayments.filter(payment => this.paymentKey(payment) !== key && payment.state !== "review") };
            const view = this.invoiceViews(withoutCurrent, today).find(invoice => invoice.id === target.id);
            row = { ...row, state: view && !view.needsReview && evidence.amountCents <= view.remainingCents ? "recognized" : "review", manual_operation_key: null };
          }
        }
        await this.saveBankPayment(transaction, context, row, previous);
        if (previous) state.bankPayments[state.bankPayments.indexOf(previous)] = row; else state.bankPayments.push(row);
      }
    });
  }

  async resolveBankPayment(context: OwnerContext, input: ResolveBankPaymentInput): Promise<void> {
    const sourceId = cardUuid(input.sourceId), accountId = cardUuid(input.accountId), paymentId = bankPaymentId(input.paymentId), revision = cardRevision(input.revision);
    if (!this.allowedSourceIds.has(sourceId)) cardError("card_bank_payment_not_found");
    if (!["recognize", "ignore", "match_manual"].includes(input.decision)) cardError("card_bank_payment_invalid");
    const requestedInvoice = input.invoiceId === null ? null : cardUuid(input.invoiceId);
    const manualKey = input.manualOperationKey == null ? null : receiptKey(input.manualOperationKey);
    const today = todayInSaoPaulo(this.now());
    await this.database.transaction(async transaction => {
      await this.registryLock(transaction, context);
      // Keep the completed source snapshot stable until the explicit decision
      // commits, with the same source → invoice lock order as automatic sync.
      await query(transaction, sql`select id from bank_sources where owner_id=${context.ownerId} and id=${sourceId} for share`);
      await query(transaction, sql`select id from card_invoices where owner_id=${context.ownerId} order by id for update`);
      const state = await this.readState(transaction, context);
      const previous = state.bankPayments.find(row => row.source_id === sourceId && row.account_id === accountId && row.payment_id === paymentId);
      if (!previous) cardError("card_bank_payment_not_found");
      if (previous.revision !== revision) cardError("card_stale_revision");
      const row: BankPaymentRow = { ...previous, manual_decision: true, manual_operation_key: null };
      if (input.decision === "ignore") {
        row.state = "ignored";
      } else {
        const invoice = state.invoices.find(invoice => invoice.id === requestedInvoice);
        if (!invoice) cardError("card_invoice_not_found");
        const card = state.cards.find(card => card.id === invoice.card_id);
        if (!card || card.source_id !== sourceId || card.account_id !== accountId) cardError("card_bank_payment_wrong_card");
        const observed = this.currentPaymentEvidence(state, previous);
        if (observed && bankPaymentHash(previous.reporting_bill_id, observed) !== previous.payload_hash) cardError("card_stale_revision");
        if (!observed && bankPaymentHash(previous.reporting_bill_id, { id: previous.payment_id, amountCents: BigInt(previous.amount_cents), paidOn: previous.paid_on }) !== previous.payload_hash) cardError("card_bank_payment_unavailable");
        const paidOn = observed?.paidOn ?? previous.paid_on;
        if (paidOn > today) cardError("card_bank_payment_invalid");
        row.invoice_id = invoice.id;
        const amount = observed?.amountCents ?? BigInt(previous.amount_cents);
        row.amount_cents = amount.toString(); row.paid_on = paidOn;
        row.payload_hash = bankPaymentHash(previous.reporting_bill_id, { id: previous.payment_id, amountCents: amount, paidOn });
        if (input.decision === "match_manual") {
          const receipt = state.receipts.find(receipt => receipt.invoiceId === invoice.id && receipt.operationKey === manualKey && receipt.amountCents === amount);
          if (!receipt || state.bankPayments.some(payment => this.paymentKey(payment) !== this.paymentKey(previous)
            && payment.invoice_id === invoice.id && payment.state === "matched_manual" && payment.manual_operation_key === manualKey)) cardError("card_bank_payment_manual_missing");
          row.state = "matched_manual"; row.manual_operation_key = receipt.operationKey;
        } else {
          const receipt = equivalentReceipt({ amountCents: amount, paidOn }, invoice.id, state.receipts);
          if (receipt === "ambiguous") cardError("card_bank_payment_ambiguous");
          if (receipt) {
            if (state.bankPayments.some(payment => this.paymentKey(payment) !== this.paymentKey(previous)
              && payment.invoice_id === invoice.id && payment.state === "matched_manual" && payment.manual_operation_key === receipt.operationKey)) cardError("card_bank_payment_ambiguous");
            row.state = "matched_manual"; row.manual_operation_key = receipt.operationKey;
          } else {
            const withoutCurrent = { ...state, bankPayments: state.bankPayments.filter(payment => this.paymentKey(payment) !== this.paymentKey(previous) && payment.state !== "review") };
            const view = this.invoiceViews(withoutCurrent, today).find(view => view.id === invoice.id);
            if (!view || view.needsReview) cardError("card_payment_needs_review");
            if (amount > view.remainingCents) cardError("card_payment_exceeds_balance");
            row.state = "recognized";
          }
        }
      }
      await this.saveBankPayment(transaction, context, row, previous);
    });
  }

  async workspace(context: OwnerContext, month: string, today: string): Promise<CardsWorkspace> {
    parseYearMonth(month); parseLocalDate(today);
    return this.database.transaction(async transaction => {
      const state = await this.readState(transaction, context);
      const views = this.invoiceViews(state, today);
      const [coverage] = await query<CoverageRow>(transaction, sql`select card_ids,confirmed,revision from card_month_coverage where owner_id=${context.ownerId} and month_start=${month + "-01"}`);
      const ids = state.cards.map(card => card.id).sort();
      const notices: string[] = [];
      const invoices = views.filter(invoice => invoice.month === month || (invoice.month < month && invoice.overdue && invoice.remainingCents > 0n));
      if (invoices.some(invoice => invoice.needsReview)) notices.push("Há faturas com divergências, cobertura parcial ou vínculos pendentes de revisão.");
      if (invoices.some(invoice => !invoice.current && invoice.apiBillId !== null)) notices.push("Há observações bancárias antigas ou de uma fonte indisponível; os pagamentos locais foram preservados.");
      if (invoices.some(invoice => invoice.overpaidCents > 0n)) notices.push("O valor atual de uma fatura é menor que os pagamentos registrados. Confira a divergência; nenhum crédito foi transferido automaticamente.");
      const sameCards = coverage !== undefined && JSON.stringify(coverage.card_ids) === JSON.stringify(ids);
      if (coverage?.confirmed && !sameCards) notices.push("O cadastro de cartões mudou desde a confirmação de cobertura. Confira a lista antes de substituir a provisão.");
      if (state.bankPayments.some(payment => payment.state === "review")) notices.push("Há pagamentos informados pela integração aguardando vínculo ou revisão. Eles não foram somados aos recibos manuais.");
      if (state.bankPayments.some(payment => !payment.manual_decision && ["recognized", "matched_manual"].includes(payment.state)
        && state.sources.some(source => source.id === payment.source_id && source.last_error === null && source.last_completed_version > payment.observed_version))) {
        notices.push("A consulta atual não trouxe novamente os detalhes de alguns pagamentos. Os registros conhecidos foram preservados; ausência de dados não foi tratada como ausência de pagamento.");
      }
      const bankPayments: BankPaymentView[] = state.bankPayments.map(payment => {
        const card = state.cards.find(card => card.source_id === payment.source_id && card.account_id === payment.account_id);
        const observed = this.currentPaymentEvidence(state, payment);
        const eligible = state.invoices.filter(invoice => invoice.card_id === card?.id);
        return { sourceId: payment.source_id, accountId: payment.account_id, paymentId: payment.payment_id,
          reportingBillId: payment.reporting_bill_id, invoiceId: payment.invoice_id, cardId: card?.id ?? null,
          cardName: card?.name ?? "Cartão da integração", amountCents: BigInt(payment.amount_cents), paidOn: payment.paid_on,
          observedAmountCents: observed?.amountCents ?? null, observedPaidOn: observed?.paidOn ?? null,
          state: payment.state, manualOperationKey: payment.manual_operation_key, manualDecision: payment.manual_decision, revision: payment.revision,
          eligibleInvoices: eligible.map(invoice => ({ id: invoice.id, month: invoice.month_start.slice(0, 7), amountCents: BigInt(invoice.manual_total_cents ?? invoice.api_total_cents ?? "0"), dueDate: invoice.due_date })),
          manualReceipts: state.receipts.filter(receipt => eligible.some(invoice => invoice.id === receipt.invoiceId) && receipt.amountCents === (observed?.amountCents ?? BigInt(payment.amount_cents))),
        };
      });
      return { cards: state.cards.map(record), invoices,
        coverage: { confirmed: coverage?.confirmed ?? false, cardIds: coverage?.card_ids ?? [], revision: coverage?.revision ?? 0 },
        linkedBillIds: state.payments.flatMap(payment => payment.linked_bill_id === null ? [] : [payment.linked_bill_id]), notices, bankPayments };
    }, { isolationLevel: "repeatable read" });
  }
}
