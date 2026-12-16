CREATE TABLE "card_invoice_bill_links" (
	"owner_id" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	CONSTRAINT "card_invoice_bill_links_owner_id_bill_id_pk" PRIMARY KEY("owner_id","bill_id"),
	CONSTRAINT "card_invoice_bill_links_owner_invoice_unique" UNIQUE("owner_id","invoice_id")
);
--> statement-breakpoint
CREATE TABLE "card_invoice_payments" (
	"owner_id" text NOT NULL,
	"operation_key" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"paid_on" date NOT NULL,
	CONSTRAINT "card_invoice_payments_owner_id_operation_key_pk" PRIMARY KEY("owner_id","operation_key"),
	CONSTRAINT "card_invoice_payments_positive" CHECK ("card_invoice_payments"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "card_invoices" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"operation_key" uuid,
	"creation_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"month_start" date NOT NULL,
	"due_date" date NOT NULL,
	"closing_date" date,
	"api_bill_id" uuid,
	"api_total_cents" bigint,
	"api_observed_version" integer,
	"manual_total_cents" bigint,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "card_invoices_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "card_invoices_owner_card_month_unique" UNIQUE("owner_id","card_id","month_start"),
	CONSTRAINT "card_invoices_owner_card_bill_unique" UNIQUE("owner_id","card_id","api_bill_id"),
	CONSTRAINT "card_invoices_owner_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "card_invoices_month_valid" CHECK (extract(day from "card_invoices"."month_start") = 1 and date_trunc('month', "card_invoices"."due_date"::timestamp)::date = "card_invoices"."month_start"),
	CONSTRAINT "card_invoices_amount_valid" CHECK (("card_invoices"."manual_total_cents" is null or "card_invoices"."manual_total_cents" >= 0) and ("card_invoices"."api_bill_id" is not null or "card_invoices"."manual_total_cents" is not null)),
	CONSTRAINT "card_invoices_api_valid" CHECK (("card_invoices"."api_bill_id" is null and "card_invoices"."api_total_cents" is null and "card_invoices"."api_observed_version" is null) or ("card_invoices"."api_bill_id" is not null and "card_invoices"."api_total_cents" is not null and "card_invoices"."api_observed_version" is not null and "card_invoices"."api_observed_version" > 0)),
	CONSTRAINT "card_invoices_revision_valid" CHECK ("card_invoices"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "card_month_coverage" (
	"owner_id" text NOT NULL,
	"month_start" date NOT NULL,
	"card_ids" jsonb NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "card_month_coverage_owner_id_month_start_pk" PRIMARY KEY("owner_id","month_start"),
	CONSTRAINT "card_month_coverage_month_valid" CHECK (extract(day from "card_month_coverage"."month_start") = 1 and "card_month_coverage"."month_start" >= date '2027-01-01'),
	CONSTRAINT "card_month_coverage_ids_valid" CHECK (jsonb_typeof("card_month_coverage"."card_ids") = 'array' and jsonb_array_length("card_month_coverage"."card_ids") between 1 and 1000),
	CONSTRAINT "card_month_coverage_revision_valid" CHECK ("card_month_coverage"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "payment_cards" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"operation_key" uuid DEFAULT gen_random_uuid() NOT NULL,
	"creation_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"name" text NOT NULL,
	"closing_day" integer,
	"due_day" integer,
	"source_id" uuid,
	"account_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "payment_cards_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "payment_cards_owner_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "payment_cards_owner_account_unique" UNIQUE("owner_id","source_id","account_id"),
	CONSTRAINT "payment_cards_name_valid" CHECK (length(trim("payment_cards"."name")) between 1 and 100 and "payment_cards"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "payment_cards_cycle_valid" CHECK (("payment_cards"."closing_day" is null or "payment_cards"."closing_day" between 1 and 31) and ("payment_cards"."due_day" is null or "payment_cards"."due_day" between 1 and 31)),
	CONSTRAINT "payment_cards_binding_valid" CHECK (("payment_cards"."source_id" is null) = ("payment_cards"."account_id" is null)),
	CONSTRAINT "payment_cards_revision_valid" CHECK ("payment_cards"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "card_invoice_bill_links" ADD CONSTRAINT "card_invoice_links_owner_bill_fk" FOREIGN KEY ("owner_id","bill_id") REFERENCES "bills"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_invoice_bill_links" ADD CONSTRAINT "card_invoice_links_owner_invoice_fk" FOREIGN KEY ("owner_id","invoice_id") REFERENCES "card_invoices"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_invoice_payments" ADD CONSTRAINT "card_invoice_payments_owner_invoice_fk" FOREIGN KEY ("owner_id","invoice_id") REFERENCES "card_invoices"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_invoices" ADD CONSTRAINT "card_invoices_owner_card_fk" FOREIGN KEY ("owner_id","card_id") REFERENCES "payment_cards"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_cards" ADD CONSTRAINT "payment_cards_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "bank_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_invoice_payments_owner_invoice_idx" ON "card_invoice_payments" USING btree ("owner_id","invoice_id");