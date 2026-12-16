import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { expect, it } from "vitest";

const previousTables = [
  "bill_categories", "bills", "bill_payments", "budget_incomes",
  "sheet_sources", "sheet_plan_cells", "google_sheet_grants", "google_sheet_oauth_intents",
  "bank_sources", "bank_statement_observations", "bank_open_previews",
  "finance_month_settings", "finance_sheet_extras", "payment_cards", "card_invoices",
  "card_invoice_payments", "card_invoice_bill_links", "card_month_coverage",
] as const;
const newTables = [
  "bank_purchase_observations", "purchase_adjustments", "manual_purchases",
  "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
] as const;

it("atualiza 0007 para 0008 preservando as 18 tabelas anteriores e reaplica sem criar gastos", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para PostgreSQL dedicado com dados fictícios.");
  const schema = "purchases_upgrade_" + randomUUID().replaceAll("-", "");
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: "-c search_path=" + schema });
  const temporaryRoot = await mkdtemp(join(tmpdir(), "painel-purchases-upgrade-"));
  const owner = "purchases-upgrade-proprietario-ficticio";
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8")) as {
      entries: { tag: string; idx: number }[];
    };
    expect(journal.entries.length).toBeGreaterThanOrEqual(9);
    expect(journal.entries[7]?.tag).toBe("0007_individual_cards_payments");
    expect(journal.entries[8]?.tag).toBe("0008_purchases_and_spending_report");
    const beforeEntries = journal.entries.slice(0, 8);
    await mkdir(join(temporaryRoot, "meta"));
    await writeFile(join(temporaryRoot, "meta/_journal.json"), JSON.stringify({ ...journal, entries: beforeEntries }));
    for (const entry of beforeEntries) await copyFile("drizzle/" + entry.tag + ".sql", join(temporaryRoot, entry.tag + ".sql"));
    await control.query('CREATE SCHEMA "' + schema + '"');
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: temporaryRoot, migrationsSchema: schema });

    const historicalBill = randomUUID(), linkedBill = randomUUID(), sheetId = randomUUID();
    const bankId = randomUUID(), accountId = randomUUID(), officialBill = randomUUID();
    const cardId = randomUUID(), invoiceId = randomUUID();
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner]);
    await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Conta histórica fictícia','outros',12345,'2026-12-10'),($1,$3,'Fatura vinculada fictícia','outros',50000,'2027-01-10')", [owner, historicalBill, linkedBill]);
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,'historical-payment-fixture',$2,1234,'2026-12-01'),($1,'linked-payment-fixture',$3,1000,'2026-12-02')", [owner, historicalBill, linkedBill]);
    await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES($1,'Receita fictícia exata',9007199254740993,'2026-12-01')", [owner]);
    await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,$2,'fictitious-upgrade-sheet',2027,7,'Planejamento fictício','Plano de teste')", [owner, sheetId]);
    await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state,revision) VALUES($1,$2,2027,'2027-01-01','ganhos-extras','Ganhos Extras','income','ganhos-extras','C2',12345,10000,11000,true,'conflict',3)", [owner, sheetId]);
    await pool.query("INSERT INTO google_sheet_grants(owner_id,refresh_token_cipher,scope) VALUES($1,'fictitious-cipher-not-a-real-token','fictitious-scope')", [owner]);
    await pool.query("INSERT INTO google_sheet_oauth_intents(owner_id,token_hash,expires_at) VALUES($1,$2,clock_timestamp()+interval '5 minutes')", [owner, "a".repeat(64)]);
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,'2026-12-02T12:00:00Z','2026-12-02T12:00:00Z',1,1)", [owner, bankId, randomUUID()]);
    await pool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version) VALUES($1,$2,$3,$4,'Cartão fictício',50000,'500.0000001',true,'BRL','2027-01-10','2026-12-28','2026-12-02T12:00:00Z',1)", [owner, bankId, accountId, officialBill]);
    await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,expected_closing_date,observed_at,observed_version) VALUES($1,$2,$3,'Cartão fictício','2027-02',4500,'45.0001',true,$4::jsonb,1,'2027-01-28','2026-12-02T12:00:00Z',1)", [owner, bankId, accountId, JSON.stringify([randomUUID()])]);
    await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,active,revision) VALUES($1,'2027-01-01','cartao',50000,true,2)", [owner]);
    await pool.query("INSERT INTO finance_sheet_extras(owner_id,source_id,month_start,operation_key,description,amount_cents,target_cents) VALUES($1,$2,'2027-01-01',$3,'Entrada extra fictícia',2345,12345)", [owner, sheetId, randomUUID()]);
    await pool.query("INSERT INTO payment_cards(owner_id,id,name,source_id,account_id,closing_day,due_day) VALUES($1,$2,'Cartão fictício de migração',$3,$4,28,10)", [owner, cardId, bankId, accountId]);
    await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,closing_date,api_bill_id,api_total_cents,api_observed_version,manual_total_cents,revision) VALUES($1,$2,$3,'2027-01-01','2027-01-10','2026-12-28',$4,50000,1,51000,2)", [owner, invoiceId, cardId, officialBill]);
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,1234,'2026-12-02')", [owner, randomUUID(), invoiceId]);
    await pool.query("INSERT INTO card_invoice_bill_links(owner_id,bill_id,invoice_id) VALUES($1,$2,$3)", [owner, linkedBill, invoiceId]);
    await pool.query("INSERT INTO card_month_coverage(owner_id,month_start,card_ids,confirmed,revision) VALUES($1,'2027-01-01',$2::jsonb,true,2)", [owner, JSON.stringify([cardId])]);

    // PostgreSQL serializes to text so integers above 2^53 never pass through JSON.parse/Number.
    const snapshot = await upgradeSnapshot(pool, previousTables);
    const before = await snapshot();
    expect(before.every(records => records.length > 0)).toBe(true);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: "8" }]);
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
    for (const table of newTables) expect((await pool.query("SELECT count(*) AS total FROM " + table)).rows).toEqual([{ total: "0" }]);
    expect((await pool.query("SELECT amount_cents::text FROM budget_incomes WHERE owner_id=$1", [owner])).rows)
      .toEqual([{ amount_cents: "9007199254740993" }]);
    expect((await pool.query("SELECT amount_cents::text FROM card_invoice_payments WHERE owner_id=$1", [owner])).rows)
      .toEqual([{ amount_cents: "1234" }]);
  } finally {
    await pool.end();
    try { await control.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); }
    finally { await control.end(); }
    const absolute = resolve(temporaryRoot);
    const safeRoot = resolve(tmpdir()) + sep;
    if (!absolute.startsWith(safeRoot) || !absolute.slice(safeRoot.length).startsWith("painel-purchases-upgrade-")) {
      throw new Error("Destino temporário de migração inválido.");
    }
    await rm(absolute, { recursive: true, force: true });
  }
}, 45_000);
