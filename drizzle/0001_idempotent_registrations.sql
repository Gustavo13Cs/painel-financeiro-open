ALTER TABLE "bills" ADD COLUMN "idempotency_key" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "budget_incomes" ADD COLUMN "idempotency_key" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "bills" ADD CONSTRAINT "bills_owner_idempotency_key_unique" UNIQUE("owner_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "budget_incomes" ADD CONSTRAINT "budget_incomes_owner_idempotency_key_unique" UNIQUE("owner_id","idempotency_key");