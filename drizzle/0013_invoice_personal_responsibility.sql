CREATE TABLE "bank_preview_checks" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"period_key" text NOT NULL,
	"total_cents" bigint NOT NULL,
	"basis_fingerprint" text NOT NULL,
	"checked_on" date NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_preview_checks_owner_id_source_id_account_id_period_key_pk" PRIMARY KEY("owner_id","source_id","account_id","period_key"),
	CONSTRAINT "bank_preview_checks_period_valid" CHECK ("bank_preview_checks"."period_key" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left("bank_preview_checks"."period_key",4)<>'0000'),
	CONSTRAINT "bank_preview_checks_amount_valid" CHECK ("bank_preview_checks"."total_cents" >= 0),
	CONSTRAINT "bank_preview_checks_fingerprint_valid" CHECK ("bank_preview_checks"."basis_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "bank_preview_checks_revision_valid" CHECK ("bank_preview_checks"."revision">0)
);
--> statement-breakpoint
CREATE TABLE "purchase_responsibilities" (
	"owner_id" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"label" text,
	"amount_cents" bigint DEFAULT 0 NOT NULL,
	"basis" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_responsibilities_owner_id_source_id_account_id_transaction_id_pk" PRIMARY KEY("owner_id","source_id","account_id","transaction_id"),
	CONSTRAINT "purchase_responsibilities_decision_valid" CHECK ("purchase_responsibilities"."decision" in ('own','third-party','inherit')),
	CONSTRAINT "purchase_responsibilities_value_valid" CHECK (("purchase_responsibilities"."decision" = 'third-party' and "purchase_responsibilities"."amount_cents" > 0 and "purchase_responsibilities"."label" is not null and length(trim("purchase_responsibilities"."label")) between 1 and 100 and "purchase_responsibilities"."label" !~ '[[:cntrl:]]') or ("purchase_responsibilities"."decision" in ('own','inherit') and "purchase_responsibilities"."amount_cents" = 0 and "purchase_responsibilities"."label" is null)),
	CONSTRAINT "purchase_responsibilities_basis_valid" CHECK (jsonb_typeof("purchase_responsibilities"."basis") = 'object'),
	CONSTRAINT "purchase_responsibilities_revision_valid" CHECK ("purchase_responsibilities"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "sheet_plan_cells" ADD COLUMN "projection_baseline_cents" bigint;--> statement-breakpoint
ALTER TABLE "sheet_plan_cells" ADD COLUMN "projection_written_cents" bigint;--> statement-breakpoint
ALTER TABLE "bank_preview_checks" ADD CONSTRAINT "bank_preview_checks_owner_preview_fk" FOREIGN KEY ("owner_id","source_id","account_id","period_key") REFERENCES "bank_open_previews"("owner_id","source_id","account_id","period_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_responsibilities" ADD CONSTRAINT "purchase_responsibilities_owner_observation_fk" FOREIGN KEY ("owner_id","source_id","account_id","transaction_id") REFERENCES "bank_purchase_observations"("owner_id","source_id","account_id","transaction_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_plan_cells" ADD CONSTRAINT "sheet_plan_cells_projection_valid" CHECK (("sheet_plan_cells"."projection_baseline_cents" is null and "sheet_plan_cells"."projection_written_cents" is null) or ("sheet_plan_cells"."key" = 'cartao' and "sheet_plan_cells"."projection_baseline_cents" is not null and "sheet_plan_cells"."projection_written_cents" is not null and "sheet_plan_cells"."projection_baseline_cents" >= 0 and "sheet_plan_cells"."projection_written_cents" >= 0));