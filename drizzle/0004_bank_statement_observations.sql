CREATE TABLE "bank_sources" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"institution" text NOT NULL,
	"item_id" uuid NOT NULL,
	"last_successful_sync_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"last_completed_version" integer DEFAULT 0 NOT NULL,
	"lease_version" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	CONSTRAINT "bank_sources_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "bank_sources_owner_institution_unique" UNIQUE("owner_id","institution"),
	CONSTRAINT "bank_sources_owner_item_unique" UNIQUE("owner_id","item_id"),
	CONSTRAINT "bank_sources_institution_valid" CHECK ("bank_sources"."institution" in ('nubank', 'mercado-pago')),
	CONSTRAINT "bank_sources_versions_valid" CHECK ("bank_sources"."last_completed_version" >= 0 and "bank_sources"."lease_version" >= "bank_sources"."last_completed_version"),
	CONSTRAINT "bank_sources_error_code_valid" CHECK ("bank_sources"."last_error" is null or "bank_sources"."last_error" ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE TABLE "bank_statement_observations" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"account_label" text NOT NULL,
	"total_cents" bigint NOT NULL,
	"reported_total" text NOT NULL,
	"rounded_to_cents" boolean NOT NULL,
	"currency" text NOT NULL,
	"due_date" date NOT NULL,
	"closing_date" date,
	"observed_at" timestamp with time zone NOT NULL,
	"observed_version" integer NOT NULL,
	CONSTRAINT "bank_statements_owner_source_account_bill_pk" PRIMARY KEY("owner_id","source_id","account_id","bill_id"),
	CONSTRAINT "bank_statements_currency_valid" CHECK ("bank_statement_observations"."currency" = 'BRL'),
	CONSTRAINT "bank_statements_label_valid" CHECK (length(trim("bank_statement_observations"."account_label")) between 1 and 256),
	CONSTRAINT "bank_statements_reported_total_valid" CHECK (length("bank_statement_observations"."reported_total") between 1 and 512 and "bank_statement_observations"."reported_total" ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$'),
	CONSTRAINT "bank_statements_due_date_valid" CHECK ("bank_statement_observations"."due_date" between date '0001-01-01' and date '9999-12-31'),
	CONSTRAINT "bank_statements_closing_date_valid" CHECK ("bank_statement_observations"."closing_date" is null or "bank_statement_observations"."closing_date" between date '0001-01-01' and date '9999-12-31'),
	CONSTRAINT "bank_statements_observed_version_valid" CHECK ("bank_statement_observations"."observed_version" > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_statement_observations" ADD CONSTRAINT "bank_statements_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "bank_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_statements_owner_source_due_idx" ON "bank_statement_observations" USING btree ("owner_id","source_id","due_date");
