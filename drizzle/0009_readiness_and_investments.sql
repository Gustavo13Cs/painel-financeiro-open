CREATE TABLE "card_invoice_checks" (
	"owner_id" text NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"due_date" date NOT NULL,
	"checked_on" date NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "card_invoice_checks_owner_id_invoice_id_pk" PRIMARY KEY("owner_id","invoice_id"),
	CONSTRAINT "card_checks_money_valid" CHECK ("card_invoice_checks"."amount_cents" >= 0),
	CONSTRAINT "card_checks_revision_valid" CHECK ("card_invoice_checks"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "investment_movements" (
	"owner_id" text NOT NULL,
	"operation_key" uuid NOT NULL,
	"position_id" uuid NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"kind" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "investment_movements_owner_id_operation_key_pk" PRIMARY KEY("owner_id","operation_key"),
	CONSTRAINT "investments_movements_kind_valid" CHECK ("investment_movements"."kind" in ('contribution','withdrawal','income','fee')),
	CONSTRAINT "investments_movements_money_valid" CHECK ("investment_movements"."amount_cents" > 0),
	CONSTRAINT "investments_movements_note_valid" CHECK (length("investment_movements"."note") <= 160 and "investment_movements"."note" !~ '[[:cntrl:]]'),
	CONSTRAINT "investments_movements_revision_valid" CHECK ("investment_movements"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "investment_positions" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"operation_key" uuid NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"identity_key" text NOT NULL,
	"name" text NOT NULL,
	"symbol" text,
	"kind" text NOT NULL,
	"institution" text NOT NULL,
	"quantity_atoms" bigint,
	"cost_cents" bigint NOT NULL,
	"market_value_cents" bigint,
	"as_of" date NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "investment_positions_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "investments_position_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "investments_position_identity_unique" UNIQUE("owner_id","identity_key"),
	CONSTRAINT "investments_position_kind_valid" CHECK ("investment_positions"."kind" in ('stock','fixed-income','fii','etf')),
	CONSTRAINT "investments_position_money_valid" CHECK ("investment_positions"."cost_cents" >= 0 and ("investment_positions"."market_value_cents" is null or "investment_positions"."market_value_cents" >= 0) and ("investment_positions"."quantity_atoms" is null or "investment_positions"."quantity_atoms" >= 0)),
	CONSTRAINT "investments_position_name_valid" CHECK (length(trim("investment_positions"."name")) between 1 and 120 and length(trim("investment_positions"."institution")) between 1 and 100 and "investment_positions"."name" !~ '[[:cntrl:]]' and "investment_positions"."institution" !~ '[[:cntrl:]]'),
	CONSTRAINT "investments_position_symbol_valid" CHECK (("investment_positions"."symbol" is null and "investment_positions"."kind" = 'fixed-income') or ("investment_positions"."symbol" is not null and "investment_positions"."symbol" ~ '^[A-Z0-9][A-Z0-9.-]{0,19}$')),
	CONSTRAINT "investments_position_identity_valid" CHECK ("investment_positions"."identity_key" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "investments_position_revision_valid" CHECK ("investment_positions"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "market_watchlist" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"operation_key" uuid NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"identity_key" text NOT NULL,
	"name" text NOT NULL,
	"symbol" text,
	"kind" text NOT NULL,
	"target_cents" bigint,
	"quote_cents" bigint,
	"quoted_on" date,
	"quote_source" text,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "market_watchlist_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "market_watchlist_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "market_watchlist_identity_unique" UNIQUE("owner_id","identity_key"),
	CONSTRAINT "market_watchlist_kind_valid" CHECK ("market_watchlist"."kind" in ('stock','fixed-income','fii','etf')),
	CONSTRAINT "market_watchlist_name_valid" CHECK (length(trim("market_watchlist"."name")) between 1 and 120 and "market_watchlist"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "market_watchlist_symbol_valid" CHECK (("market_watchlist"."symbol" is null and "market_watchlist"."kind" = 'fixed-income') or ("market_watchlist"."symbol" is not null and "market_watchlist"."symbol" ~ '^[A-Z0-9][A-Z0-9.-]{0,19}$')),
	CONSTRAINT "market_watchlist_money_valid" CHECK (("market_watchlist"."target_cents" is null or "market_watchlist"."target_cents" > 0) and ("market_watchlist"."quote_cents" is null or "market_watchlist"."quote_cents" > 0)),
	CONSTRAINT "market_watchlist_quote_valid" CHECK (("market_watchlist"."quote_cents" is null and "market_watchlist"."quoted_on" is null and "market_watchlist"."quote_source" is null) or ("market_watchlist"."quote_cents" is not null and "market_watchlist"."quoted_on" is not null and "market_watchlist"."quote_source" is not null and length(trim("market_watchlist"."quote_source")) between 1 and 160 and "market_watchlist"."quote_source" !~ '[[:cntrl:]]')),
	CONSTRAINT "market_watchlist_identity_valid" CHECK ("market_watchlist"."identity_key" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "market_watchlist_revision_valid" CHECK ("market_watchlist"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "planning_bill_origins" (
	"owner_id" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"month_start" date NOT NULL,
	"key" text NOT NULL,
	"source_amount_cents" bigint NOT NULL,
	"needs_review" boolean DEFAULT false NOT NULL,
	CONSTRAINT "planning_bill_origins_owner_id_bill_id_pk" PRIMARY KEY("owner_id","bill_id"),
	CONSTRAINT "planning_bills_source_cell_unique" UNIQUE("owner_id","source_id","month_start","key"),
	CONSTRAINT "planning_bills_key_valid" CHECK ("planning_bill_origins"."key" in ('agua','luz','internet','tv','parcela-veiculo')),
	CONSTRAINT "planning_bills_month_valid" CHECK (extract(day from "planning_bill_origins"."month_start") = 1 and "planning_bill_origins"."month_start" >= date '2027-01-01'),
	CONSTRAINT "planning_bills_money_valid" CHECK ("planning_bill_origins"."source_amount_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "card_invoice_checks" ADD CONSTRAINT "card_checks_owner_invoice_fk" FOREIGN KEY ("owner_id","invoice_id") REFERENCES "card_invoices"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_movements" ADD CONSTRAINT "investments_movements_owner_position_fk" FOREIGN KEY ("owner_id","position_id") REFERENCES "investment_positions"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_bill_origins" ADD CONSTRAINT "planning_bills_owner_bill_fk" FOREIGN KEY ("owner_id","bill_id") REFERENCES "bills"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_bill_origins" ADD CONSTRAINT "planning_bills_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "sheet_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "investments_movements_owner_date_idx" ON "investment_movements" USING btree ("owner_id","occurred_on");