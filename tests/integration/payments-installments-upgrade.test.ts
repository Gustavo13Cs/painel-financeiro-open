import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

it("upgrades 0009 with exact old values intact, creates empty ledgers and reapplies without duplication", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("Dedicated test database required");
  const schema = `payments_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const folder = await mkdtemp(join(tmpdir(), "painel-payments-upgrade-"));
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 9);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) await copyFile(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: folder, migrationsSchema: schema });
    const owner = "fictitious-payments-upgrade-owner", bill = randomUUID(), card = randomUUID(), invoice = randomUUID();
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia')", [owner]);
    await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Conta fictícia','moradia',9007199254740993,'2027-01-10')", [owner, bill]);
    await pool.query("INSERT INTO payment_cards(owner_id,id,name) VALUES($1,$2,'Cartão fictício')", [owner, card]);
    await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2027-01-01','2027-01-09',10000)", [owner, invoice, card]);
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,1500,'2027-01-05')", [owner, randomUUID(), invoice]);
    await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents) VALUES($1,'2027-01-01','agua',4321)", [owner]);
    const tables = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename", [schema])).rows.map(row => String(row.tablename));
    expect(tables).toHaveLength(29);
    const columns = new Map<string, string[]>();
    for (const table of tables) {
      const names = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position", [schema, table])).rows.map(row => String(row.column_name));
      if (![table, ...names].every(name => /^[a-z_]+$/u.test(name))) throw new Error("Unexpected identifier");
      columns.set(table, names);
    }
    const snapshot = () => Promise.all(tables.map(async table => (await pool.query(`SELECT row_to_json(t)::text AS data FROM (SELECT ${columns.get(table)!.join(",")} FROM ${table}) t ORDER BY 1`)).rows));
    const before = await snapshot();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT count(*)::int AS n FROM __drizzle_migrations")).rows[0].n).toBe(journal.entries.length);
    for (const table of ["card_bank_payments", "installment_plans", "installment_observation_links"]) expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    expect((await pool.query("SELECT description,updated_at IS NOT NULL AS dated FROM finance_month_settings")).rows).toEqual([{ description: null, dated: true }]);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const target = resolve(folder), prefix = resolve(tmpdir()) + sep;
    if (!target.startsWith(prefix) || !target.slice(prefix.length).startsWith("painel-payments-upgrade-")) throw new Error("Unsafe cleanup path");
    await rm(target, { recursive: true, force: true });
  }
});
