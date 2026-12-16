CREATE TABLE "google_sheet_grants" (
	"owner_id" text PRIMARY KEY NOT NULL,
	"refresh_token_cipher" text NOT NULL,
	"scope" text NOT NULL,
	CONSTRAINT "google_sheet_grants_values_present" CHECK (length(trim("google_sheet_grants"."refresh_token_cipher")) > 0 and length(trim("google_sheet_grants"."scope")) > 0)
);
--> statement-breakpoint
CREATE TABLE "sheet_plan_cells" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"source_year" integer NOT NULL,
	"month_start" date NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"kind" text NOT NULL,
	"category_id" text NOT NULL,
	"cell" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"base_cents" bigint NOT NULL,
	"remote_cents" bigint NOT NULL,
	"writable" boolean NOT NULL,
	"state" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "sheet_plan_cells_owner_id_source_id_month_start_key_pk" PRIMARY KEY("owner_id","source_id","month_start","key"),
	CONSTRAINT "sheet_plan_cells_owner_source_month_cell_unique" UNIQUE("owner_id","source_id","month_start","cell"),
	CONSTRAINT "sheet_plan_cells_month_valid" CHECK (extract(day from "sheet_plan_cells"."month_start") = 1 and extract(year from "sheet_plan_cells"."month_start") = "sheet_plan_cells"."source_year" and "sheet_plan_cells"."source_year" between 1 and 9999),
	CONSTRAINT "sheet_plan_cells_money_nonnegative" CHECK ("sheet_plan_cells"."amount_cents" >= 0 and "sheet_plan_cells"."base_cents" >= 0 and "sheet_plan_cells"."remote_cents" >= 0),
	CONSTRAINT "sheet_plan_cells_kind_valid" CHECK ("sheet_plan_cells"."kind" in ('income', 'expense')),
	CONSTRAINT "sheet_plan_cells_state_valid" CHECK ("sheet_plan_cells"."state" in ('synced', 'pending', 'conflict')),
	CONSTRAINT "sheet_plan_cells_revision_valid" CHECK ("sheet_plan_cells"."revision" > 0),
	CONSTRAINT "sheet_plan_cells_labels_present" CHECK (length(trim("sheet_plan_cells"."key")) > 0 and length(trim("sheet_plan_cells"."label")) > 0 and length(trim("sheet_plan_cells"."category_id")) > 0),
	CONSTRAINT "sheet_plan_cells_target_valid" CHECK ("sheet_plan_cells"."cell" ~ '^[B-K]([2-9]|1[0-3])$' and substring("sheet_plan_cells"."cell" from 2) = (extract(month from "sheet_plan_cells"."month_start")::integer + 1)::text),
	CONSTRAINT "sheet_plan_cells_target_kind_valid" CHECK (("sheet_plan_cells"."kind" = 'income' and substring("sheet_plan_cells"."cell" from 1 for 1) in ('B', 'C')) or ("sheet_plan_cells"."kind" = 'expense' and substring("sheet_plan_cells"."cell" from 1 for 1) between 'D' and 'K'))
);
--> statement-breakpoint
CREATE TABLE "sheet_sources" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"spreadsheet_id" text NOT NULL,
	"year" integer NOT NULL,
	"sheet_id" integer NOT NULL,
	"tab_title" text NOT NULL,
	"label" text NOT NULL,
	"last_successful_sync_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"lease_version" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	CONSTRAINT "sheet_sources_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "sheet_sources_owner_year_unique" UNIQUE("owner_id","year"),
	CONSTRAINT "sheet_sources_owner_spreadsheet_unique" UNIQUE("owner_id","spreadsheet_id"),
	CONSTRAINT "sheet_sources_owner_id_year_unique" UNIQUE("owner_id","id","year"),
	CONSTRAINT "sheet_sources_year_valid" CHECK ("sheet_sources"."year" between 1 and 9999),
	CONSTRAINT "sheet_sources_sheet_id_valid" CHECK ("sheet_sources"."sheet_id" >= 0),
	CONSTRAINT "sheet_sources_lease_version_valid" CHECK ("sheet_sources"."lease_version" >= 0),
	CONSTRAINT "sheet_sources_labels_present" CHECK (length(trim("sheet_sources"."spreadsheet_id")) > 0 and length(trim("sheet_sources"."tab_title")) > 0 and length(trim("sheet_sources"."label")) > 0)
);
--> statement-breakpoint
ALTER TABLE "sheet_plan_cells" ADD CONSTRAINT "sheet_plan_cells_owner_source_year_fk" FOREIGN KEY ("owner_id","source_id","source_year") REFERENCES "sheet_sources"("owner_id","id","year") ON DELETE no action ON UPDATE no action;
