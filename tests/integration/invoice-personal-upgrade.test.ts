import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { currentMigrationCount } from "../support/migration-count";

it("upgrade 0012→0013 preserva as 32 tabelas e sequências anteriores, cria vínculos por proprietário e reaplica sem mudanças", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required.");
  const schema = `invoice_personal_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const folder = await mkdtemp(join(tmpdir(), "painel-invoice-personal-upgrade-"));
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 12);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) await copyFile(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe(schema);
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: folder, migrationsSchema: schema });
    expect((await pool.query("SELECT count(*)::int AS n FROM __drizzle_migrations")).rows[0].n).toBe(13);

    const owner = "invoice-personal-upgrade-owner", otherOwner = "invoice-personal-upgrade-other-owner";
    const source = randomUUID(), account = randomUUID(), transaction = randomUUID(), card = randomUUID();
    const invoice = randomUUID(), bill = randomUUID(), official = randomUUID(), sheet = randomUUID();
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,'2026-12-07T11:00:00Z',1,1)", [owner, source, randomUUID()]);
    await pool.query(`INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,expected_closing_date,observed_at,observed_version)
      VALUES($1,$2,$3,'Cartão fictício','2027-01',9007199254740993,'90071992547409.93',false,$4,0,'2026-12-31','2026-12-07T11:00:00Z',1)`, [owner, source, account, JSON.stringify([transaction])]);
    await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,payments,observed_at,observed_version)
      VALUES($1,$2,$3,$4,'Fatura fictícia',9007199254740993,'90071992547409.93',false,'BRL','2026-12-10',$5,'2026-12-07T11:00:00Z',1)`,
    [owner, source, account, official, JSON.stringify([{ id: "payment-fictitious", amountCents: "9007199254740993", paidOn: "2026-12-07" }])]);
    await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version)
      VALUES($1,$2,$3,$4,'Compra fictícia',9007199254740993,'90071992547409.93','BRL','PENDING','purchase','2026-12-02','2027-01',6,12,'2026-12-07T11:00:00Z',1)`, [owner, source, account, transaction]);
    await pool.query("INSERT INTO payment_cards(owner_id,id,name,source_id,account_id) VALUES($1,$2,'Cartão fictício',$3,$4)", [owner, card, source, account]);
    await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2026-12-01','2026-12-10',9007199254740993)", [owner, invoice, card]);
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,9007199254740993,'2026-12-07')", [owner, randomUUID(), invoice]);
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner]);
    await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Conta fictícia','outros',9007199254740993,'2026-12-10')", [owner, bill]);
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,$2,$3,9007199254740993,'2026-12-07')", [owner, randomUUID(), bill]);
    await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,$2,'fictitious-upgrade-spreadsheet',2027,10,'Gastos Mensais','Planejamento fictício')", [owner, sheet]);
    await pool.query(`INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
      VALUES($1,$2,2027,'2027-01-01','cartao','Cartão','expense','cartao','D2',50000,45000,45000,true,'pending')`, [owner, sheet]);
    await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,description) VALUES($1,'2027-01-01','outros',98765,'Nota fictícia preservada')", [owner]);
    await pool.query(`INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,third_party_label,third_party_cents)
      VALUES($1,$2,$3,'{"original":"preserved"}','Parcelamento fictício','outros','2027-01-01',6,12,9007199254740993,$4,$5,$6,'Pessoa fictícia',45000)`, [owner, card, randomUUID(), source, account, transaction]);
    await pool.query("CREATE SEQUENCE upgrade_preserved_fixture_seq START WITH 9007199254740993 INCREMENT BY 7");
    await pool.query("SELECT nextval('upgrade_preserved_fixture_seq')");

    const tableNames = async () => (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename", [schema])).rows.map(row => String(row.tablename));
    const sequenceState = async () => (await pool.query("SELECT sequencename,last_value::text,start_value::text,increment_by::text,min_value::text,max_value::text,cache_size::text,cycle FROM pg_sequences WHERE schemaname=$1 AND sequencename<>'__drizzle_migrations_id_seq' ORDER BY sequencename", [schema])).rows;
    const tables = await tableNames(); expect(tables).toHaveLength(32);
    const capture = await upgradeSnapshot(pool, tables), before = await capture(), sequencesBefore = await sequenceState();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await capture()).toEqual(before);
    expect(await sequenceState()).toEqual(sequencesBefore);
    const afterTables = await tableNames(); expect(afterTables).toHaveLength(39);
    expect(afterTables).toEqual(expect.arrayContaining(["bank_preview_checks", "purchase_responsibilities"]));
    expect((await pool.query("SELECT projection_baseline_cents,projection_written_cents FROM sheet_plan_cells")).rows)
      .toEqual([{ projection_baseline_cents: null, projection_written_cents: null }]);
    expect((await pool.query("SELECT count(*)::text AS count FROM __drizzle_migrations")).rows[0].count).toBe(currentMigrationCount);
    for (const table of ["bank_preview_checks", "purchase_responsibilities"]) expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(0);
    const captureAfter = await upgradeSnapshot(pool, afterTables), after = await captureAfter();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await captureAfter()).toEqual(after);
    expect(await sequenceState()).toEqual(sequencesBefore);

    const checkSql = "INSERT INTO bank_preview_checks(owner_id,source_id,account_id,period_key,total_cents,basis_fingerprint,checked_on) VALUES($1,$2,$3,'2027-01',$4,$5,'2026-12-07')";
    const fingerprint = "a".repeat(64);
    await expect(pool.query(checkSql, [otherOwner, source, account, 10000, fingerprint])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query(checkSql, [owner, source, randomUUID(), 10000, fingerprint])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query(checkSql, [owner, source, account, -1, fingerprint])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query(checkSql, [owner, source, account, 10000, "invalid"])).rejects.toMatchObject({ code: "23514" });
    await pool.query(checkSql, [owner, source, account, "9007199254740993", fingerprint]);
    expect((await pool.query("SELECT active FROM bank_preview_checks")).rows).toEqual([{ active: true }]);
    await expect(pool.query("UPDATE sheet_plan_cells SET projection_baseline_cents=1")).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE sheet_plan_cells SET projection_baseline_cents=-1,projection_written_cents=50000")).rejects.toMatchObject({ code: "23514" });
    await pool.query("UPDATE sheet_plan_cells SET projection_baseline_cents=45000,projection_written_cents=50000");
    const responsibilitySql = "INSERT INTO purchase_responsibilities(owner_id,source_id,account_id,transaction_id,decision,label,amount_cents,basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8)";
    await expect(pool.query(responsibilitySql, [otherOwner, source, account, transaction, "third-party", "Pessoa fictícia", 10000, {}])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query(responsibilitySql, [owner, source, account, randomUUID(), "third-party", "Pessoa fictícia", 10000, {}])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query(responsibilitySql, [owner, source, account, transaction, "third-party", "Pessoa fictícia", 0, {}])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query(responsibilitySql, [owner, source, account, transaction, "own", "Pessoa fictícia", 10000, {}])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query(responsibilitySql, [owner, source, account, transaction, "third-party", "Pessoa fictícia", 10000, "[]"])).rejects.toMatchObject({ code: "23514" });
    await pool.query(responsibilitySql, [owner, source, account, transaction, "third-party", "Pessoa fictícia", 10000, {}]);
    expect((await pool.query("SELECT total_cents::text FROM bank_preview_checks")).rows[0].total_cents).toBe("9007199254740993");
    expect(await capture()).toEqual(before);
    expect(await sequenceState()).toEqual(sequencesBefore);
    const populated = await captureAfter();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await captureAfter()).toEqual(populated);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const target = resolve(folder), prefix = resolve(tmpdir()) + sep;
    if (!target.startsWith(prefix) || !target.slice(prefix.length).startsWith("painel-invoice-personal-upgrade-")) throw new Error("Unsafe cleanup path.");
    await rm(target, { recursive: true, force: true });
  }
});
