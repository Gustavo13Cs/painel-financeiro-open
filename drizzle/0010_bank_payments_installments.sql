CREATE TABLE "card_bank_payments" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"payment_id" text NOT NULL,
	"reporting_bill_id" uuid NOT NULL,
	"invoice_id" uuid,
	"amount_cents" bigint NOT NULL,
	"paid_on" date NOT NULL,
	"payload_hash" text NOT NULL,
	"observed_version" integer NOT NULL,
	"state" text NOT NULL,
	"manual_operation_key" text,
	"manual_decision" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "card_bank_payments_owner_id_source_id_account_id_payment_id_pk" PRIMARY KEY("owner_id","source_id","account_id","payment_id"),
	CONSTRAINT "card_bank_payments_id_valid" CHECK (length("card_bank_payments"."payment_id") between 1 and 200 and "card_bank_payments"."payment_id" !~ '[[:cntrl:]]'),
	CONSTRAINT "card_bank_payments_amount_valid" CHECK ("card_bank_payments"."amount_cents" > 0),
	CONSTRAINT "card_bank_payments_state_valid" CHECK ("card_bank_payments"."state" in ('recognized','matched_manual','review','ignored') and ("card_bank_payments"."state" not in ('recognized','matched_manual') or "card_bank_payments"."invoice_id" is not null)),
	CONSTRAINT "card_bank_payments_hash_valid" CHECK ("card_bank_payments"."payload_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "card_bank_payments_revision_valid" CHECK ("card_bank_payments"."revision" > 0 and "card_bank_payments"."observed_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "installment_observation_links" (
	"owner_id" text NOT NULL,
	"plan_id" uuid NOT NULL,
	"installment_number" integer NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	CONSTRAINT "installment_observation_links_owner_id_plan_id_installment_number_pk" PRIMARY KEY("owner_id","plan_id","installment_number"),
	CONSTRAINT "installment_links_owner_observation_unique" UNIQUE("owner_id","source_id","account_id","transaction_id"),
	CONSTRAINT "installment_links_number_valid" CHECK ("installment_observation_links"."installment_number" between 1 and 1000)
);
--> statement-breakpoint
CREATE TABLE "installment_plans" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"operation_key" uuid NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"description" text NOT NULL,
	"category_id" text NOT NULL,
	"anchor_month" date NOT NULL,
	"anchor_number" integer NOT NULL,
	"total_installments" integer NOT NULL,
	"installment_cents" bigint NOT NULL,
	"source_id" uuid,
	"account_id" uuid,
	"transaction_id" uuid,
	"manual_purchase_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"manual_override" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "installment_plans_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "installment_plans_owner_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "installment_plans_owner_anchor_unique" UNIQUE("owner_id","source_id","account_id","transaction_id"),
	CONSTRAINT "installment_plans_owner_manual_unique" UNIQUE("owner_id","manual_purchase_id"),
	CONSTRAINT "installment_plans_text_valid" CHECK (length(trim("installment_plans"."description")) between 1 and 160 and "installment_plans"."description" !~ '[[:cntrl:]]' and "installment_plans"."category_id" in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')),
	CONSTRAINT "installment_plans_amount_valid" CHECK ("installment_plans"."installment_cents" > 0),
	CONSTRAINT "installment_plans_numbers_valid" CHECK ("installment_plans"."anchor_number" between 1 and 1000 and "installment_plans"."total_installments" between "installment_plans"."anchor_number" and 1000),
	CONSTRAINT "installment_plans_month_valid" CHECK (extract(day from "installment_plans"."anchor_month") = 1),
	CONSTRAINT "installment_plans_anchor_valid" CHECK ((("installment_plans"."source_id" is null and "installment_plans"."account_id" is null and "installment_plans"."transaction_id" is null) or ("installment_plans"."source_id" is not null and "installment_plans"."account_id" is not null and "installment_plans"."transaction_id" is not null)) and not ("installment_plans"."source_id" is not null and "installment_plans"."manual_purchase_id" is not null)),
	CONSTRAINT "installment_plans_revision_valid" CHECK ("installment_plans"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_statement_observations" ADD COLUMN "payments" jsonb;--> statement-breakpoint
ALTER TABLE "card_bank_payments" ADD CONSTRAINT "card_bank_payments_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "bank_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_bank_payments" ADD CONSTRAINT "card_bank_payments_owner_invoice_fk" FOREIGN KEY ("owner_id","invoice_id") REFERENCES "card_invoices"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installment_observation_links" ADD CONSTRAINT "installment_links_owner_plan_fk" FOREIGN KEY ("owner_id","plan_id") REFERENCES "installment_plans"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installment_observation_links" ADD CONSTRAINT "installment_links_owner_observation_fk" FOREIGN KEY ("owner_id","source_id","account_id","transaction_id") REFERENCES "bank_purchase_observations"("owner_id","source_id","account_id","transaction_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installment_plans" ADD CONSTRAINT "installment_plans_owner_card_fk" FOREIGN KEY ("owner_id","card_id") REFERENCES "payment_cards"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installment_plans" ADD CONSTRAINT "installment_plans_owner_observation_fk" FOREIGN KEY ("owner_id","source_id","account_id","transaction_id") REFERENCES "bank_purchase_observations"("owner_id","source_id","account_id","transaction_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installment_plans" ADD CONSTRAINT "installment_plans_owner_manual_fk" FOREIGN KEY ("owner_id","manual_purchase_id") REFERENCES "manual_purchases"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_bank_payments_owner_invoice_idx" ON "card_bank_payments" USING btree ("owner_id","invoice_id");