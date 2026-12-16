import {
  bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgTable, primaryKey,
  text, timestamp, unique, uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const cardSubscriptions = pgTable("card_subscriptions", {
  ownerId: text("owner_id").notNull(), id: uuid().defaultRandom().notNull(), operationKey: uuid("operation_key").notNull(),
  name: text().notNull(), merchantKeys: jsonb("merchant_keys").$type<string[]>().notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, unknown>>().notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("card_subscriptions_operation_unique").on(table.ownerId, table.operationKey),
  check("card_subscriptions_name_valid", sql`length(trim(${table.name})) between 1 and 120 and ${table.name} !~ '[[:cntrl:]]'`),
  check("card_subscriptions_keys_valid", sql`jsonb_typeof(${table.merchantKeys})='array' and jsonb_array_length(${table.merchantKeys}) between 1 and 12`),
  check("card_subscriptions_revision_valid", sql`${table.revision}>0`),
]);

export const cardSubscriptionTerms = pgTable("card_subscription_terms", {
  ownerId: text("owner_id").notNull(), subscriptionId: uuid("subscription_id").notNull(), fromMonth: date("from_month", { mode: "string" }).notNull(),
  cardId: uuid("card_id").notNull(), amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  thirdPartyLabel: text("third_party_label"), thirdPartyCents: bigint("third_party_cents", { mode: "bigint" }).default(sql`0`).notNull(), active: boolean().default(true).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.subscriptionId, table.fromMonth] }),
  foreignKey({ name: "card_subscription_terms_subscription_fk", columns: [table.ownerId, table.subscriptionId], foreignColumns: [cardSubscriptions.ownerId, cardSubscriptions.id] }),
  foreignKey({ name: "card_subscription_terms_card_fk", columns: [table.ownerId, table.cardId], foreignColumns: [paymentCards.ownerId, paymentCards.id] }),
  index("card_subscription_terms_month_idx").on(table.ownerId, table.fromMonth),
  check("card_subscription_terms_month_valid", sql`extract(day from ${table.fromMonth})=1`),
  check("card_subscription_terms_money_valid", sql`${table.amountCents}>0 and ${table.thirdPartyCents}>=0 and ${table.thirdPartyCents}<=${table.amountCents}`),
  check("card_subscription_terms_share_valid", sql`(${table.thirdPartyCents}=0 and ${table.thirdPartyLabel} is null) or (${table.thirdPartyCents}>0 and length(trim(${table.thirdPartyLabel})) between 1 and 100 and ${table.thirdPartyLabel} is not null and ${table.thirdPartyLabel} !~ '[[:cntrl:]]')`),
]);

export const billCategories = pgTable("bill_categories", {
  ownerId: text("owner_id").notNull(),
  code: text().notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.code] }),
]);

export const bills = pgTable("bills", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  idempotencyKey: uuid("idempotency_key").defaultRandom().notNull(),
  description: text().notNull(),
  categoryId: text("category_id").notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  purchaseDate: date("purchase_date", { mode: "string" }),
  payee: text(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("bills_owner_idempotency_key_unique").on(table.ownerId, table.idempotencyKey),
  foreignKey({
    name: "bills_owner_category_fk",
    columns: [table.ownerId, table.categoryId],
    foreignColumns: [billCategories.ownerId, billCategories.code],
  }),
  index("bills_owner_due_date_idx").on(table.ownerId, table.dueDate),
  check("bills_amount_positive", sql`${table.amountCents} > 0`),
  check("bills_purchase_date_valid", sql`${table.purchaseDate} is null or ${table.purchaseDate} <= ${table.dueDate}`),
  check("bills_payee_valid", sql`${table.payee} is null or (
    ${table.purchaseDate} is not null and length(${table.payee}) between 1 and 100
    and trim(${table.payee}) <> '' and ${table.payee} !~ '[[:cntrl:]]'
  )`),
]);

export const billPayments = pgTable("bill_payments", {
  ownerId: text("owner_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  billId: uuid("bill_id").notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  paidOn: date("paid_on", { mode: "string" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.idempotencyKey] }),
  foreignKey({
    name: "bill_payments_owner_bill_fk",
    columns: [table.ownerId, table.billId],
    foreignColumns: [bills.ownerId, bills.id],
  }),
  index("bill_payments_owner_bill_idx").on(table.ownerId, table.billId),
  check("bill_payments_amount_positive", sql`${table.amountCents} > 0`),
]);

/** Retains the original command even when its receipt is undone and the bill is later removed. */
export const quickPayments = pgTable("quick_payments", {
  ownerId: text("owner_id").notNull(),
  operationKey: uuid("operation_key").notNull(),
  kind: text().$type<"bill" | "invoice">().notNull(),
  targetId: uuid("target_id").notNull(),
  linkedBillId: uuid("linked_bill_id"),
  createdBill: boolean("created_bill").default(false).notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  totalCents: bigint("total_cents", { mode: "bigint" }).notNull(),
  paidOn: date("paid_on", { mode: "string" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  undoneAt: timestamp("undone_at", { withTimezone: true }),
}, table => [
  primaryKey({ columns: [table.ownerId, table.operationKey] }),
  index("quick_payments_active_idx").on(table.ownerId, table.targetId, table.kind).where(sql`${table.undoneAt} is null`),
  check("quick_payments_kind_valid", sql`${table.kind} = 'invoice' or (${table.kind} = 'bill' and ${table.linkedBillId} is null)`),
  check("quick_payments_created_bill_valid", sql`not ${table.createdBill} or ${table.kind} = 'bill'`),
  check("quick_payments_amount_valid", sql`${table.amountCents} > 0 and ${table.amountCents} <= ${table.totalCents}`),
]);

/** Visual payment mark for API-connected cards while awaiting official bank confirmation. Never a receipt. */
export const cardPaymentSignals = pgTable("card_payment_signals", {
  ownerId: text("owner_id").notNull(),
  cardId: uuid("card_id").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  markedOn: date("marked_on", { mode: "string" }).notNull(),
  markedAt: timestamp("marked_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.cardId, table.monthStart] }),
  foreignKey({
    name: "card_payment_signals_owner_card_fk",
    columns: [table.ownerId, table.cardId],
    foreignColumns: [paymentCards.ownerId, paymentCards.id],
  }).onDelete("cascade"),
  index("card_payment_signals_owner_month_idx").on(table.ownerId, table.monthStart),
  check("card_payment_signals_month_valid", sql`extract(day from ${table.monthStart}) = 1`),
]);

export const budgetIncomes = pgTable("budget_incomes", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  idempotencyKey: uuid("idempotency_key").defaultRandom().notNull(),
  description: text().notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("budget_incomes_owner_idempotency_key_unique").on(table.ownerId, table.idempotencyKey),
  index("budget_incomes_owner_month_idx").on(table.ownerId, table.monthStart),
  check("budget_incomes_amount_positive", sql`${table.amountCents} > 0`),
  check("budget_incomes_month_start", sql`extract(day from ${table.monthStart}) = 1`),
]);

export const sheetSources = pgTable("sheet_sources", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  spreadsheetId: text("spreadsheet_id").notNull(),
  year: integer().notNull(),
  sheetId: integer("sheet_id").notNull(),
  tabTitle: text("tab_title").notNull(),
  label: text().notNull(),
  lastSuccessfulSync: timestamp("last_successful_sync_at", { withTimezone: true, mode: "date" }),
  lastAttempt: timestamp("last_attempt_at", { withTimezone: true, mode: "date" }),
  lastError: text("last_error"),
  leaseVersion: integer("lease_version").default(0).notNull(),
  leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "date" }),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("sheet_sources_owner_year_unique").on(table.ownerId, table.year),
  unique("sheet_sources_owner_spreadsheet_unique").on(table.ownerId, table.spreadsheetId),
  unique("sheet_sources_owner_id_year_unique").on(table.ownerId, table.id, table.year),
  check("sheet_sources_year_valid", sql`${table.year} between 1 and 9999`),
  check("sheet_sources_sheet_id_valid", sql`${table.sheetId} >= 0`),
  check("sheet_sources_lease_version_valid", sql`${table.leaseVersion} >= 0`),
  check("sheet_sources_labels_present", sql`length(trim(${table.spreadsheetId})) > 0 and length(trim(${table.tabTitle})) > 0 and length(trim(${table.label})) > 0`),
]);

export const sheetPlanCells = pgTable("sheet_plan_cells", {
  ownerId: text("owner_id").notNull(),
  sourceId: uuid("source_id").notNull(),
  sourceYear: integer("source_year").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  key: text().notNull(),
  label: text().notNull(),
  kind: text().$type<"income" | "expense">().notNull(),
  categoryId: text("category_id").notNull(),
  cell: text().notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  baseCents: bigint("base_cents", { mode: "bigint" }).notNull(),
  remoteCents: bigint("remote_cents", { mode: "bigint" }).notNull(),
  projectionBaselineCents: bigint("projection_baseline_cents", { mode: "bigint" }),
  projectionWrittenCents: bigint("projection_written_cents", { mode: "bigint" }),
  writable: boolean().notNull(),
  state: text().$type<"synced" | "pending" | "conflict">().notNull(),
  revision: integer().default(1).notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.monthStart, table.key] }),
  unique("sheet_plan_cells_owner_source_month_cell_unique").on(table.ownerId, table.sourceId, table.monthStart, table.cell),
  foreignKey({
    name: "sheet_plan_cells_owner_source_year_fk",
    columns: [table.ownerId, table.sourceId, table.sourceYear],
    foreignColumns: [sheetSources.ownerId, sheetSources.id, sheetSources.year],
  }),
  check("sheet_plan_cells_month_valid", sql`extract(day from ${table.monthStart}) = 1 and extract(year from ${table.monthStart}) = ${table.sourceYear} and ${table.sourceYear} between 1 and 9999`),
  check("sheet_plan_cells_money_nonnegative", sql`${table.amountCents} >= 0 and ${table.baseCents} >= 0 and ${table.remoteCents} >= 0`),
  check("sheet_plan_cells_projection_valid", sql`(${table.projectionBaselineCents} is null and ${table.projectionWrittenCents} is null) or (${table.key} = 'cartao' and ${table.projectionBaselineCents} is not null and ${table.projectionWrittenCents} is not null and ${table.projectionBaselineCents} >= 0 and ${table.projectionWrittenCents} >= 0)`),
  check("sheet_plan_cells_kind_valid", sql`${table.kind} in ('income', 'expense')`),
  check("sheet_plan_cells_state_valid", sql`${table.state} in ('synced', 'pending', 'conflict')`),
  check("sheet_plan_cells_revision_valid", sql`${table.revision} > 0`),
  check("sheet_plan_cells_labels_present", sql`length(trim(${table.key})) > 0 and length(trim(${table.label})) > 0 and length(trim(${table.categoryId})) > 0`),
  check("sheet_plan_cells_target_valid", sql`${table.cell} ~ '^[B-K]([2-9]|1[0-3])$' and substring(${table.cell} from 2) = (extract(month from ${table.monthStart})::integer + 1)::text`),
  check("sheet_plan_cells_target_kind_valid", sql`(${table.kind} = 'income' and substring(${table.cell} from 1 for 1) in ('B', 'C')) or (${table.kind} = 'expense' and substring(${table.cell} from 1 for 1) between 'D' and 'K')`),
]);

export const financeSheetExtras = pgTable("finance_sheet_extras", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  sourceId: uuid("source_id").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  operationKey: uuid("operation_key").notNull(),
  description: text().notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  targetCents: bigint("target_cents", { mode: "bigint" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("finance_sheet_extras_owner_operation_unique").on(table.ownerId, table.operationKey),
  foreignKey({ name: "finance_sheet_extras_source_fk", columns: [table.ownerId, table.sourceId], foreignColumns: [sheetSources.ownerId, sheetSources.id] }),
  check("finance_sheet_extras_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("finance_sheet_extras_description_valid", sql`length(trim(${table.description})) between 1 and 160 and ${table.description} !~ '[[:cntrl:]]'`),
  check("finance_sheet_extras_money_valid", sql`${table.amountCents} > 0 and ${table.targetCents} >= ${table.amountCents} and ${table.targetCents} <= 99999999999999`),
]);

export const financeMonthSettings = pgTable("finance_month_settings", {
  ownerId: text("owner_id").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  key: text().notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  revision: integer().default(1).notNull(),
  active: boolean().default(true).notNull(),
  description: text(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.monthStart, table.key] }),
  check("finance_month_settings_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("finance_month_settings_key_valid", sql`${table.key} in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','other-cards')`),
  check("finance_month_settings_money_valid", sql`${table.amountCents} between 0 and 99999999999999`),
  check("finance_month_settings_revision_valid", sql`${table.revision} > 0`),
  check("finance_month_settings_description_valid", sql`${table.description} is null or (length(${table.description}) <= 500 and ${table.description} !~ '[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]')`),
]);

export const googleSheetGrants = pgTable("google_sheet_grants", {
  ownerId: text("owner_id").primaryKey(),
  refreshTokenCipher: text("refresh_token_cipher").notNull(),
  scope: text().notNull(),
}, (table) => [
  check("google_sheet_grants_values_present", sql`length(trim(${table.refreshTokenCipher})) > 0 and length(trim(${table.scope})) > 0`),
]);

export const googleSheetOauthIntents = pgTable("google_sheet_oauth_intents", {
  ownerId: text("owner_id").primaryKey(),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
}, (table) => [
  check("google_sheet_oauth_intents_hash_valid", sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`),
]);

export const bankSources = pgTable("bank_sources", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  institution: text().$type<"nubank" | "mercado-pago">().notNull(),
  itemId: uuid("item_id").notNull(),
  lastSuccessfulSync: timestamp("last_successful_sync_at", { withTimezone: true, mode: "date" }),
  lastAttempt: timestamp("last_attempt_at", { withTimezone: true, mode: "date" }),
  lastError: text("last_error"),
  lastCompletedVersion: integer("last_completed_version").default(0).notNull(),
  leaseVersion: integer("lease_version").default(0).notNull(),
  leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "date" }),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("bank_sources_owner_institution_unique").on(table.ownerId, table.institution),
  unique("bank_sources_owner_item_unique").on(table.ownerId, table.itemId),
  check("bank_sources_institution_valid", sql`${table.institution} in ('nubank', 'mercado-pago')`),
  check("bank_sources_versions_valid", sql`${table.lastCompletedVersion} >= 0 and ${table.leaseVersion} >= ${table.lastCompletedVersion}`),
  check("bank_sources_error_code_valid", sql`${table.lastError} is null or ${table.lastError} ~ '^[a-z][a-z0-9_]{0,63}$'`),
]);

export const bankStatementObservations = pgTable("bank_statement_observations", {
  ownerId: text("owner_id").notNull(),
  sourceId: uuid("source_id").notNull(),
  accountId: uuid("account_id").notNull(),
  billId: uuid("bill_id").notNull(),
  accountLabel: text("account_label").notNull(),
  totalCents: bigint("total_cents", { mode: "bigint" }).notNull(),
  reportedTotal: text("reported_total").notNull(),
  roundedToCents: boolean("rounded_to_cents").notNull(),
  currency: text().$type<"BRL">().notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  closingDate: date("closing_date", { mode: "string" }),
  payments: jsonb("payments").$type<{ id: string; amountCents: string; paidOn: string }[] | null>(),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }).notNull(),
  observedVersion: integer("observed_version").notNull(),
}, (table) => [
  primaryKey({ name: "bank_statements_owner_source_account_bill_pk", columns: [table.ownerId, table.sourceId, table.accountId, table.billId] }),
  foreignKey({
    name: "bank_statements_owner_source_fk",
    columns: [table.ownerId, table.sourceId],
    foreignColumns: [bankSources.ownerId, bankSources.id],
  }),
  index("bank_statements_owner_source_due_idx").on(table.ownerId, table.sourceId, table.dueDate),
  check("bank_statements_currency_valid", sql`${table.currency} = 'BRL'`),
  check("bank_statements_label_valid", sql`length(trim(${table.accountLabel})) between 1 and 256`),
  check("bank_statements_reported_total_valid", sql`length(${table.reportedTotal}) between 1 and 512 and ${table.reportedTotal} ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$'`),
  check("bank_statements_due_date_valid", sql`${table.dueDate} between date '0001-01-01' and date '9999-12-31'`),
  check("bank_statements_closing_date_valid", sql`${table.closingDate} is null or ${table.closingDate} between date '0001-01-01' and date '9999-12-31'`),
  check("bank_statements_observed_version_valid", sql`${table.observedVersion} > 0`),
]);

export const bankOpenPreviews = pgTable("bank_open_previews", {
  ownerId: text("owner_id").notNull(),
  sourceId: uuid("source_id").notNull(),
  accountId: uuid("account_id").notNull(),
  accountLabel: text("account_label").notNull(),
  periodKey: text("period_key").notNull(),
  totalCents: bigint("total_cents", { mode: "bigint" }).notNull(),
  reportedTotal: text("reported_total").notNull(),
  roundedToCents: boolean("rounded_to_cents").notNull(),
  transactionIds: jsonb("transaction_ids").$type<string[]>().notNull(),
  excludedPaymentCount: integer("excluded_payment_count").notNull(),
  expectedClosingDate: date("expected_closing_date", { mode: "string" }),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }).notNull(),
  observedVersion: integer("observed_version").notNull(),
  resolvedBillId: uuid("resolved_bill_id"),
}, (table) => [
  primaryKey({ name: "bank_open_previews_owner_source_account_period_pk", columns: [table.ownerId, table.sourceId, table.accountId, table.periodKey] }),
  foreignKey({
    name: "bank_open_previews_owner_source_fk",
    columns: [table.ownerId, table.sourceId],
    foreignColumns: [bankSources.ownerId, bankSources.id],
  }),
  index("bank_open_previews_owner_source_period_idx").on(table.ownerId, table.sourceId, table.periodKey),
  check("bank_open_previews_label_valid", sql`length(trim(${table.accountLabel})) between 1 and 256`),
  check("bank_open_previews_period_valid", sql`${table.periodKey} = 'unassigned' or (${table.periodKey} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and substring(${table.periodKey} from 1 for 4) <> '0000')`),
  check("bank_open_previews_reported_total_valid", sql`length(${table.reportedTotal}) between 1 and 512 and ${table.reportedTotal} ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$'`),
  check("bank_open_previews_transaction_ids_valid", sql`jsonb_typeof(${table.transactionIds}) = 'array' and jsonb_array_length(${table.transactionIds}) between 1 and 10000`),
  check("bank_open_previews_excluded_count_valid", sql`${table.excludedPaymentCount} between 0 and 10000`),
  check("bank_open_previews_version_valid", sql`${table.observedVersion} > 0`),
  check("bank_open_previews_expected_closing_valid", sql`${table.expectedClosingDate} is null or ${table.expectedClosingDate} between date '0001-01-01' and date '9999-12-31'`),
]);

export const paymentCards = pgTable("payment_cards", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  operationKey: uuid("operation_key").defaultRandom().notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().default({}).notNull(),
  name: text().notNull(),
  closingDay: integer("closing_day"),
  dueDay: integer("due_day"),
  sourceId: uuid("source_id"),
  accountId: uuid("account_id"),
  revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("payment_cards_owner_operation_unique").on(table.ownerId, table.operationKey),
  unique("payment_cards_owner_account_unique").on(table.ownerId, table.sourceId, table.accountId),
  foreignKey({ name: "payment_cards_owner_source_fk", columns: [table.ownerId, table.sourceId], foreignColumns: [bankSources.ownerId, bankSources.id] }),
  check("payment_cards_name_valid", sql`length(trim(${table.name})) between 1 and 100 and ${table.name} !~ '[[:cntrl:]]'`),
  check("payment_cards_cycle_valid", sql`(${table.closingDay} is null or ${table.closingDay} between 1 and 31) and (${table.dueDay} is null or ${table.dueDay} between 1 and 31)`),
  check("payment_cards_binding_valid", sql`(${table.sourceId} is null) = (${table.accountId} is null)`),
  check("payment_cards_revision_valid", sql`${table.revision} > 0`),
]);

export const cardInvoices = pgTable("card_invoices", {
  ownerId: text("owner_id").notNull(),
  id: uuid().defaultRandom().notNull(),
  cardId: uuid("card_id").notNull(),
  operationKey: uuid("operation_key"),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().default({}).notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  closingDate: date("closing_date", { mode: "string" }),
  apiBillId: uuid("api_bill_id"),
  apiTotalCents: bigint("api_total_cents", { mode: "bigint" }),
  apiObservedVersion: integer("api_observed_version"),
  manualTotalCents: bigint("manual_total_cents", { mode: "bigint" }),
  revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("card_invoices_owner_card_month_unique").on(table.ownerId, table.cardId, table.monthStart),
  unique("card_invoices_owner_card_bill_unique").on(table.ownerId, table.cardId, table.apiBillId),
  unique("card_invoices_owner_operation_unique").on(table.ownerId, table.operationKey),
  foreignKey({ name: "card_invoices_owner_card_fk", columns: [table.ownerId, table.cardId], foreignColumns: [paymentCards.ownerId, paymentCards.id] }),
  check("card_invoices_month_valid", sql`extract(day from ${table.monthStart}) = 1 and date_trunc('month', ${table.dueDate}::timestamp)::date = ${table.monthStart}`),
  check("card_invoices_amount_valid", sql`(${table.manualTotalCents} is null or ${table.manualTotalCents} >= 0) and (${table.apiBillId} is not null or ${table.manualTotalCents} is not null)`),
  check("card_invoices_api_valid", sql`(${table.apiBillId} is null and ${table.apiTotalCents} is null and ${table.apiObservedVersion} is null) or (${table.apiBillId} is not null and ${table.apiTotalCents} is not null and ${table.apiObservedVersion} is not null and ${table.apiObservedVersion} > 0)`),
  check("card_invoices_revision_valid", sql`${table.revision} > 0`),
]);

export const cardInvoicePayments = pgTable("card_invoice_payments", {
  ownerId: text("owner_id").notNull(),
  operationKey: uuid("operation_key").notNull(),
  invoiceId: uuid("invoice_id").notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  paidOn: date("paid_on", { mode: "string" }).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.operationKey] }),
  foreignKey({ name: "card_invoice_payments_owner_invoice_fk", columns: [table.ownerId, table.invoiceId], foreignColumns: [cardInvoices.ownerId, cardInvoices.id] }),
  index("card_invoice_payments_owner_invoice_idx").on(table.ownerId, table.invoiceId),
  check("card_invoice_payments_positive", sql`${table.amountCents} > 0`),
]);

export const cardInvoiceBillLinks = pgTable("card_invoice_bill_links", {
  ownerId: text("owner_id").notNull(),
  billId: uuid("bill_id").notNull(),
  invoiceId: uuid("invoice_id").notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.billId] }),
  unique("card_invoice_bill_links_owner_invoice_unique").on(table.ownerId, table.invoiceId),
  foreignKey({ name: "card_invoice_links_owner_bill_fk", columns: [table.ownerId, table.billId], foreignColumns: [bills.ownerId, bills.id] }),
  foreignKey({ name: "card_invoice_links_owner_invoice_fk", columns: [table.ownerId, table.invoiceId], foreignColumns: [cardInvoices.ownerId, cardInvoices.id] }),
]);

export const cardMonthCoverage = pgTable("card_month_coverage", {
  ownerId: text("owner_id").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(),
  cardIds: jsonb("card_ids").$type<string[]>().notNull(),
  confirmed: boolean().default(false).notNull(),
  revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.monthStart] }),
  check("card_month_coverage_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("card_month_coverage_ids_valid", sql`jsonb_typeof(${table.cardIds}) = 'array' and jsonb_array_length(${table.cardIds}) between 1 and 1000`),
  check("card_month_coverage_revision_valid", sql`${table.revision} > 0`),
]);

export const bankPurchaseObservations = pgTable("bank_purchase_observations", {
  ownerId: text("owner_id").notNull(), sourceId: uuid("source_id").notNull(),
  accountId: uuid("account_id").notNull(), transactionId: uuid("transaction_id").notNull(),
  description: text(), amountCents: bigint("amount_cents", { mode: "bigint" }), reportedAmount: text("reported_amount"),
  roundedToCents: boolean("rounded_to_cents").default(false).notNull(), currency: text().notNull(),
  status: text().$type<"POSTED" | "PENDING">().notNull(), kind: text().$type<"purchase" | "refund" | "payment" | "unknown">().notNull(),
  purchaseDate: date("purchase_date", { mode: "string" }), transactionDate: date("transaction_date", { mode: "string" }),
  billId: uuid("bill_id"), forecastMonth: text("forecast_month"), providerCategory: text("provider_category"), providerCategoryId: text("provider_category_id"),
  installmentNumber: integer("installment_number"), totalInstallments: integer("total_installments"),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }).notNull(), observedVersion: integer("observed_version").notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId] }),
  foreignKey({ name: "bank_purchases_owner_source_fk", columns: [table.ownerId, table.sourceId], foreignColumns: [bankSources.ownerId, bankSources.id] }),
  index("bank_purchases_owner_bill_idx").on(table.ownerId, table.sourceId, table.accountId, table.billId),
  check("bank_purchases_status_valid", sql`${table.status} in ('POSTED','PENDING')`),
  check("bank_purchases_kind_valid", sql`${table.kind} in ('purchase','refund','payment','unknown')`),
  check("bank_purchases_version_valid", sql`${table.observedVersion} > 0`),
  check("bank_purchases_forecast_valid", sql`${table.forecastMonth} is null or (${table.forecastMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and substring(${table.forecastMonth} from 1 for 4) <> '0000')`),
  check("bank_purchases_installments_valid", sql`(${table.installmentNumber} is null or ${table.installmentNumber} > 0) and (${table.totalInstallments} is null or ${table.totalInstallments} > 0) and (${table.installmentNumber} is null or ${table.totalInstallments} is null or ${table.installmentNumber} <= ${table.totalInstallments})`),
]);

export const purchaseResponsibilities = pgTable("purchase_responsibilities", {
  ownerId: text("owner_id").notNull(), sourceId: uuid("source_id").notNull(), accountId: uuid("account_id").notNull(), transactionId: uuid("transaction_id").notNull(),
  decision: text().$type<"own" | "third-party" | "inherit">().notNull(), label: text(), amountCents: bigint("amount_cents", { mode: "bigint" }).default(sql`0`).notNull(),
  basis: jsonb().$type<Record<string, string | number | null>>().notNull(), revision: integer().default(1).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId] }),
  foreignKey({ name: "purchase_responsibilities_owner_observation_fk", columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId], foreignColumns: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId] }),
  check("purchase_responsibilities_decision_valid", sql`${table.decision} in ('own','third-party','inherit')`),
  check("purchase_responsibilities_value_valid", sql`(${table.decision} = 'third-party' and ${table.amountCents} > 0 and ${table.label} is not null and length(trim(${table.label})) between 1 and 100 and ${table.label} !~ '[[:cntrl:]]') or (${table.decision} in ('own','inherit') and ${table.amountCents} = 0 and ${table.label} is null)`),
  check("purchase_responsibilities_basis_valid", sql`jsonb_typeof(${table.basis}) = 'object'`),
  check("purchase_responsibilities_revision_valid", sql`${table.revision} > 0`),
]);

export const purchaseAdjustments = pgTable("purchase_adjustments", {
  ownerId: text("owner_id").notNull(), sourceId: uuid("source_id").notNull(), accountId: uuid("account_id").notNull(), transactionId: uuid("transaction_id").notNull(),
  categoryId: text("category_id"), amountCents: bigint("amount_cents", { mode: "bigint" }), monthStart: date("month_start", { mode: "string" }),
  status: text().$type<"POSTED" | "PENDING">(), kind: text().$type<"purchase" | "refund" | "payment" | "unknown">(),
  active: boolean().default(true).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId] }),
  foreignKey({ name: "purchase_adjustments_owner_observation_fk", columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId], foreignColumns: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId] }),
  check("purchase_adjustments_status_valid", sql`${table.status} is null or ${table.status} in ('POSTED','PENDING')`),
  check("purchase_adjustments_kind_valid", sql`${table.kind} is null or ${table.kind} in ('purchase','refund','payment','unknown')`),
  check("purchase_adjustments_month_valid", sql`${table.monthStart} is null or extract(day from ${table.monthStart}) = 1`),
  check("purchase_adjustments_category_valid", sql`${table.categoryId} is null or ${table.categoryId} in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')`),
  check("purchase_adjustments_revision_valid", sql`${table.revision} > 0`),
]);

export const manualPurchases = pgTable("manual_purchases", {
  ownerId: text("owner_id").notNull(), id: uuid().defaultRandom().notNull(), operationKey: uuid("operation_key").notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().notNull(),
  cardId: uuid("card_id").notNull(), description: text().notNull(), amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(), categoryId: text("category_id").notNull(),
  purchaseDate: date("purchase_date", { mode: "string" }).notNull(), monthStart: date("month_start", { mode: "string" }).notNull(),
  status: text().$type<"POSTED" | "PENDING">().notNull(), kind: text().$type<"purchase" | "refund">().notNull(),
  linkedSourceId: uuid("linked_source_id"), linkedAccountId: uuid("linked_account_id"), linkedTransactionId: uuid("linked_transaction_id"),
  revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("manual_purchases_owner_operation_unique").on(table.ownerId, table.operationKey),
  unique("manual_purchases_owner_link_unique").on(table.ownerId, table.linkedSourceId, table.linkedAccountId, table.linkedTransactionId),
  foreignKey({ name: "manual_purchases_owner_card_fk", columns: [table.ownerId, table.cardId], foreignColumns: [paymentCards.ownerId, paymentCards.id] }),
  foreignKey({ name: "manual_purchases_owner_observation_fk", columns: [table.ownerId, table.linkedSourceId, table.linkedAccountId, table.linkedTransactionId], foreignColumns: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId] }),
  index("manual_purchases_owner_month_idx").on(table.ownerId, table.monthStart),
  check("manual_purchases_money_valid", sql`${table.amountCents} >= 0`),
  check("manual_purchases_month_valid", sql`extract(day from ${table.monthStart}) = 1`),
  check("manual_purchases_status_valid", sql`${table.status} in ('POSTED','PENDING')`),
  check("manual_purchases_kind_valid", sql`${table.kind} in ('purchase','refund')`),
  check("manual_purchases_category_valid", sql`${table.categoryId} in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')`),
  check("manual_purchases_description_valid", sql`length(trim(${table.description})) between 1 and 160 and ${table.description} !~ '[[:cntrl:]]'`),
  check("manual_purchases_link_valid", sql`(${table.linkedSourceId} is null and ${table.linkedAccountId} is null and ${table.linkedTransactionId} is null) or (${table.linkedSourceId} is not null and ${table.linkedAccountId} is not null and ${table.linkedTransactionId} is not null)`),
  check("manual_purchases_revision_valid", sql`${table.revision} > 0`),
]);

export const billExpenseDetails = pgTable("bill_expense_details", {
  ownerId: text("owner_id").notNull(), billId: uuid("bill_id").notNull(), planKey: text("plan_key"), categoryId: text("category_id").notNull(),
  confirmed: boolean().default(false).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.billId] }),
  foreignKey({ name: "bill_expense_details_owner_bill_fk", columns: [table.ownerId, table.billId], foreignColumns: [bills.ownerId, bills.id] }),
  check("bill_expense_details_plan_valid", sql`${table.planKey} is null or ${table.planKey} in ('agua','luz','internet','doacoes','tv','outros','parcela-veiculo')`),
  check("bill_expense_details_category_valid", sql`${table.categoryId} in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')`),
  check("bill_expense_details_revision_valid", sql`${table.revision} > 0`),
]);

export const expenseBudgetTargets = pgTable("expense_budget_targets", {
  ownerId: text("owner_id").notNull(), monthStart: date("month_start", { mode: "string" }).notNull(), key: text().notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(), active: boolean().default(true).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.monthStart, table.key] }),
  check("expense_budget_targets_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("expense_budget_targets_key_valid", sql`${table.key} in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','adicionais')`),
  check("expense_budget_targets_money_valid", sql`${table.amountCents} >= 0`),
  check("expense_budget_targets_revision_valid", sql`${table.revision} > 0`),
]);

export const expenseMonthCoverage = pgTable("expense_month_coverage", {
  ownerId: text("owner_id").notNull(), monthStart: date("month_start", { mode: "string" }).notNull(), key: text().notNull(),
  confirmed: boolean().default(false).notNull(), fingerprint: text().notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.monthStart, table.key] }),
  check("expense_month_coverage_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("expense_month_coverage_key_valid", sql`${table.key} in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','adicionais')`),
  check("expense_month_coverage_fingerprint_valid", sql`${table.fingerprint} ~ '^[a-f0-9]{64}$'`),
  check("expense_month_coverage_revision_valid", sql`${table.revision} > 0`),
]);

export const cardInvoiceChecks = pgTable("card_invoice_checks", {
  ownerId: text("owner_id").notNull(), invoiceId: uuid("invoice_id").notNull(),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(), dueDate: date("due_date", { mode: "string" }).notNull(),
  checkedOn: date("checked_on", { mode: "string" }).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.invoiceId] }),
  foreignKey({ name: "card_checks_owner_invoice_fk", columns: [table.ownerId, table.invoiceId], foreignColumns: [cardInvoices.ownerId, cardInvoices.id] }),
  check("card_checks_money_valid", sql`${table.amountCents} >= 0`), check("card_checks_revision_valid", sql`${table.revision} > 0`),
]);

export const planningBillOrigins = pgTable("planning_bill_origins", {
  ownerId: text("owner_id").notNull(), billId: uuid("bill_id").notNull(), sourceId: uuid("source_id").notNull(),
  monthStart: date("month_start", { mode: "string" }).notNull(), key: text().notNull(),
  sourceAmountCents: bigint("source_amount_cents", { mode: "bigint" }).notNull(), needsReview: boolean("needs_review").default(false).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.billId] }),
  unique("planning_bills_source_cell_unique").on(table.ownerId, table.sourceId, table.monthStart, table.key),
  foreignKey({ name: "planning_bills_owner_bill_fk", columns: [table.ownerId, table.billId], foreignColumns: [bills.ownerId, bills.id] }),
  foreignKey({ name: "planning_bills_owner_source_fk", columns: [table.ownerId, table.sourceId], foreignColumns: [sheetSources.ownerId, sheetSources.id] }),
  check("planning_bills_key_valid", sql`${table.key} in ('agua','luz','internet','tv','parcela-veiculo')`),
  check("planning_bills_month_valid", sql`extract(day from ${table.monthStart}) = 1 and ${table.monthStart} >= date '2027-01-01'`),
  check("planning_bills_money_valid", sql`${table.sourceAmountCents} >= 0`),
]);

export const investmentPositions = pgTable("investment_positions", {
  ownerId: text("owner_id").notNull(), id: uuid().defaultRandom().notNull(), operationKey: uuid("operation_key").notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().notNull(), identityKey: text("identity_key").notNull(),
  name: text().notNull(), symbol: text(), kind: text().$type<"stock" | "fixed-income" | "fii" | "etf">().notNull(), institution: text().notNull(),
  quantityAtoms: bigint("quantity_atoms", { mode: "bigint" }), costCents: bigint("cost_cents", { mode: "bigint" }).notNull(),
  marketValueCents: bigint("market_value_cents", { mode: "bigint" }), asOf: date("as_of", { mode: "string" }).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("investments_position_operation_unique").on(table.ownerId, table.operationKey),
  unique("investments_position_identity_unique").on(table.ownerId, table.identityKey),
  check("investments_position_kind_valid", sql`${table.kind} in ('stock','fixed-income','fii','etf')`),
  check("investments_position_money_valid", sql`${table.costCents} >= 0 and (${table.marketValueCents} is null or ${table.marketValueCents} >= 0) and (${table.quantityAtoms} is null or ${table.quantityAtoms} >= 0)`),
  check("investments_position_name_valid", sql`length(trim(${table.name})) between 1 and 120 and length(trim(${table.institution})) between 1 and 100 and ${table.name} !~ '[[:cntrl:]]' and ${table.institution} !~ '[[:cntrl:]]'`),
  check("investments_position_symbol_valid", sql`(${table.symbol} is null and ${table.kind} = 'fixed-income') or (${table.symbol} is not null and ${table.symbol} ~ '^[A-Z0-9][A-Z0-9.-]{0,19}$')`),
  check("investments_position_identity_valid", sql`${table.identityKey} ~ '^[a-f0-9]{64}$'`),
  check("investments_position_revision_valid", sql`${table.revision} > 0`),
]);

export const investmentMovements = pgTable("investment_movements", {
  ownerId: text("owner_id").notNull(), operationKey: uuid("operation_key").notNull(), positionId: uuid("position_id").notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().notNull(),
  kind: text().$type<"contribution" | "withdrawal" | "income" | "fee">().notNull(), amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
  occurredOn: date("occurred_on", { mode: "string" }).notNull(), note: text().notNull(), cancelled: boolean().default(false).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.operationKey] }),
  foreignKey({ name: "investments_movements_owner_position_fk", columns: [table.ownerId, table.positionId], foreignColumns: [investmentPositions.ownerId, investmentPositions.id] }),
  index("investments_movements_owner_date_idx").on(table.ownerId, table.occurredOn),
  check("investments_movements_kind_valid", sql`${table.kind} in ('contribution','withdrawal','income','fee')`),
  check("investments_movements_money_valid", sql`${table.amountCents} > 0`),
  check("investments_movements_note_valid", sql`length(${table.note}) <= 160 and ${table.note} !~ '[[:cntrl:]]'`),
  check("investments_movements_revision_valid", sql`${table.revision} > 0`),
]);

export const cardBankPayments = pgTable("card_bank_payments", {
  ownerId: text("owner_id").notNull(), sourceId: uuid("source_id").notNull(), accountId: uuid("account_id").notNull(),
  paymentId: text("payment_id").notNull(), reportingBillId: uuid("reporting_bill_id").notNull(), invoiceId: uuid("invoice_id"),
  amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(), paidOn: date("paid_on", { mode: "string" }).notNull(),
  payloadHash: text("payload_hash").notNull(), observedVersion: integer("observed_version").notNull(),
  state: text().$type<"recognized" | "matched_manual" | "review" | "ignored">().notNull(),
  manualOperationKey: text("manual_operation_key"), manualDecision: boolean("manual_decision").default(false).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.accountId, table.paymentId] }),
  foreignKey({ name: "card_bank_payments_owner_source_fk", columns: [table.ownerId, table.sourceId], foreignColumns: [bankSources.ownerId, bankSources.id] }),
  foreignKey({ name: "card_bank_payments_owner_invoice_fk", columns: [table.ownerId, table.invoiceId], foreignColumns: [cardInvoices.ownerId, cardInvoices.id] }),
  index("card_bank_payments_owner_invoice_idx").on(table.ownerId, table.invoiceId),
  check("card_bank_payments_id_valid", sql`length(${table.paymentId}) between 1 and 200 and ${table.paymentId} !~ '[[:cntrl:]]'`),
  check("card_bank_payments_amount_valid", sql`${table.amountCents} > 0`),
  check("card_bank_payments_state_valid", sql`${table.state} in ('recognized','matched_manual','review','ignored') and (${table.state} not in ('recognized','matched_manual') or ${table.invoiceId} is not null)`),
  check("card_bank_payments_hash_valid", sql`${table.payloadHash} ~ '^[a-f0-9]{64}$'`),
  check("card_bank_payments_revision_valid", sql`${table.revision} > 0 and ${table.observedVersion} > 0`),
]);

export const installmentPlans = pgTable("installment_plans", {
  ownerId: text("owner_id").notNull(), id: uuid().defaultRandom().notNull(), cardId: uuid("card_id").notNull(), operationKey: uuid("operation_key").notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, unknown>>().notNull(), description: text().notNull(), categoryId: text("category_id").notNull(),
  anchorMonth: date("anchor_month", { mode: "string" }).notNull(), anchorNumber: integer("anchor_number").notNull(), totalInstallments: integer("total_installments").notNull(),
  installmentCents: bigint("installment_cents", { mode: "bigint" }).notNull(),
  thirdPartyLabel: text("third_party_label"), thirdPartyCents: bigint("third_party_cents", { mode: "bigint" }).default(sql`0`).notNull(),
  sourceId: uuid("source_id"), accountId: uuid("account_id"), transactionId: uuid("transaction_id"), manualPurchaseId: uuid("manual_purchase_id"),
  active: boolean().default(true).notNull(), manualOverride: boolean("manual_override").default(false).notNull(), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("installment_plans_owner_operation_unique").on(table.ownerId, table.operationKey),
  unique("installment_plans_owner_anchor_unique").on(table.ownerId, table.sourceId, table.accountId, table.transactionId),
  unique("installment_plans_owner_manual_unique").on(table.ownerId, table.manualPurchaseId),
  foreignKey({ name: "installment_plans_owner_card_fk", columns: [table.ownerId, table.cardId], foreignColumns: [paymentCards.ownerId, paymentCards.id] }),
  foreignKey({ name: "installment_plans_owner_observation_fk", columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId], foreignColumns: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId] }),
  foreignKey({ name: "installment_plans_owner_manual_fk", columns: [table.ownerId, table.manualPurchaseId], foreignColumns: [manualPurchases.ownerId, manualPurchases.id] }),
  check("installment_plans_text_valid", sql`length(trim(${table.description})) between 1 and 160 and ${table.description} !~ '[[:cntrl:]]' and ${table.categoryId} in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')`),
  check("installment_plans_amount_valid", sql`${table.installmentCents} > 0`),
  check("installment_plans_responsibility_valid", sql`(${table.thirdPartyLabel} is null and ${table.thirdPartyCents} = 0) or (${table.thirdPartyLabel} is not null and length(trim(${table.thirdPartyLabel})) between 1 and 100 and ${table.thirdPartyLabel} !~ '[[:cntrl:]]' and ${table.thirdPartyCents} > 0 and ${table.thirdPartyCents} <= ${table.installmentCents})`),
  check("installment_plans_numbers_valid", sql`${table.anchorNumber} between 1 and 1000 and ${table.totalInstallments} between ${table.anchorNumber} and 1000`),
  check("installment_plans_month_valid", sql`extract(day from ${table.anchorMonth}) = 1`),
  check("installment_plans_anchor_valid", sql`((${table.sourceId} is null and ${table.accountId} is null and ${table.transactionId} is null) or (${table.sourceId} is not null and ${table.accountId} is not null and ${table.transactionId} is not null)) and not (${table.sourceId} is not null and ${table.manualPurchaseId} is not null)`),
  check("installment_plans_revision_valid", sql`${table.revision} > 0`),
]);

export const installmentObservationLinks = pgTable("installment_observation_links", {
  ownerId: text("owner_id").notNull(), planId: uuid("plan_id").notNull(), installmentNumber: integer("installment_number").notNull(),
  sourceId: uuid("source_id").notNull(), accountId: uuid("account_id").notNull(), transactionId: uuid("transaction_id").notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.planId, table.installmentNumber] }),
  unique("installment_links_owner_observation_unique").on(table.ownerId, table.sourceId, table.accountId, table.transactionId),
  foreignKey({ name: "installment_links_owner_plan_fk", columns: [table.ownerId, table.planId], foreignColumns: [installmentPlans.ownerId, installmentPlans.id] }),
  foreignKey({ name: "installment_links_owner_observation_fk", columns: [table.ownerId, table.sourceId, table.accountId, table.transactionId], foreignColumns: [bankPurchaseObservations.ownerId, bankPurchaseObservations.sourceId, bankPurchaseObservations.accountId, bankPurchaseObservations.transactionId] }),
  check("installment_links_number_valid", sql`${table.installmentNumber} between 1 and 1000`),
]);

export const marketWatchlist = pgTable("market_watchlist", {
  ownerId: text("owner_id").notNull(), id: uuid().defaultRandom().notNull(), operationKey: uuid("operation_key").notNull(),
  creationPayload: jsonb("creation_payload").$type<Record<string, string | number | null>>().notNull(), identityKey: text("identity_key").notNull(),
  name: text().notNull(), symbol: text(), kind: text().$type<"stock" | "fixed-income" | "fii" | "etf">().notNull(),
  targetCents: bigint("target_cents", { mode: "bigint" }), quoteCents: bigint("quote_cents", { mode: "bigint" }),
  quotedOn: date("quoted_on", { mode: "string" }), quoteSource: text("quote_source"), revision: integer().default(1).notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.id] }),
  unique("market_watchlist_operation_unique").on(table.ownerId, table.operationKey), unique("market_watchlist_identity_unique").on(table.ownerId, table.identityKey),
  check("market_watchlist_kind_valid", sql`${table.kind} in ('stock','fixed-income','fii','etf')`),
  check("market_watchlist_name_valid", sql`length(trim(${table.name})) between 1 and 120 and ${table.name} !~ '[[:cntrl:]]'`),
  check("market_watchlist_symbol_valid", sql`(${table.symbol} is null and ${table.kind} = 'fixed-income') or (${table.symbol} is not null and ${table.symbol} ~ '^[A-Z0-9][A-Z0-9.-]{0,19}$')`),
  check("market_watchlist_money_valid", sql`(${table.targetCents} is null or ${table.targetCents} > 0) and (${table.quoteCents} is null or ${table.quoteCents} > 0)`),
  check("market_watchlist_quote_valid", sql`(${table.quoteCents} is null and ${table.quotedOn} is null and ${table.quoteSource} is null) or (${table.quoteCents} is not null and ${table.quotedOn} is not null and ${table.quoteSource} is not null and length(trim(${table.quoteSource})) between 1 and 160 and ${table.quoteSource} !~ '[[:cntrl:]]')`),
  check("market_watchlist_identity_valid", sql`${table.identityKey} ~ '^[a-f0-9]{64}$'`), check("market_watchlist_revision_valid", sql`${table.revision} > 0`),
]);

export const bankPreviewChecks = pgTable("bank_preview_checks", {
  ownerId: text("owner_id").notNull(), sourceId: uuid("source_id").notNull(), accountId: uuid("account_id").notNull(),
  active: boolean().default(true).notNull(),
  periodKey: text("period_key").notNull(), totalCents: bigint("total_cents", { mode: "bigint" }).notNull(),
  basisFingerprint: text("basis_fingerprint").notNull(), checkedOn: date("checked_on", { mode: "string" }).notNull(),
  revision: integer().default(1).notNull(), updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sourceId, table.accountId, table.periodKey] }),
  foreignKey({ name: "bank_preview_checks_owner_preview_fk", columns: [table.ownerId, table.sourceId, table.accountId, table.periodKey],
    foreignColumns: [bankOpenPreviews.ownerId, bankOpenPreviews.sourceId, bankOpenPreviews.accountId, bankOpenPreviews.periodKey] }),
  check("bank_preview_checks_period_valid", sql`${table.periodKey} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left(${table.periodKey},4)<>'0000'`),
  check("bank_preview_checks_amount_valid", sql`${table.totalCents} >= 0`),
  check("bank_preview_checks_fingerprint_valid", sql`${table.basisFingerprint} ~ '^[a-f0-9]{64}$'`),
  check("bank_preview_checks_revision_valid", sql`${table.revision}>0`),
]);

/** Planning choices only. A row is never a receipt or a change of competence. */
export const paymentProjectionSettlements = pgTable("payment_projection_settlements", {
  ownerId: text("owner_id").notNull(), key: text().notNull(),
  kind: text().$type<"bill" | "cards">().notNull(), billId: uuid("bill_id"),
  originMonth: date("origin_month", { mode: "string" }).notNull(),
  scheduledMonth: date("scheduled_month", { mode: "string" }).notNull(),
  revision: integer().default(1).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.key] }),
  foreignKey({ name: "payment_projection_owner_bill_fk", columns: [table.ownerId, table.billId], foreignColumns: [bills.ownerId, bills.id] }),
  index("payment_projection_owner_month_idx").on(table.ownerId, table.originMonth, table.scheduledMonth),
  check("payment_projection_key_valid", sql`(${table.kind} = 'bill' and ${table.billId} is not null and ${table.key} = 'bill:' || ${table.billId}::text) or (${table.kind} = 'cards' and ${table.billId} is null and ${table.key} = 'cards:' || to_char(${table.originMonth}, 'YYYY-MM'))`),
  check("payment_projection_month_valid", sql`extract(day from ${table.originMonth}) = 1 and extract(day from ${table.scheduledMonth}) = 1 and ${table.originMonth} >= date '2027-01-01' and ${table.scheduledMonth} >= ${table.originMonth} and ${table.scheduledMonth} < date '2100-01-01'`),
  check("payment_projection_revision_valid", sql`${table.revision} > 0`),
]);
