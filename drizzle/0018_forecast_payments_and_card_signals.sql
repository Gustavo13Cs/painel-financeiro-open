CREATE TABLE "card_payment_signals" (
	"owner_id" text NOT NULL,
	"card_id" uuid NOT NULL,
	"month_start" date NOT NULL,
	"marked_on" date NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_payment_signals_owner_id_card_id_month_start_pk" PRIMARY KEY("owner_id","card_id","month_start"),
	CONSTRAINT "card_payment_signals_month_valid" CHECK (extract(day from "card_payment_signals"."month_start") = 1)
);
--> statement-breakpoint
ALTER TABLE "quick_payments" ADD COLUMN "created_bill" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "card_payment_signals" ADD CONSTRAINT "card_payment_signals_owner_card_fk" FOREIGN KEY ("owner_id","card_id") REFERENCES "payment_cards"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_payment_signals_owner_month_idx" ON "card_payment_signals" USING btree ("owner_id","month_start");--> statement-breakpoint
ALTER TABLE "quick_payments" ADD CONSTRAINT "quick_payments_created_bill_valid" CHECK (not "quick_payments"."created_bill" or "quick_payments"."kind" = 'bill');