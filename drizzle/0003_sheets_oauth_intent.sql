CREATE TABLE "google_sheet_oauth_intents" (
	"owner_id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "google_sheet_oauth_intents_hash_valid" CHECK ("google_sheet_oauth_intents"."token_hash" ~ '^[a-f0-9]{64}$')
);
