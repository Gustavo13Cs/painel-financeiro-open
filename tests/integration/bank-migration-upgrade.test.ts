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

it("atualiza 0004 para 0005 e reaplica sem alterar faturas, Sheets ou lançamentos manuais", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para PostgreSQL dedicado com dados fictícios.");
  const schema = `bank_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const temporaryRoot = await mkdtemp(join(tmpdir(), "painel-banks-upgrade-"));
  try {
    await mkdir(join(temporaryRoot, "meta"));
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const previousEntries = journal.entries.slice(0, 5) as { tag: string }[];
    await writeFile(join(temporaryRoot, "meta/_journal.json"), JSON.stringify({ ...journal, entries: previousEntries }));
    for (const entry of previousEntries) await copyFile(`drizzle/${entry.tag}.sql`, join(temporaryRoot, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: temporaryRoot, migrationsSchema: schema });
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES('bank-upgrade-fixture','outros')");
    const bill = await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES('bank-upgrade-fixture','Conta fictícia','outros',12345,'2027-01-10') RETURNING id");
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES('bank-upgrade-fixture','payment-fixture',$1,1234,'2027-01-09')", [bill.rows[0].id]);
    await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES('bank-upgrade-fixture','Receita fictícia',9007199254740993,'2027-01-01')");
    const sheet = await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES('bank-upgrade-fixture','sheet-upgrade-fixture',2027,0,'Gastos Mensais','Plano fictício') RETURNING id");
    await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES('bank-upgrade-fixture',$1,2027,'2027-01-01','field_D','Campo fictício','expense','outros','D2',9007199254740993,9007199254740993,9007199254740993,true,'synced')", [sheet.rows[0].id]);
    await pool.query("INSERT INTO google_sheet_grants(owner_id,refresh_token_cipher,scope) VALUES('bank-upgrade-fixture','cipher-ficticio','scope-ficticio')");
    const source = await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version) VALUES('bank-upgrade-fixture','nubank',$1,'2026-12-02T12:00:00Z','2026-12-02T12:00:00Z',1,1) RETURNING id", [randomUUID()]);
    await pool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version) VALUES('bank-upgrade-fixture',$1,$2,$3,'Cartão fictício',9007199254740993,'90071992547409.9301',true,'BRL','2027-01-10',null,'2026-12-02T12:00:00Z',1)", [source.rows[0].id, randomUUID(), randomUUID()]);
    const tables = ["bill_categories", "bills", "bill_payments", "budget_incomes", "sheet_sources", "sheet_plan_cells", "google_sheet_grants", "bank_sources", "bank_statement_observations"];
    const snapshot = await upgradeSnapshot(pool, tables);
    const before = await snapshot();
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: "5" }]);
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT count(*) AS total FROM bank_open_previews")).rows).toEqual([{ total: "0" }]);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const safeRoot = resolve(tmpdir()) + sep;
    const absolute = resolve(temporaryRoot);
    if (!absolute.startsWith(safeRoot) || !absolute.slice(safeRoot.length).startsWith("painel-banks-upgrade-")) throw new Error("Destino temporário inválido.");
    await rm(absolute, { recursive: true, force: true });
  }
});
