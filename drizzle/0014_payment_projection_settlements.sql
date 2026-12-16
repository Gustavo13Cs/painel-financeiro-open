CREATE TABLE "payment_projection_settlements" (
	"owner_id" text NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"bill_id" uuid,
	"origin_month" date NOT NULL,
	"scheduled_month" date NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_projection_settlements_owner_id_key_pk" PRIMARY KEY("owner_id","key"),
	CONSTRAINT "payment_projection_key_valid" CHECK (("payment_projection_settlements"."kind" = 'bill' and "payment_projection_settlements"."bill_id" is not null and "payment_projection_settlements"."key" = 'bill:' || "payment_projection_settlements"."bill_id"::text) or ("payment_projection_settlements"."kind" = 'cards' and "payment_projection_settlements"."bill_id" is null and "payment_projection_settlements"."key" = 'cards:' || to_char("payment_projection_settlements"."origin_month", 'YYYY-MM'))),
	CONSTRAINT "payment_projection_month_valid" CHECK (extract(day from "payment_projection_settlements"."origin_month") = 1 and extract(day from "payment_projection_settlements"."scheduled_month") = 1 and "payment_projection_settlements"."origin_month" >= date '2027-01-01' and "payment_projection_settlements"."scheduled_month" >= "payment_projection_settlements"."origin_month" and "payment_projection_settlements"."scheduled_month" < date '2100-01-01'),
	CONSTRAINT "payment_projection_revision_valid" CHECK ("payment_projection_settlements"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "payment_projection_settlements" ADD CONSTRAINT "payment_projection_owner_bill_fk" FOREIGN KEY ("owner_id","bill_id") REFERENCES "bills"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_projection_owner_month_idx" ON "payment_projection_settlements" USING btree ("owner_id","origin_month","scheduled_month");
