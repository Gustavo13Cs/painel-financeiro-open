CREATE TABLE "bank_purchase_observations" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"description" text,
	"amount_cents" bigint,
	"reported_amount" text,
	"rounded_to_cents" boolean DEFAULT false NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"kind" text NOT NULL,
	"purchase_date" date,
	"transaction_date" date,
	"bill_id" uuid,
	"forecast_month" text,
	"provider_category" text,
	"provider_category_id" text,
	"installment_number" integer,
	"total_installments" integer,
	"observed_at" timestamp with time zone NOT NULL,
	"observed_version" integer NOT NULL,
	CONSTRAINT "bank_purchase_observations_owner_id_source_id_account_id_transaction_id_pk" PRIMARY KEY("owner_id","source_id","account_id","transaction_id"),
	CONSTRAINT "bank_purchases_status_valid" CHECK ("bank_purchase_observations"."status" in ('POSTED','PENDING')),
	CONSTRAINT "bank_purchases_kind_valid" CHECK ("bank_purchase_observations"."kind" in ('purchase','refund','payment','unknown')),
	CONSTRAINT "bank_purchases_version_valid" CHECK ("bank_purchase_observations"."observed_version" > 0),
	CONSTRAINT "bank_purchases_forecast_valid" CHECK ("bank_purchase_observations"."forecast_month" is null or ("bank_purchase_observations"."forecast_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and substring("bank_purchase_observations"."forecast_month" from 1 for 4) <> '0000')),
	CONSTRAINT "bank_purchases_installments_valid" CHECK (("bank_purchase_observations"."installment_number" is null or "bank_purchase_observations"."installment_number" > 0) and ("bank_purchase_observations"."total_installments" is null or "bank_purchase_observations"."total_installments" > 0) and ("bank_purchase_observations"."installment_number" is null or "bank_purchase_observations"."total_installments" is null or "bank_purchase_observations"."installment_number" <= "bank_purchase_observations"."total_installments"))
);
--> statement-breakpoint
CREATE TABLE "bill_expense_details" (
	"owner_id" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"plan_key" text,
	"category_id" text NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "bill_expense_details_owner_id_bill_id_pk" PRIMARY KEY("owner_id","bill_id"),
	CONSTRAINT "bill_expense_details_plan_valid" CHECK ("bill_expense_details"."plan_key" is null or "bill_expense_details"."plan_key" in ('agua','luz','internet','doacoes','tv','outros','parcela-veiculo')),
	CONSTRAINT "bill_expense_details_category_valid" CHECK ("bill_expense_details"."category_id" in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')),
	CONSTRAINT "bill_expense_details_revision_valid" CHECK ("bill_expense_details"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "expense_budget_targets" (
	"owner_id" text NOT NULL,
	"month_start" date NOT NULL,
	"key" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "expense_budget_targets_owner_id_month_start_key_pk" PRIMARY KEY("owner_id","month_start","key"),
	CONSTRAINT "expense_budget_targets_month_valid" CHECK (extract(day from "expense_budget_targets"."month_start") = 1 and "expense_budget_targets"."month_start" >= date '2027-01-01'),
	CONSTRAINT "expense_budget_targets_key_valid" CHECK ("expense_budget_targets"."key" in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','adicionais')),
	CONSTRAINT "expense_budget_targets_money_valid" CHECK ("expense_budget_targets"."amount_cents" >= 0),
	CONSTRAINT "expense_budget_targets_revision_valid" CHECK ("expense_budget_targets"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "expense_month_coverage" (
	"owner_id" text NOT NULL,
	"month_start" date NOT NULL,
	"key" text NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL,
	"fingerprint" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "expense_month_coverage_owner_id_month_start_key_pk" PRIMARY KEY("owner_id","month_start","key"),
	CONSTRAINT "expense_month_coverage_month_valid" CHECK (extract(day from "expense_month_coverage"."month_start") = 1 and "expense_month_coverage"."month_start" >= date '2027-01-01'),
	CONSTRAINT "expense_month_coverage_key_valid" CHECK ("expense_month_coverage"."key" in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','adicionais')),
	CONSTRAINT "expense_month_coverage_fingerprint_valid" CHECK ("expense_month_coverage"."fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "expense_month_coverage_revision_valid" CHECK ("expense_month_coverage"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "manual_purchases" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"operation_key" uuid NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"card_id" uuid NOT NULL,
	"description" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"category_id" text NOT NULL,
	"purchase_date" date NOT NULL,
	"month_start" date NOT NULL,
	"status" text NOT NULL,
	"kind" text NOT NULL,
	"linked_source_id" uuid,
	"linked_account_id" uuid,
	"linked_transaction_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "manual_purchases_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "manual_purchases_owner_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "manual_purchases_owner_link_unique" UNIQUE("owner_id","linked_source_id","linked_account_id","linked_transaction_id"),
	CONSTRAINT "manual_purchases_money_valid" CHECK ("manual_purchases"."amount_cents" >= 0),
	CONSTRAINT "manual_purchases_month_valid" CHECK (extract(day from "manual_purchases"."month_start") = 1),
	CONSTRAINT "manual_purchases_status_valid" CHECK ("manual_purchases"."status" in ('POSTED','PENDING')),
	CONSTRAINT "manual_purchases_kind_valid" CHECK ("manual_purchases"."kind" in ('purchase','refund')),
	CONSTRAINT "manual_purchases_category_valid" CHECK ("manual_purchases"."category_id" in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')),
	CONSTRAINT "manual_purchases_description_valid" CHECK (length(trim("manual_purchases"."description")) between 1 and 160 and "manual_purchases"."description" !~ '[[:cntrl:]]'),
	CONSTRAINT "manual_purchases_link_valid" CHECK (("manual_purchases"."linked_source_id" is null and "manual_purchases"."linked_account_id" is null and "manual_purchases"."linked_transaction_id" is null) or ("manual_purchases"."linked_source_id" is not null and "manual_purchases"."linked_account_id" is not null and "manual_purchases"."linked_transaction_id" is not null)),
	CONSTRAINT "manual_purchases_revision_valid" CHECK ("manual_purchases"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_adjustments" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"category_id" text,
	"amount_cents" bigint,
	"month_start" date,
	"status" text,
	"kind" text,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "purchase_adjustments_owner_id_source_id_account_id_transaction_id_pk" PRIMARY KEY("owner_id","source_id","account_id","transaction_id"),
	CONSTRAINT "purchase_adjustments_status_valid" CHECK ("purchase_adjustments"."status" is null or "purchase_adjustments"."status" in ('POSTED','PENDING')),
	CONSTRAINT "purchase_adjustments_kind_valid" CHECK ("purchase_adjustments"."kind" is null or "purchase_adjustments"."kind" in ('purchase','refund','payment','unknown')),
	CONSTRAINT "purchase_adjustments_month_valid" CHECK ("purchase_adjustments"."month_start" is null or extract(day from "purchase_adjustments"."month_start") = 1),
	CONSTRAINT "purchase_adjustments_category_valid" CHECK ("purchase_adjustments"."category_id" is null or "purchase_adjustments"."category_id" in ('moradia','alimentacao','transporte','saude','educacao','lazer','outros','sem-categoria')),
	CONSTRAINT "purchase_adjustments_revision_valid" CHECK ("purchase_adjustments"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_purchase_observations" ADD CONSTRAINT "bank_purchases_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "bank_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_expense_details" ADD CONSTRAINT "bill_expense_details_owner_bill_fk" FOREIGN KEY ("owner_id","bill_id") REFERENCES "bills"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_purchases" ADD CONSTRAINT "manual_purchases_owner_card_fk" FOREIGN KEY ("owner_id","card_id") REFERENCES "payment_cards"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_purchases" ADD CONSTRAINT "manual_purchases_owner_observation_fk" FOREIGN KEY ("owner_id","linked_source_id","linked_account_id","linked_transaction_id") REFERENCES "bank_purchase_observations"("owner_id","source_id","account_id","transaction_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_adjustments" ADD CONSTRAINT "purchase_adjustments_owner_observation_fk" FOREIGN KEY ("owner_id","source_id","account_id","transaction_id") REFERENCES "bank_purchase_observations"("owner_id","source_id","account_id","transaction_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_purchases_owner_bill_idx" ON "bank_purchase_observations" USING btree ("owner_id","source_id","account_id","bill_id");--> statement-breakpoint
CREATE INDEX "manual_purchases_owner_month_idx" ON "manual_purchases" USING btree ("owner_id","month_start");