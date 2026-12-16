CREATE TABLE "finance_month_settings" (
	"owner_id" text NOT NULL,
	"month_start" date NOT NULL,
	"key" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "finance_month_settings_owner_id_month_start_key_pk" PRIMARY KEY("owner_id","month_start","key"),
	CONSTRAINT "finance_month_settings_month_valid" CHECK (extract(day from "finance_month_settings"."month_start") = 1 and "finance_month_settings"."month_start" >= date '2027-01-01'),
	CONSTRAINT "finance_month_settings_key_valid" CHECK ("finance_month_settings"."key" in ('cartao','agua','luz','internet','doacoes','tv','outros','parcela-veiculo','other-cards')),
	CONSTRAINT "finance_month_settings_money_valid" CHECK ("finance_month_settings"."amount_cents" between 0 and 99999999999999),
	CONSTRAINT "finance_month_settings_revision_valid" CHECK ("finance_month_settings"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "finance_sheet_extras" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"month_start" date NOT NULL,
	"operation_key" uuid NOT NULL,
	"description" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"target_cents" bigint NOT NULL,
	CONSTRAINT "finance_sheet_extras_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "finance_sheet_extras_owner_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "finance_sheet_extras_month_valid" CHECK (extract(day from "finance_sheet_extras"."month_start") = 1 and "finance_sheet_extras"."month_start" >= date '2027-01-01'),
	CONSTRAINT "finance_sheet_extras_description_valid" CHECK (length(trim("finance_sheet_extras"."description")) between 1 and 160 and "finance_sheet_extras"."description" !~ '[[:cntrl:]]'),
	CONSTRAINT "finance_sheet_extras_money_valid" CHECK ("finance_sheet_extras"."amount_cents" > 0 and "finance_sheet_extras"."target_cents" >= "finance_sheet_extras"."amount_cents" and "finance_sheet_extras"."target_cents" <= 99999999999999)
);
--> statement-breakpoint
ALTER TABLE "finance_sheet_extras" ADD CONSTRAINT "finance_sheet_extras_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "sheet_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;
