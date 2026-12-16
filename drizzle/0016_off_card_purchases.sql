ALTER TABLE "bills" ADD COLUMN "purchase_date" date;--> statement-breakpoint
ALTER TABLE "bills" ADD COLUMN "payee" text;--> statement-breakpoint
ALTER TABLE "bills" ADD CONSTRAINT "bills_purchase_date_valid" CHECK ("bills"."purchase_date" is null or "bills"."purchase_date" <= "bills"."due_date");--> statement-breakpoint
ALTER TABLE "bills" ADD CONSTRAINT "bills_payee_valid" CHECK ("bills"."payee" is null or (
    "bills"."purchase_date" is not null and length("bills"."payee") between 1 and 100
    and trim("bills"."payee") <> '' and "bills"."payee" !~ '[[:cntrl:]]'
  ));