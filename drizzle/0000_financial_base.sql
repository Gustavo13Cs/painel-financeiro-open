CREATE TABLE "bill_categories" (
	"owner_id" text NOT NULL,
	"code" text NOT NULL,
	CONSTRAINT "bill_categories_owner_id_code_pk" PRIMARY KEY("owner_id","code")
);
--> statement-breakpoint
CREATE TABLE "bill_payments" (
	"owner_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"paid_on" date NOT NULL,
	CONSTRAINT "bill_payments_owner_id_idempotency_key_pk" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "bill_payments_amount_positive" CHECK ("bill_payments"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "bills" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"description" text NOT NULL,
	"category_id" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"due_date" date NOT NULL,
	CONSTRAINT "bills_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "bills_amount_positive" CHECK ("bills"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "budget_incomes" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"description" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"month_start" date NOT NULL,
	CONSTRAINT "budget_incomes_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "budget_incomes_amount_positive" CHECK ("budget_incomes"."amount_cents" > 0),
	CONSTRAINT "budget_incomes_month_start" CHECK (extract(day from "budget_incomes"."month_start") = 1)
);
--> statement-breakpoint
ALTER TABLE "bill_payments" ADD CONSTRAINT "bill_payments_owner_bill_fk" FOREIGN KEY ("owner_id","bill_id") REFERENCES "bills"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bills" ADD CONSTRAINT "bills_owner_category_fk" FOREIGN KEY ("owner_id","category_id") REFERENCES "bill_categories"("owner_id","code") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "bill_payments_owner_bill_idx" ON "bill_payments" USING btree ("owner_id","bill_id");
--> statement-breakpoint
CREATE INDEX "bills_owner_due_date_idx" ON "bills" USING btree ("owner_id","due_date");
--> statement-breakpoint
CREATE INDEX "budget_incomes_owner_month_idx" ON "budget_incomes" USING btree ("owner_id","month_start");
