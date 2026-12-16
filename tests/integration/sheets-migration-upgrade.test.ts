import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

it("atualiza a base anterior com dados fictícios e reaplica Sheets sem alterar contas, receitas ou pagamentos", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para PostgreSQL dedicado.");
  const schema = `sheets_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const temporaryRoot = await mkdtemp(join(tmpdir(), "painel-sheets-migration-"));
  try {
    await mkdir(join(temporaryRoot, "meta"));
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const previousEntries = journal.entries.slice(0, 2) as { tag: string }[];
    await writeFile(join(temporaryRoot, "meta/_journal.json"), JSON.stringify({ ...journal, entries: previousEntries }));
    for (const entry of previousEntries) await copyFile(`drizzle/${entry.tag}.sql`, join(temporaryRoot, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: temporaryRoot, migrationsSchema: schema });
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES('fictitious-upgrade-owner','outros')");
    const inserted = await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES('fictitious-upgrade-owner','Conta fictícia','outros',12345,'2027-01-10') RETURNING id");
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES('fictitious-upgrade-owner','payment-fixture',$1,1234,'2027-01-09')", [inserted.rows[0].id]);
    await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES('fictitious-upgrade-owner','Receita fictícia',9007199254740993,'2027-01-01')");
    const snapshot = await upgradeSnapshot(pool, ["bills", "bill_payments", "budget_incomes"]);
    const before = await snapshot();
    await migrate(db, { migrationsFolder: "drizzle", migrationsSchema: schema });
    await migrate(db, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT count(*) AS count FROM __drizzle_migrations")).rows).toEqual([{ count: currentMigrationCount }]);
    expect((await pool.query("SELECT count(*) AS count FROM sheet_plan_cells")).rows).toEqual([{ count: "0" }]);
    expect((await pool.query("SELECT count(*) AS count FROM google_sheet_oauth_intents")).rows).toEqual([{ count: "0" }]);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const safeRoot = resolve(tmpdir()) + sep;
    const absolute = resolve(temporaryRoot);
    if (!absolute.startsWith(safeRoot) || !absolute.slice(safeRoot.length).startsWith("painel-sheets-migration-")) throw new Error("Destino temporário inválido.");
    await rm(absolute, { recursive: true, force: true });
  }
});
