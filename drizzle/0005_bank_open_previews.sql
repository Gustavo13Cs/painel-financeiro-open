CREATE TABLE "bank_open_previews" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"account_label" text NOT NULL,
	"period_key" text NOT NULL,
	"total_cents" bigint NOT NULL,
	"reported_total" text NOT NULL,
	"rounded_to_cents" boolean NOT NULL,
	"transaction_ids" jsonb NOT NULL,
	"excluded_payment_count" integer NOT NULL,
	"expected_closing_date" date,
	"observed_at" timestamp with time zone NOT NULL,
	"observed_version" integer NOT NULL,
	"resolved_bill_id" uuid,
	CONSTRAINT "bank_open_previews_owner_source_account_period_pk" PRIMARY KEY("owner_id","source_id","account_id","period_key"),
	CONSTRAINT "bank_open_previews_label_valid" CHECK (length(trim("bank_open_previews"."account_label")) between 1 and 256),
	CONSTRAINT "bank_open_previews_period_valid" CHECK ("bank_open_previews"."period_key" = 'unassigned' or ("bank_open_previews"."period_key" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and substring("bank_open_previews"."period_key" from 1 for 4) <> '0000')),
	CONSTRAINT "bank_open_previews_reported_total_valid" CHECK (length("bank_open_previews"."reported_total") between 1 and 512 and "bank_open_previews"."reported_total" ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$'),
	CONSTRAINT "bank_open_previews_transaction_ids_valid" CHECK (jsonb_typeof("bank_open_previews"."transaction_ids") = 'array' and jsonb_array_length("bank_open_previews"."transaction_ids") between 1 and 10000),
	CONSTRAINT "bank_open_previews_excluded_count_valid" CHECK ("bank_open_previews"."excluded_payment_count" between 0 and 10000),
	CONSTRAINT "bank_open_previews_version_valid" CHECK ("bank_open_previews"."observed_version" > 0),
	CONSTRAINT "bank_open_previews_expected_closing_valid" CHECK ("bank_open_previews"."expected_closing_date" is null or "bank_open_previews"."expected_closing_date" between date '0001-01-01' and date '9999-12-31')
);
--> statement-breakpoint
ALTER TABLE "bank_open_previews" ADD CONSTRAINT "bank_open_previews_owner_source_fk" FOREIGN KEY ("owner_id","source_id") REFERENCES "bank_sources"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_open_previews_owner_source_period_idx" ON "bank_open_previews" USING btree ("owner_id","source_id","period_key");
