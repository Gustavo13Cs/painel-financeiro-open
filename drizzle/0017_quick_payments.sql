CREATE TABLE "quick_payments" (
	"owner_id" text NOT NULL,
	"operation_key" uuid NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"linked_bill_id" uuid,
	"amount_cents" bigint NOT NULL,
	"total_cents" bigint NOT NULL,
	"paid_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	CONSTRAINT "quick_payments_owner_id_operation_key_pk" PRIMARY KEY("owner_id","operation_key"),
	CONSTRAINT "quick_payments_kind_valid" CHECK ("quick_payments"."kind" = 'invoice' or ("quick_payments"."kind" = 'bill' and "quick_payments"."linked_bill_id" is null)),
	CONSTRAINT "quick_payments_amount_valid" CHECK ("quick_payments"."amount_cents" > 0 and "quick_payments"."amount_cents" <= "quick_payments"."total_cents")
);
--> statement-breakpoint
CREATE INDEX "quick_payments_active_idx" ON "quick_payments" USING btree ("owner_id","target_id","kind") WHERE "quick_payments"."undone_at" is null;