import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { upgradeSnapshot } from "../support/upgrade-snapshot";

it("upgrade 0011 preserva todas as colunas antigas, defaults sem atribuição e reaplicação estável", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required");
  const schema = `responsibility_upgrade_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const folder = await mkdtemp(join(tmpdir(), "painel-responsibility-upgrade-"));
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 11);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) await copyFile(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    await control.query(`CREATE SCHEMA "${schema}"`);
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: folder, migrationsSchema: schema });
    const owner = "responsibility-upgrade-owner", card = randomUUID(), plan = randomUUID(), operation = randomUUID();
    await pool.query("insert into payment_cards(owner_id,id,name) values($1,$2,'Cartão fictício')", [owner, card]);
    await pool.query("insert into installment_plans(owner_id,id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents) values($1,$2,$3,$4,'{\"original\":\"kept\"}','Compra fictícia','outros','2027-01-01',6,12,9007199254740993)", [owner, plan, card, operation]);
    const tables = (await pool.query("select tablename from pg_tables where schemaname=$1 and tablename<>'__drizzle_migrations' order by tablename", [schema])).rows.map(row => String(row.tablename));
    expect(tables).toHaveLength(32);
    const capture = await upgradeSnapshot(pool, tables), before = await capture();
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await capture()).toEqual(before);
    expect((await pool.query("select third_party_label,third_party_cents::text from installment_plans")).rows).toEqual([{ third_party_label: null, third_party_cents: "0" }]);
    expect((await pool.query("select count(*)::int as n from __drizzle_migrations")).rows[0].n).toBe(journal.entries.length);
    await expect(pool.query("update installment_plans set third_party_cents=1")).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("update installment_plans set third_party_label='Pessoa',third_party_cents=9007199254740994")).rejects.toMatchObject({ code: "23514" });
    await pool.query("update installment_plans set third_party_label='Pessoa fictícia',third_party_cents=9007199254740993");
    expect((await pool.query("select third_party_cents::text from installment_plans")).rows[0].third_party_cents).toBe("9007199254740993");
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
    const target = resolve(folder), prefix = resolve(tmpdir()) + sep;
    if (!target.startsWith(prefix) || !target.slice(prefix.length).startsWith("painel-responsibility-upgrade-")) throw new Error("Unsafe cleanup path");
    await rm(target, { recursive: true, force: true });
  }
});
