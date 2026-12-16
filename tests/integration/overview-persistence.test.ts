import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgMonthSettings } from "@/modules/overview/infrastructure/pg-month-settings";
import { MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";
import { createDatabase } from "@/server/db/client";

const ownerA = { ownerId: "overview-owner-fixture-a" };
const ownerB = { ownerId: "overview-owner-fixture-b" };
const month = "2027-01";
const schema = `overview_test_${randomUUID().replaceAll("-", "")}`;
const migrationOptions = { migrationsFolder: "drizzle", migrationsSchema: schema };
let control: Pool | undefined;
let pool: Pool;
let repository: PgMonthSettings;
let database: ReturnType<typeof createDatabase>;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para PostgreSQL dedicado com dados fictícios.");
  control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, migrationOptions);
  repository = new PgMonthSettings(database);
});
beforeEach(async () => { await pool.query("TRUNCATE card_bank_payments,installment_observation_links,installment_plans,planning_bill_origins,card_invoice_checks,finance_month_settings, finance_sheet_extras, sheet_plan_cells, sheet_sources"); });
afterAll(async () => {
  await pool?.end();
  if (control) {
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await control.end(); }
  }
});

const setting = (changes: Partial<Parameters<PgMonthSettings["save"]>[1]> = {}) => ({
  month, key: "cartao", amountCents: 100_000n, revision: 0, active: true, ...changes,
});

describe("persistência dos ajustes da projeção mensal", () => {
  it("migra banco vazio e reaplica sem perder valor zero ou revisão", async () => {
    await repository.save(ownerA, setting({ key: "other-cards", amountCents: 0n }));
    await migrate(database, migrationOptions);
    expect(await new PgMonthSettings(createDatabase(pool)).list(ownerA, month))
      .toEqual([{ key: "other-cards", amountCents: 0n, revision: 1, active: true, description: null }]);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
  });

  it("isola ajustes por proprietário, mês e chave sem reaproveitar revisão alheia", async () => {
    await repository.save(ownerA, setting());
    await repository.save(ownerB, setting({ amountCents: 20n }));
    await repository.save(ownerA, setting({ month: "2027-02", amountCents: 30n }));
    await repository.save(ownerA, setting({ key: "agua", amountCents: 40n }));
    expect(await repository.list(ownerB, month)).toEqual([{ key: "cartao", amountCents: 20n, revision: 1, active: true, description: null }]);
    expect(await repository.list(ownerA, "2027-02")).toEqual([{ key: "cartao", amountCents: 30n, revision: 1, active: true, description: null }]);
    expect(await repository.list(ownerA, "2026-12")).toEqual([]);
    await expect(repository.save({ ownerId: "overview-owner-fixture-c" }, setting({ revision: 1 })))
      .rejects.toMatchObject({ code: "stale_month_setting" });
    expect(await repository.list(ownerA, month)).toHaveLength(2);
  });

  it("criação concorrente confirma um único valor sem substituir o primeiro silenciosamente", async () => {
    const results = await Promise.allSettled([
      repository.save(ownerA, setting({ amountCents: 100n })), repository.save(ownerA, setting({ amountCents: 200n })),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "stale_month_setting" }) }));
    const rows = await repository.list(ownerA, month);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revision).toBe(1);
    expect([100n, 200n]).toContain(rows[0]?.amountCents);
  });

  it("edições concorrentes da mesma revisão não perdem a edição vencedora", async () => {
    await repository.save(ownerA, setting());
    const results = await Promise.allSettled([
      repository.save(ownerA, setting({ revision: 1, amountCents: 300n })),
      repository.save(ownerA, setting({ revision: 1, amountCents: 400n })),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "stale_month_setting" }) }));
    const [row] = await repository.list(ownerA, month);
    expect(row?.revision).toBe(2);
    expect([300n, 400n]).toContain(row?.amountCents);
    await expect(repository.save(ownerA, setting({ revision: 1 }))).rejects.toMatchObject({ code: "stale_month_setting" });
    expect((await repository.list(ownerA, month))[0]).toEqual(row);
  });

  it("remoção desativa sem apagar histórico de revisão e permite reativar zero explicitamente", async () => {
    await repository.save(ownerA, setting());
    await repository.save(ownerA, setting({ revision: 1, amountCents: 0n, active: false }));
    expect(await repository.list(ownerA, month)).toEqual([{ key: "cartao", amountCents: 0n, revision: 2, active: false, description: null }]);
    await expect(repository.save(ownerA, setting())).rejects.toMatchObject({ code: "stale_month_setting" });
    await repository.save(ownerA, setting({ revision: 2, amountCents: 0n }));
    expect(await repository.list(ownerA, month)).toEqual([{ key: "cartao", amountCents: 0n, revision: 3, active: true, description: null }]);
  });

  it("salva valor e nota na mesma revisão, persiste após reabrir e isola outros proprietários", async () => {
    await repository.save(ownerA, setting({ key: "outros", description: "Inclui manutenção\r\nDespesa extra" }));
    expect(await new PgMonthSettings(createDatabase(pool)).list(ownerA, month)).toEqual([
      { key: "outros", amountCents: 100_000n, revision: 1, active: true, description: "Inclui manutenção\nDespesa extra" },
    ]);
    expect(await repository.list(ownerB, month)).toEqual([]);
    await repository.save(ownerB, setting({ key: "outros", description: "Outra nota" }));
    await pool.query("UPDATE finance_month_settings SET updated_at='2026-01-01' WHERE owner_id=$1", [ownerA.ownerId]);
    await repository.save(ownerA, setting({ key: "outros", revision: 1, amountCents: 12345n, description: "Valor conferido" }));
    expect((await repository.list(ownerA, month))[0]).toMatchObject({ amountCents: 12345n, revision: 2, description: "Valor conferido" });
    expect((await repository.list(ownerB, month))[0]?.description).toBe("Outra nota");
    expect((await pool.query("SELECT updated_at > '2026-01-01' AS changed FROM finance_month_settings WHERE owner_id=$1", [ownerA.ownerId])).rows).toEqual([{ changed: true }]);
  });

  it("edição concorrente não mistura o valor vencedor com a nota de uma revisão rejeitada", async () => {
    await repository.save(ownerA, setting({ description: "Nota inicial" }));
    const outcomes = await Promise.allSettled([
      repository.save(ownerA, setting({ revision: 1, amountCents: 111n, description: "Nota A" })),
      repository.save(ownerA, setting({ revision: 1, amountCents: 222n, description: "Nota B" })),
    ]);
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "stale_month_setting" }) }));
    const [saved] = await repository.list(ownerA, month);
    expect(saved?.revision).toBe(2);
    expect(saved?.description).toBe(saved?.amountCents === 111n ? "Nota A" : "Nota B");
  });

  it("omissão e remoção preservam a nota; limpeza explícita remove somente o texto", async () => {
    await repository.save(ownerA, setting({ description: "Motivo preservado" }));
    await repository.save(ownerA, setting({ revision: 1, amountCents: 150n }));
    expect((await repository.list(ownerA, month))[0]?.description).toBe("Motivo preservado");
    await repository.save(ownerA, setting({ revision: 2, active: false, amountCents: 0n, description: "Não sobrescrever na remoção" }));
    expect((await repository.list(ownerA, month))[0]).toMatchObject({ active: false, description: "Motivo preservado" });
    await repository.save(ownerA, setting({ revision: 3, amountCents: 199n, description: "" }));
    expect((await repository.list(ownerA, month))[0]).toMatchObject({ active: true, amountCents: 199n, revision: 4, description: null });
  });

  it("valida 500 caracteres no repositório e no banco sem gravar o valor de uma nota inválida", async () => {
    for (const description of ["a".repeat(501), "motivo\u000bprivado", "motivo\u007fprivado"]) {
      await expect(repository.save(ownerA, setting({ description }))).rejects.toMatchObject({ code: "invalid_month_setting_description" });
      await expect(pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,description) VALUES($1,'2027-01-01','outros',100,$2)", [ownerA.ownerId, description]))
        .rejects.toMatchObject({ code: "23514" });
    }
    expect(await repository.list(ownerA, month)).toEqual([]);
    await repository.save(ownerA, setting({ description: "a".repeat(500) }));
    expect((await repository.list(ownerA, month))[0]?.description).toHaveLength(500);
  });

  it("lease Sheets ativa impede alterar o alvo manual e liberação permite salvar sem perder revisão", async () => {
    await repository.save(ownerA, setting());
    const before = await repository.list(ownerA, month);
    const source = await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_version,lease_until) VALUES($1,'settings-source-fixture',2027,0,'Gastos Mensais','Plano fictício',1,clock_timestamp()+interval '180 seconds') RETURNING id", [ownerA.ownerId]);
    for (const changes of [{ revision: 1, amountCents: 555n }, { revision: 1, active: false }, { key: "agua" }]) {
      await expect(repository.save(ownerA, setting(changes))).rejects.toMatchObject({ code: "sheet_sync_busy" });
    }
    expect(await repository.list(ownerA, month)).toEqual(before);
    await repository.save(ownerB, setting({ amountCents: 200n }));
    await repository.save(ownerA, setting({ month: "2028-01", amountCents: 300n }));
    expect((await repository.list(ownerB, month))[0]?.amountCents).toBe(200n);
    await pool.query("UPDATE sheet_sources SET lease_until=NULL WHERE id=$1", [source.rows[0].id]);
    await repository.save(ownerA, setting({ revision: 1, amountCents: 555n }));
    expect(await repository.list(ownerA, month)).toEqual([{ key: "cartao", amountCents: 555n, revision: 2, active: true, description: null }]);
  });

  it.each(["cartao", "other-cards", "agua"].flatMap(key => ["pending", "conflict"].map(state => ({ key, state }))))(
    "preserva ajuste $key enquanto a célula relacionada está $state", async ({ key, state }) => {
      await repository.save(ownerA, setting({ key }));
      const before = await repository.list(ownerA, month);
      const source = await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,'pending-settings-fixture',2027,0,'Gastos Mensais','Plano fictício') RETURNING id", [ownerA.ownerId]);
      const targetKey = key === "other-cards" ? "cartao" : key;
      await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01',$3,'Campo fictício','expense',$3,$4,12000,10000,11000,true,$5)",
        [ownerA.ownerId, source.rows[0].id, targetKey, targetKey === "agua" ? "E2" : "D2", state]);
      for (const changes of [{ amountCents: 555n }, { amountCents: 0n, active: false }]) {
        await expect(repository.save(ownerA, setting({ key, revision: 1, ...changes })))
          .rejects.toMatchObject({ code: "sheet_adjustment_pending" });
      }
      expect(await repository.list(ownerA, month)).toEqual(before);
      expect((await pool.query("SELECT amount_cents::text AS amount,state,revision FROM sheet_plan_cells WHERE owner_id=$1", [ownerA.ownerId])).rows)
        .toEqual([{ amount: "12000", state, revision: 1 }]);
      await repository.save(ownerB, setting({ key, amountCents: 200n }));
      await repository.save(ownerA, setting({ key, month: "2027-02", amountCents: 300n }));
      await repository.save(ownerA, setting({ key: key === "agua" ? "luz" : "agua", amountCents: 400n }));
      await pool.query("UPDATE sheet_plan_cells SET state='synced',base_cents=amount_cents,remote_cents=amount_cents WHERE owner_id=$1", [ownerA.ownerId]);
      await repository.save(ownerA, setting({ key, revision: 1, amountCents: 555n }));
      expect((await repository.list(ownerA, month)).find(row => row.key === key))
        .toEqual({ key, amountCents: 555n, revision: 2, active: true, description: null });
    },
  );

  it("limita valores ao intervalo seguro de escrita Sheets e rejeita ano, chave ou revisão inválidos", async () => {
    for (const changes of [{ month: "2026-12" }, { key: "ganhos-extras" }, { key: "unknown" },
      { amountCents: -1n }, { amountCents: MAX_SHEET_WRITE_CENTS + 1n }, { revision: -1 }, { revision: 0.5 }]) {
      await expect(repository.save(ownerA, setting(changes))).rejects.toMatchObject({ code: "invalid_month_setting" });
    }
    await expect(repository.save(ownerA, setting({ month: "2027-13" }))).rejects.toMatchObject({ code: "invalid_month" });
    expect(await repository.list(ownerA, month)).toEqual([]);
    await repository.save(ownerA, setting({ amountCents: MAX_SHEET_WRITE_CENTS }));
    expect((await repository.list(ownerA, month))[0]?.amountCents).toBe(MAX_SHEET_WRITE_CENTS);
  });

  it("constraints também impedem datas, chaves, dinheiro e revisão inválidos por SQL direto", async () => {
    const insert = "INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,revision) VALUES($1,$2,$3,$4,$5)";
    const original = [ownerA.ownerId, "2027-01-01", "cartao", "100", 1];
    for (const [index, value] of [[1, "2027-01-02"], [1, "2026-12-01"], [2, "unknown"], [3, "-1"], [3, "100000000000000"], [4, 0]] as const) {
      const values = [...original]; values[index] = value;
      await expect(pool.query(insert, values)).rejects.toMatchObject({ code: "23514" });
    }
    expect(await repository.list(ownerA, month)).toEqual([]);
  });

  it("atualiza 0005 para 0006 preservando dados financeiros, planos, faturas e previsões locais", async () => {
    const connectionString = process.env.TEST_DATABASE_URL!;
    const upgradeSchema = `overview_upgrade_${randomUUID().replaceAll("-", "")}`;
    const upgradePool = new Pool({ connectionString, max: 1, options: `-c search_path=${upgradeSchema}` });
    const temporaryRoot = await mkdtemp(join(tmpdir(), "painel-overview-upgrade-"));
    try {
      await mkdir(join(temporaryRoot, "meta"));
      const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
      const entries = journal.entries.slice(0, 6) as { tag: string }[];
      await writeFile(join(temporaryRoot, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
      for (const entry of entries) await copyFile(`drizzle/${entry.tag}.sql`, join(temporaryRoot, `${entry.tag}.sql`));
      await control!.query(`CREATE SCHEMA "${upgradeSchema}"`);
      const upgradeDb = createDatabase(upgradePool);
      await migrate(upgradeDb, { migrationsFolder: temporaryRoot, migrationsSchema: upgradeSchema });
      await upgradePool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [ownerA.ownerId]);
      const bill = await upgradePool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Conta fictícia','outros',12345,'2027-01-10') RETURNING id", [ownerA.ownerId]);
      await upgradePool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,'fixture-payment',$2,1234,'2027-01-09')", [ownerA.ownerId, bill.rows[0].id]);
      await upgradePool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES($1,'Receita fictícia',9007199254740993,'2027-01-01')", [ownerA.ownerId]);
      const sheet = await upgradePool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,'overview-fixture-sheet',2027,0,'Gastos Mensais','Plano fictício') RETURNING id", [ownerA.ownerId]);
      await upgradePool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01','cartao','Cartão','expense','cartao','D2',12345,12345,12345,true,'synced')", [ownerA.ownerId, sheet.rows[0].id]);
      await upgradePool.query("INSERT INTO google_sheet_grants(owner_id,refresh_token_cipher,scope) VALUES($1,'cipher-ficticio','scope-ficticio')", [ownerA.ownerId]);
      const source = await upgradePool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_completed_version,lease_version) VALUES($1,'nubank',$2,1,1) RETURNING id", [ownerA.ownerId, randomUUID()]);
      const accountId = randomUUID();
      await upgradePool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version) VALUES($1,$2,$3,$4,'Cartão fictício',9007199254740993,'90071992547409.9301',true,'BRL','2027-01-10',null,'2027-01-02T12:00:00Z',1)", [ownerA.ownerId, source.rows[0].id, accountId, randomUUID()]);
      await upgradePool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,expected_closing_date,observed_at,observed_version) VALUES($1,$2,$3,'Cartão fictício','unassigned',12345,'123.45',false,$4::jsonb,0,'2027-01-03','2027-01-02T12:00:00Z',1)", [ownerA.ownerId, source.rows[0].id, accountId, JSON.stringify([randomUUID()])]);
      const tables = (await upgradePool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename", [upgradeSchema])).rows.map(row => String(row.tablename));
      const snapshot = await upgradeSnapshot(upgradePool, tables);
      const before = await snapshot();
      expect((await upgradePool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: "6" }]);
      await migrate(upgradeDb, { migrationsFolder: "drizzle", migrationsSchema: upgradeSchema });
      await migrate(upgradeDb, { migrationsFolder: "drizzle", migrationsSchema: upgradeSchema });
      expect(await snapshot()).toEqual(before);
      expect((await upgradePool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
      expect((await upgradePool.query("SELECT count(*) AS total FROM finance_sheet_extras")).rows).toEqual([{ total: "0" }]);
      const upgradedRepository = new PgMonthSettings(upgradeDb);
      await upgradedRepository.save(ownerA, setting());
      expect(await upgradedRepository.list(ownerA, month)).toHaveLength(1);
      expect(await snapshot()).toEqual(before);
    } finally {
      await upgradePool.end();
      await control!.query(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
      const safeRoot = resolve(tmpdir()) + sep;
      const absolute = resolve(temporaryRoot);
      if (!absolute.startsWith(safeRoot) || !absolute.slice(safeRoot.length).startsWith("painel-overview-upgrade-")) throw new Error("Destino temporário inválido.");
      await rm(absolute, { recursive: true, force: true });
    }
  });
});
