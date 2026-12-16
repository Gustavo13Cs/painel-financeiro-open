import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { currentMigrationCount } from "../support/migration-count";
import { upgradeSnapshot } from "../support/upgrade-snapshot";

async function installPreviousVersion(pool: Pool, schema: string, version: string) {
  const prefix = resolve(tmpdir(), "painel-off-card-upgrade-");
  const folder = await mkdtemp(prefix);
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
    const entries = journal.entries.slice(0, Number(version) + 1) as { tag: string }[];
    expect(entries.at(-1)?.tag).toBe(version === "0015" ? "0015_card_subscriptions" : "0016_off_card_purchases");
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) await copyFile(`drizzle/${tag}.sql`, join(folder, `${tag}.sql`));
    await migrate(drizzle(pool), { migrationsFolder: folder, migrationsSchema: schema });
  } finally {
    const target = resolve(folder);
    if (dirname(target) !== resolve(tmpdir()) || !target.startsWith(prefix)) throw new Error("Diretório temporário inválido.");
    await rm(target, { recursive: true, force: true });
  }
}

it.each(["vazio", "0015", "0016"])("compras sem cartão e marcações rápidas em esquema %s preservam contas, pagamentos e reaplicação", async initial => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Use o banco dedicado painel_test.");
  const schema = `off_card_${randomUUID().replaceAll("-", "")}`;
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const apply = () => migrate(drizzle(pool), { migrationsFolder: "drizzle", migrationsSchema: schema });
  const tables = async () => (await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename", [schema],
  )).rows.map(row => String(row.tablename));
  const sequences = async () => (await pool.query(
    `SELECT * FROM pg_sequences WHERE schemaname=$1 AND sequencename<>'__drizzle_migrations_id_seq' ORDER BY sequencename`, [schema],
  )).rows;
  const owner = "off-card-upgrade-fixture";
  try {
    await control.query(`CREATE SCHEMA "${schema}"`);
    expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe(schema);
    if (initial !== "vazio") {
      await installPreviousVersion(pool, schema, initial);
      const bill = randomUUID();
      await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner]);
      await pool.query(`INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date)
        VALUES($1,$2,'Conta fictícia','outros',9007199254740993,'2027-01-10')`, [owner, bill]);
      await pool.query(`INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on)
        VALUES($1,$2,'pagamento-ficticio',1234,'2027-02-01')`, [owner, bill]);
      if (initial === "0016") {
        await pool.query("UPDATE bills SET purchase_date='2026-12-15', payee='Pessoa fictícia'");
        const card = randomUUID(), invoice = randomUUID();
        await pool.query("INSERT INTO payment_cards(owner_id,id,name) VALUES($1,$2,'Cartão fictício')", [owner, card]);
        await pool.query(`INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents)
          VALUES($1,$2,$3,'2027-01-01','2027-01-10',5000)`, [owner, invoice, card]);
        await pool.query(`INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on)
          VALUES($1,$2,$3,1000,'2027-01-08')`, [owner, randomUUID(), invoice]);
      }
      await pool.query("CREATE SEQUENCE off_card_fixture_seq START WITH 9007199254740993 INCREMENT BY 7");
      await pool.query("SELECT nextval('off_card_fixture_seq')");
      const previousTables = await tables();
      expect(previousTables).toHaveLength(37);
      const capture = await upgradeSnapshot(pool, previousTables);
      const before = await capture(), sequenceState = await sequences();
      await apply();
      expect(await capture()).toEqual(before);
      expect(await sequences()).toEqual(sequenceState);
      if (initial === "0015") {
        expect((await pool.query("SELECT purchase_date, payee FROM bills")).rows).toEqual([{ purchase_date: null, payee: null }]);
      }
    } else {
      await apply();
      await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner]);
    }

    const insert = (purchaseDate: string | null, payee: string | null) => pool.query(
      `INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date,purchase_date,payee)
       VALUES($1,'Compra fictícia','outros',4567,'2027-01-10',$2,$3)`, [owner, purchaseDate, payee],
    );
    await insert("2027-01-10", null);
    await insert("2026-12-15", "A".repeat(100));
    await expect(insert("2027-01-11", null)).rejects.toMatchObject({ constraint: "bills_purchase_date_valid" });
    await expect(insert(null, "Pessoa fictícia")).rejects.toMatchObject({ constraint: "bills_payee_valid" });
    for (const invalid of ["", "   ", "A\nB", "A".repeat(101)]) {
      await expect(insert("2026-12-15", invalid)).rejects.toMatchObject({ constraint: "bills_payee_valid" });
    }

    const currentTables = await tables();
    expect(currentTables).toHaveLength(39);
    expect((await pool.query("SELECT * FROM quick_payments")).rows).toEqual([]);
    const record = (kind: string, cents: number) => pool.query(`INSERT INTO quick_payments
      (owner_id,operation_key,kind,target_id,amount_cents,total_cents,paid_on,undone_at)
      VALUES($1,$2,$3,$4,$5,1000,'2027-01-08',clock_timestamp())`, [owner, randomUUID(), kind, randomUUID(), cents]);
    await expect(record("unknown", 1)).rejects.toMatchObject({ constraint: "quick_payments_kind_valid" });
    await expect(record("bill", 0)).rejects.toMatchObject({ constraint: "quick_payments_amount_valid" });
    await expect(record("invoice", 1001)).rejects.toMatchObject({ constraint: "quick_payments_amount_valid" });
    await record("bill", 1000);
    expect((await pool.query("SELECT count(*) AS n FROM __drizzle_migrations")).rows[0].n).toBe(currentMigrationCount);
    const capture = await upgradeSnapshot(pool, [...currentTables, "__drizzle_migrations"]);
    const populated = await capture(), sequenceState = await sequences();
    await apply();
    expect(await capture()).toEqual(populated);
    expect(await sequences()).toEqual(sequenceState);
  } finally {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); }
  }
});
