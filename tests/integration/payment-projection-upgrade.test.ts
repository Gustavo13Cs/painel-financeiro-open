import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { currentMigrationCount } from "../support/migration-count";

it("upgrade 0013→atual preserva todas as colunas das 34 tabelas e sequências, cria exceções vazias e reaplica estável", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required.");
  const schema = `projection_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const folder = await mkdtemp(join(tmpdir(), "painel-projection-upgrade-"));
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 13);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) await copyFile(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe(schema);
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: folder, migrationsSchema: schema });
    expect((await pool.query("SELECT count(*)::int AS n FROM __drizzle_migrations")).rows[0].n).toBe(14);

    const owner = "projection-upgrade-owner", other = "projection-upgrade-other";
    const source = randomUUID(), account = randomUUID(), transaction = randomUUID(), card = randomUUID();
    const invoice = randomUUID(), bill = randomUUID(), sheet = randomUUID(), plan = randomUUID();
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,'2026-12-07T11:00:00Z',1,1)", [owner, source, randomUUID()]);
    await pool.query(`INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,expected_closing_date,observed_at,observed_version)
      VALUES($1,$2,$3,'Cartão fictício','2027-01',9007199254740993,'90071992547409.93',false,$4,0,'2026-12-31','2026-12-07T11:00:00Z',1)`, [owner, source, account, JSON.stringify([transaction])]);
    await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version)
      VALUES($1,$2,$3,$4,'Compra fictícia',9007199254740993,'90071992547409.93','BRL','PENDING','purchase','2026-12-02','2027-01',6,12,'2026-12-07T11:00:00Z',1)`, [owner, source, account, transaction]);
    await pool.query("INSERT INTO bank_preview_checks(owner_id,source_id,account_id,period_key,total_cents,basis_fingerprint,checked_on,revision) VALUES($1,$2,$3,'2027-01',9007199254740993,$4,'2026-12-07',4)", [owner, source, account, "a".repeat(64)]);
    await pool.query("INSERT INTO purchase_responsibilities(owner_id,source_id,account_id,transaction_id,decision,label,amount_cents,basis,revision) VALUES($1,$2,$3,$4,'third-party','Pessoa fictícia',45000,$5,3)", [owner, source, account, transaction, JSON.stringify({ amountCents: "9007199254740993", month: "2027-01", billId: null, currency: "BRL", kind: "purchase", cardId: card, installmentNumber: 6, totalInstallments: 12 })]);
    await pool.query("INSERT INTO payment_cards(owner_id,id,name,source_id,account_id) VALUES($1,$2,'Cartão fictício',$3,$4)", [owner, card, source, account]);
    await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2027-01-01','2027-01-10',9007199254740993)", [owner, invoice, card]);
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,1500,'2027-01-07')", [owner, randomUUID(), invoice]);
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner]);
    await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date,idempotency_key) VALUES($1,$2,'Conta fictícia','outros',9007199254740993,'2027-01-10',$3)", [owner, bill, randomUUID()]);
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,$2,$3,2300,'2027-01-08')", [owner, randomUUID(), bill]);
    await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,$2,'projection-upgrade-fictional',2027,10,'Gastos Mensais','Planejamento fictício')", [owner, sheet]);
    await pool.query(`INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state,projection_baseline_cents,projection_written_cents)
      VALUES($1,$2,2027,'2027-01-01','cartao','Cartão','expense','cartao','D2',51000,45000,51000,true,'synced',45000,51000)`, [owner, sheet]);
    await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,description,revision) VALUES($1,'2027-01-01','outros',98765,'Nota fictícia preservada',5)", [owner]);
    await pool.query(`INSERT INTO installment_plans(owner_id,id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,third_party_label,third_party_cents,revision)
      VALUES($1,$2,$3,$4,'{"original":"preserved"}','Parcelamento fictício','outros','2027-01-01',6,12,9007199254740993,$5,$6,$7,'Pessoa fictícia',45000,4)`, [owner, plan, card, randomUUID(), source, account, transaction]);
    await pool.query("CREATE SEQUENCE upgrade_projection_fixture_seq START WITH 9007199254740993 INCREMENT BY 7");
    await pool.query("SELECT nextval('upgrade_projection_fixture_seq')");

    const tableNames = async () => (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename", [schema])).rows.map(row => String(row.tablename));
    const sequenceState = async () => (await pool.query("SELECT sequencename,last_value::text,start_value::text,increment_by::text,min_value::text,max_value::text,cache_size::text,cycle FROM pg_sequences WHERE schemaname=$1 AND sequencename<>'__drizzle_migrations_id_seq' ORDER BY sequencename", [schema])).rows;
    const beforeTables = await tableNames(); expect(beforeTables).toHaveLength(34);
    const captureBefore = await upgradeSnapshot(pool, beforeTables), before = await captureBefore(), sequences = await sequenceState();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await captureBefore()).toEqual(before);
    expect(await sequenceState()).toEqual(sequences);
    const afterTables = await tableNames(); expect(afterTables).toHaveLength(39);
    expect(afterTables.filter(table => !beforeTables.includes(table))).toEqual(["card_payment_signals", "card_subscription_terms", "card_subscriptions", "payment_projection_settlements", "quick_payments"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM payment_projection_settlements")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::text AS n FROM __drizzle_migrations")).rows[0].n).toBe(currentMigrationCount);

    const captureAfter = await upgradeSnapshot(pool, afterTables), after = await captureAfter();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await captureAfter()).toEqual(after); expect(await sequenceState()).toEqual(sequences);
    const insert = "INSERT INTO payment_projection_settlements(owner_id,key,kind,bill_id,origin_month,scheduled_month) VALUES($1,$2,'bill',$3,'2027-01-01','2027-02-01')";
    await expect(pool.query(insert, [other, `bill:${bill}`, bill])).rejects.toMatchObject({ code: "23503" });
    await pool.query(insert, [owner, `bill:${bill}`, bill]);
    expect((await pool.query("SELECT revision FROM payment_projection_settlements")).rows).toEqual([{ revision: 1 }]);
    expect(await captureBefore()).toEqual(before); expect(await sequenceState()).toEqual(sequences);
    const populated = await captureAfter();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await captureAfter()).toEqual(populated); expect(await sequenceState()).toEqual(sequences);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const target = resolve(folder), prefix = resolve(tmpdir()) + sep;
    if (!target.startsWith(prefix) || !target.slice(prefix.length).startsWith("painel-projection-upgrade-")) throw new Error("Unsafe cleanup path.");
    await rm(target, { recursive: true, force: true });
  }
});
