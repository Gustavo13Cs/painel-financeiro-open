CREATE TABLE "card_subscription_terms" (
	"owner_id" text NOT NULL,
	"subscription_id" uuid NOT NULL,
	"from_month" date NOT NULL,
	"card_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"third_party_label" text,
	"third_party_cents" bigint DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "card_subscription_terms_owner_id_subscription_id_from_month_pk" PRIMARY KEY("owner_id","subscription_id","from_month"),
	CONSTRAINT "card_subscription_terms_month_valid" CHECK (extract(day from "card_subscription_terms"."from_month")=1),
	CONSTRAINT "card_subscription_terms_money_valid" CHECK ("card_subscription_terms"."amount_cents">0 and "card_subscription_terms"."third_party_cents">=0 and "card_subscription_terms"."third_party_cents"<="card_subscription_terms"."amount_cents"),
	CONSTRAINT "card_subscription_terms_share_valid" CHECK (("card_subscription_terms"."third_party_cents"=0 and "card_subscription_terms"."third_party_label" is null) or ("card_subscription_terms"."third_party_cents">0 and length(trim("card_subscription_terms"."third_party_label")) between 1 and 100 and "card_subscription_terms"."third_party_label" is not null and "card_subscription_terms"."third_party_label" !~ '[[:cntrl:]]'))
);
--> statement-breakpoint
CREATE TABLE "card_subscriptions" (
	"owner_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"operation_key" uuid NOT NULL,
	"name" text NOT NULL,
	"merchant_keys" jsonb NOT NULL,
	"creation_payload" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "card_subscriptions_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "card_subscriptions_operation_unique" UNIQUE("owner_id","operation_key"),
	CONSTRAINT "card_subscriptions_name_valid" CHECK (length(trim("card_subscriptions"."name")) between 1 and 120 and "card_subscriptions"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "card_subscriptions_keys_valid" CHECK (jsonb_typeof("card_subscriptions"."merchant_keys")='array' and jsonb_array_length("card_subscriptions"."merchant_keys") between 1 and 12),
	CONSTRAINT "card_subscriptions_revision_valid" CHECK ("card_subscriptions"."revision">0)
);
--> statement-breakpoint
ALTER TABLE "card_subscription_terms" ADD CONSTRAINT "card_subscription_terms_subscription_fk" FOREIGN KEY ("owner_id","subscription_id") REFERENCES "card_subscriptions"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_subscription_terms" ADD CONSTRAINT "card_subscription_terms_card_fk" FOREIGN KEY ("owner_id","card_id") REFERENCES "payment_cards"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_subscription_terms_month_idx" ON "card_subscription_terms" USING btree ("owner_id","from_month");