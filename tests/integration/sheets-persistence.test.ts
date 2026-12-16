import { createHash, randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ReplaceSheetMonthCell, SheetGrant } from "@/modules/sheets/application/sheets-repository";
import { PgSheetsRepository } from "@/modules/sheets/infrastructure/pg-sheets-repository";
import { createDatabase } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";

const ownerA = { ownerId: "sheets-proprietario-ficticio-a" };
const ownerB = { ownerId: "sheets-proprietario-ficticio-b" };
const sourceInput = { spreadsheetId: "spreadsheet-fixture-2026", year: 2026, sheetId: 0, tabTitle: "Gastos Mensais", label: "Plano fictício 2026" };
const schema = `sheets_test_${randomUUID().replaceAll("-", "")}`;
const migrationOptions = { migrationsFolder: "drizzle", migrationsSchema: schema };
let controlPool: Pool | undefined;
let pool: Pool;
let database: ReturnType<typeof createDatabase>;
let repository: PgSheetsRepository;

function monthCells(month = "2026-01", amount = 10_000n): ReplaceSheetMonthCell[] {
  return [..."BCDEFGHIJK"].map<ReplaceSheetMonthCell>((column, position) => ({
    key: `field_${column}`, label: `Campo fictício ${column}`,
    kind: position < 2 ? "income" : "expense", categoryId: `category_${column}`,
    cell: `${column}${Number(month.slice(5)) + 1}`,
    amountCents: amount + BigInt(position), baseCents: amount + BigInt(position), remoteCents: amount + BigInt(position),
    writable: true, state: "synced",
  }));
}

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para um PostgreSQL dedicado com dados fictícios.");
  controlPool = new Pool({ connectionString });
  await controlPool.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, migrationOptions);
  repository = new PgSheetsRepository(database);
});

beforeEach(async () => {
  await pool.query("TRUNCATE installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,finance_sheet_extras, sheet_plan_cells, sheet_sources, google_sheet_grants, google_sheet_oauth_intents");
});

afterAll(async () => {
  await pool?.end();
  if (controlPool) {
    try { await controlPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await controlPool.end(); }
  }
});

async function activatedMonth(amount = 10_000n) {
  const source = await repository.ensureSource(ownerA, sourceInput);
  const fence = await repository.acquire(ownerA, source.id);
  await repository.replaceMonth(ownerA, fence, "2026-01", monthCells("2026-01", amount), true);
  return { source, fence };
}

async function salaryMonth(context: OwnerContext, month: string, amount: bigint, changes: Partial<ReplaceSheetMonthCell> = {}) {
  const year = Number(month.slice(0, 4));
  const source = await repository.ensureSource(context, {
    ...sourceInput, year, spreadsheetId: `spreadsheet-fixture-${year}`, label: `Plano fictício ${year}`,
  });
  const cells = monthCells(month, amount);
  cells[0] = { ...cells[0]!, key: "salario", label: "Salário", categoryId: "salario", ...changes };
  cells[1] = { ...cells[1]!, key: "ganhos-extras", label: "Ganhos Extras", categoryId: "ganhos-extras" };
  const fence = await repository.acquire(context, source.id);
  try {
    await repository.replaceMonth(context, fence, month, cells, true);
  } finally { await repository.release(context, fence); }
  return source.id;
}

async function salaryRangeFixture() {
  const month = "2027-12";
  const sourceId = await salaryMonth(ownerA, month, 450_000n);
  const nextId = await salaryMonth(ownerA, "2028-01", 460_000n);
  const sourceIds = [sourceId, nextId];
  const { fingerprint } = await repository.salaryRange(ownerA, sourceIds, month);
  const input = { sourceIds, sourceId, month, revision: 1, amountCents: 510_001n, fingerprint };
  const snapshot = async () => (await Promise.all(sourceIds.map(id => repository.listCells(ownerA, id)))).flat();
  return { input, nextId, snapshot };
}

function fixtureIntentHash() {
  return createHash("sha256").update(`sheets-intent-ficticio-${randomUUID()}`).digest("hex");
}

async function beginIntent(context: OwnerContext) {
  const hash = fixtureIntentHash();
  await repository.beginGrantIntent(context, hash, new Date(Date.now() + 60_000));
  return hash;
}

async function storeGrant(context: OwnerContext, grant: SheetGrant) {
  await repository.saveGrant(context, grant, await beginIntent(context));
}

describe("persistência do planejamento Sheets no PostgreSQL", () => {
  it("migra banco vazio e reaplica sem perder planos, fontes ou credenciais cifradas", async () => {
    const { source } = await activatedMonth();
    const grant = { refreshTokenCipher: "cipher-ficticio-criptografado", scope: "scope-ficticio" };
    await storeGrant(ownerA, grant);
    const previous = await repository.listCells(ownerA, source.id);
    await migrate(database, migrationOptions);
    expect(await repository.listCells(ownerA, source.id)).toEqual(previous);
    expect(await repository.getGrant(ownerA)).toEqual(grant);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
  });

  it("mantém identidade da fonte em reenvios e concorrência e rejeita mudança de configuração", async () => {
    const [first, second] = await Promise.all([
      repository.ensureSource(ownerA, sourceInput), repository.ensureSource(ownerA, sourceInput),
    ]);
    expect(first.id).toBe(second.id);
    expect(await repository.listSources(ownerA)).toHaveLength(1);
    for (const change of [{ spreadsheetId: "outro-documento" }, { year: 2027 }, { sheetId: 1 }, { tabTitle: "Outra aba" }, { label: "Outra descrição" }]) {
      await expect(repository.ensureSource(ownerA, { ...sourceInput, ...change })).rejects.toMatchObject({ code: "sheet_source_config_conflict" });
    }
    expect(await repository.getSource(ownerA, first.id)).toEqual(first);
  });

  it("isola leitura, fontes, células e grants por proprietário", async () => {
    const { source, fence } = await activatedMonth();
    const sourceB = await repository.ensureSource(ownerB, sourceInput);
    expect(sourceB.id).not.toBe(source.id);
    expect(await repository.getSource(ownerB, source.id)).toBeNull();
    expect(await repository.listCells(ownerB, source.id)).toEqual([]);
    await storeGrant(ownerA, { refreshTokenCipher: "cipher-A", scope: "scope-A" });
    await storeGrant(ownerB, { refreshTokenCipher: "cipher-B", scope: "scope-B" });
    expect(await repository.getGrant(ownerB)).toEqual({ refreshTokenCipher: "cipher-B", scope: "scope-B" });
    await expect(repository.acquire(ownerB, source.id)).rejects.toMatchObject({ code: "sheet_source_not_found" });
    await expect(repository.replaceMonth(ownerB, fence, "2026-01", monthCells(), true)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    expect(await repository.listCells(ownerA, source.id)).toHaveLength(10);
  });

  it("adquire uma única lease em paralelo e registra a tentativa sem declarar sucesso", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const results = await Promise.allSettled([repository.acquire(ownerA, source.id), repository.acquire(ownerA, source.id)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "sheet_sync_busy" }) }));
    const stored = await repository.getSource(ownerA, source.id);
    expect(stored?.lastAttempt).toBeInstanceOf(Date);
    expect(stored?.lastSuccessfulSync).toBeNull();
  });

  it("expiração impede executor antigo de renovar, escrever ou concluir após takeover", async () => {
    const { source, fence } = await activatedMonth();
    const previous = await repository.listCells(ownerA, source.id);
    await pool.query("UPDATE sheet_sources SET lease_until = clock_timestamp() - interval '1 second' WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, source.id]);
    const next = await repository.acquire(ownerA, source.id);
    expect(next.version).toBeGreaterThan(fence.version);
    await expect(repository.renew(ownerA, fence)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await expect(repository.finish(ownerA, fence)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await expect(repository.replaceMonth(ownerA, fence, "2026-01", monthCells(), true)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    expect(await repository.listCells(ownerA, source.id)).toEqual(previous);
    await repository.renew(ownerA, next);
  });

  it("renova a lease usando o relógio do PostgreSQL", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const fence = await repository.acquire(ownerA, source.id);
    await pool.query("UPDATE sheet_sources SET lease_until=clock_timestamp()+interval '5 seconds' WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, source.id]);
    await repository.renew(ownerA, fence);
    const result = await pool.query("SELECT lease_until > clock_timestamp()+interval '150 seconds' AS renewed FROM sheet_sources WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, source.id]);
    expect(result.rows).toEqual([{ renewed: true }]);
  });

  it("só marca sucesso ao concluir e preserva o último sucesso em uma falha posterior", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    await repository.finish(ownerA, await repository.acquire(ownerA, source.id));
    const successful = await repository.getSource(ownerA, source.id);
    expect(successful?.lastSuccessfulSync).toBeInstanceOf(Date);
    await repository.finish(ownerA, await repository.acquire(ownerA, source.id), "sheet_remote_unavailable");
    expect(await repository.getSource(ownerA, source.id)).toMatchObject({ lastSuccessfulSync: successful?.lastSuccessfulSync, lastError: "sheet_remote_unavailable" });
  });

  it("reenvio idêntico do mês é idempotente e mantém centavos além de 2^53", async () => {
    const amount = 9_007_199_254_740_993n;
    const { source, fence } = await activatedMonth(amount);
    const previous = await repository.listCells(ownerA, source.id, "2026-01");
    await repository.replaceMonth(ownerA, fence, "2026-01", monthCells("2026-01", amount), true);
    expect(await repository.listCells(ownerA, source.id)).toEqual(previous);
    expect(previous).toHaveLength(10);
    expect(previous[0]).toMatchObject({ amountCents: amount, baseCents: amount, remoteCents: amount, revision: 1 });
  });

  it("não substitui mês já ativado nem apaga uma alteração local pendente", async () => {
    const { source, fence } = await activatedMonth();
    await expect(repository.replaceMonth(ownerA, fence, "2026-01", monthCells("2026-01", 20_000n), true)).rejects.toMatchObject({ code: "sheet_month_exists" });
    const cell = (await repository.listCells(ownerA, source.id))[0]!;
    await repository.saveCell(ownerA, fence, { ...cell, amountCents: 12_000n, state: "pending" }, cell.revision);
    await expect(repository.replaceMonth(ownerA, fence, "2026-01", monthCells(), false)).rejects.toMatchObject({ code: "sheet_month_exists" });
    expect((await repository.listCells(ownerA, source.id))[0]).toMatchObject({ amountCents: 12_000n, state: "pending", revision: 2 });
  });

  it("CAS aceita uma única edição concorrente e rejeita revisão desatualizada", async () => {
    const { source, fence } = await activatedMonth();
    const cell = (await repository.listCells(ownerA, source.id))[0]!;
    const results = await Promise.allSettled([
      repository.saveCell(ownerA, fence, { ...cell, amountCents: 12_000n, state: "pending" }, 1),
      repository.saveCell(ownerA, fence, { ...cell, amountCents: 13_000n, state: "pending" }, 1),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "sheet_revision_conflict" }) }));
    expect((await repository.listCells(ownerA, source.id))[0]?.revision).toBe(2);
    await expect(repository.saveCell(ownerB, fence, cell, 1)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await expect(repository.saveCell(ownerA, { ...fence, sourceId: randomUUID() }, cell, 1)).rejects.toMatchObject({ code: "sheet_revision_conflict" });
  });

  it("aplica o salário a partir do mês escolhido na virada do ano, preservando os demais valores e revisões", async () => {
    const { input, snapshot } = await salaryRangeFixture();
    await salaryMonth(ownerA, "2027-11", 400_000n);
    await salaryMonth(ownerA, "2028-02", input.amountCents);
    await salaryMonth(ownerA, "2028-03", 470_000n, { writable: false });
    await salaryMonth(ownerA, "2028-04", 480_000n, { state: "conflict", remoteCents: 480_100n, baseCents: 480_200n });
    await salaryMonth(ownerA, "2028-05", 490_000n, { state: "pending", baseCents: 485_000n, remoteCents: 485_000n });
    const excludedId = await salaryMonth(ownerA, "2029-01", 500_000n);
    const excluded = await repository.listCells(ownerA, excludedId);
    const before = await snapshot();
    const range = await repository.salaryRange(ownerA, input.sourceIds, input.month);
    expect(range).toMatchObject({ count: 4, skipped: 2, lastMonth: "2028-05" });
    expect(range.fingerprint).not.toBe(input.fingerprint);
    const result = await repository.queueSalaryRange(ownerA, { ...input, fingerprint: range.fingerprint });
    expect(result).toMatchObject({ changed: 3, skipped: 2 });
    expect(await snapshot()).toEqual(before.map(cell =>
      cell.key === "salario" && ["2027-12", "2028-01", "2028-05"].includes(cell.month)
        ? { ...cell, amountCents: input.amountCents, state: "pending", revision: cell.revision + 1 }
        : cell));
    expect(await repository.listCells(ownerA, excludedId)).toEqual(excluded);
  });

  it("ignora fontes de outro proprietário na prévia e impede seu uso na gravação", async () => {
    const { input, snapshot } = await salaryRangeFixture();
    const foreignId = await salaryMonth(ownerB, "2028-02", 620_000n);
    const sourceIds = [...input.sourceIds, foreignId];
    const before = await snapshot();
    const foreignBefore = await repository.listCells(ownerB, foreignId);
    expect(await repository.salaryRange(ownerA, sourceIds, input.month)).toMatchObject({ count: 2, lastMonth: "2028-01" });
    await expect(repository.queueSalaryRange(ownerA, { ...input, sourceIds })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await repository.listCells(ownerB, foreignId)).toEqual(foreignBefore);
  });

  it("rejeita o lote inteiro quando a revisão de um salário futuro mudou desde a prévia", async () => {
    const { input, nextId, snapshot } = await salaryRangeFixture();
    const salary = (await repository.listCells(ownerA, nextId)).find(cell => cell.key === "salario")!;
    const fence = await repository.acquire(ownerA, nextId);
    try {
      await repository.saveCell(ownerA, fence, { ...salary, amountCents: 475_000n, state: "pending" }, salary.revision);
    } finally { await repository.release(ownerA, fence); }
    const before = await snapshot();
    expect((await repository.salaryRange(ownerA, input.sourceIds, input.month)).fingerprint).not.toBe(input.fingerprint);
    await expect(repository.queueSalaryRange(ownerA, input)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it("aceita somente um lote concorrente e aplica o mesmo valor em todos os meses", async () => {
    const { input, snapshot } = await salaryRangeFixture();
    const values = [input.amountCents, 520_002n];
    const results = await Promise.allSettled(values.map(amountCents => repository.queueSalaryRange(ownerA, { ...input, amountCents })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const amountCents = values[results.findIndex(result => result.status === "fulfilled")];
    const salaries = (await snapshot()).filter(cell => cell.key === "salario");
    expect(salaries).toHaveLength(2);
    for (const salary of salaries) expect(salary).toMatchObject({ amountCents, revision: 2, state: "pending" });
  });

  it("uma sincronização ativa na segunda fonte impede qualquer alteração no lote de salários", async () => {
    const { input, nextId, snapshot } = await salaryRangeFixture();
    const before = await snapshot();
    const fence = await repository.acquire(ownerA, nextId);
    try {
      await expect(repository.queueSalaryRange(ownerA, input)).rejects.toMatchObject({ code: "sheet_sync_busy" });
      expect(await snapshot()).toEqual(before);
    } finally { await repository.release(ownerA, fence); }
  });

  it("falha do banco depois da remoção reverte o mês inteiro", async () => {
    const { source, fence } = await activatedMonth();
    const previous = await repository.listCells(ownerA, source.id);
    await pool.query("ALTER TABLE sheet_plan_cells ADD CONSTRAINT fixture_reject_label CHECK (label <> 'Falha fictícia')");
    try {
      const changed = monthCells("2026-01", 20_000n);
      changed[9] = { ...changed[9]!, label: "Falha fictícia" };
      await expect(repository.replaceMonth(ownerA, fence, "2026-01", changed, false)).rejects.toThrow();
      expect(await repository.listCells(ownerA, source.id)).toEqual(previous);
    } finally { await pool.query("ALTER TABLE sheet_plan_cells DROP CONSTRAINT fixture_reject_label"); }
  });

  it("valida mês, ano, cardinalidade e alvos sem tocar fórmulas", async () => {
    const { source, fence } = await activatedMonth();
    const before = await repository.listCells(ownerA, source.id);
    await expect(repository.replaceMonth(ownerA, fence, "2026-02", monthCells("2026-02").slice(0, 9), true)).rejects.toMatchObject({ code: "sheet_invalid_cells" });
    const badTarget = monthCells("2026-02");
    badTarget[9] = { ...badTarget[9]!, cell: "L3" };
    await expect(repository.replaceMonth(ownerA, fence, "2026-02", badTarget, true)).rejects.toMatchObject({ code: "sheet_invalid_cells" });
    await expect(repository.replaceMonth(ownerA, fence, "2027-01", monthCells("2027-01"), true)).rejects.toMatchObject({ code: "sheet_invalid_cells" });
    expect(await repository.listCells(ownerA, source.id)).toEqual(before);
  });

  it("FK e checks no banco impedem vínculo cruzado, ano divergente, valor negativo e alvo de fórmula", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const insert = "INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,$3,$4,'fixture','Fictício','expense','fixture',$5,$6,100,100,true,'synced')";
    await expect(pool.query(insert, [ownerB.ownerId, source.id, 2026, "2026-01-01", "D2", "100"])).rejects.toMatchObject({ code: "23503" });
    for (const [year, month, target, amount] of [[2027, "2027-01-01", "D2", "100"], [2026, "2026-01-02", "D2", "100"], [2026, "2026-01-01", "D2", "-1"], [2026, "2026-01-01", "L2", "100"]]) {
      await expect(pool.query(insert, [ownerA.ownerId, source.id, year, month, target, amount])).rejects.toThrow();
    }
    expect(await repository.listCells(ownerA, source.id)).toEqual([]);
  });

  it("desconectar preserva planos e invalida worker e callback OAuth pendentes", async () => {
    const { source, fence } = await activatedMonth();
    const previous = await repository.listCells(ownerA, source.id);
    await storeGrant(ownerA, { refreshTokenCipher: "cipher-ficticio", scope: "scope-ficticio" });
    await storeGrant(ownerB, { refreshTokenCipher: "cipher-B", scope: "scope-B" });
    const pendingHash = await beginIntent(ownerA);
    const callbackGrant = { refreshTokenCipher: "cipher-callback-antigo", scope: "scope-ficticio" };
    const competing = await Promise.allSettled([
      repository.saveGrant(ownerA, callbackGrant, pendingHash),
      repository.deleteGrant(ownerA),
    ]);
    expect(competing[1]?.status).toBe("fulfilled");
    if (competing[0]?.status === "rejected") {
      expect(competing[0].reason).toMatchObject({ code: "sheet_invalid_grant_intent" });
    }
    expect(await repository.getGrant(ownerA)).toBeNull();
    await expect(repository.saveGrant(ownerA, callbackGrant, pendingHash))
      .rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerA)).toBeNull();
    expect(await repository.getGrant(ownerB)).not.toBeNull();
    expect(await repository.listCells(ownerA, source.id)).toEqual(previous);
    await expect(repository.renew(ownerA, fence)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await expect(repository.finish(ownerA, fence)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    expect((await repository.acquire(ownerA, source.id)).version).toBeGreaterThan(fence.version);
  });

  it("consome o intent uma única vez mesmo com callbacks concorrentes", async () => {
    const hash = await beginIntent(ownerA);
    const first = { refreshTokenCipher: "cipher-callback-A", scope: "scope-ficticio" };
    const second = { refreshTokenCipher: "cipher-callback-B", scope: "scope-ficticio" };
    const results = await Promise.allSettled([
      repository.saveGrant(ownerA, first, hash),
      repository.saveGrant(ownerA, second, hash),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({
      status: "rejected", reason: expect.objectContaining({ code: "sheet_invalid_grant_intent" }),
    }));
    const stored = await repository.getGrant(ownerA);
    expect([first, second]).toContainEqual(stored);
    await expect(repository.saveGrant(ownerA, first, hash)).rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerA)).toEqual(stored);
  });

  it("recusa intent expirado usando o relógio do banco sem salvar grant", async () => {
    const hash = await beginIntent(ownerA);
    await pool.query("UPDATE google_sheet_oauth_intents SET expires_at=clock_timestamp()-interval '1 second' WHERE owner_id=$1", [ownerA.ownerId]);
    await expect(repository.saveGrant(ownerA, { refreshTokenCipher: "cipher-ficticio", scope: "scope-ficticio" }, hash))
      .rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerA)).toBeNull();
  });

  it("hash incorreto não consome o intent correto", async () => {
    const hash = await beginIntent(ownerA);
    const grant = { refreshTokenCipher: "cipher-ficticio", scope: "scope-ficticio" };
    await expect(repository.saveGrant(ownerA, grant, fixtureIntentHash())).rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerA)).toBeNull();
    await repository.saveGrant(ownerA, grant, hash);
    expect(await repository.getGrant(ownerA)).toEqual(grant);
  });

  it("intent de um proprietário não autoriza nem é consumido pelo callback de outro", async () => {
    const hash = await beginIntent(ownerA);
    const grant = { refreshTokenCipher: "cipher-ficticio", scope: "scope-ficticio" };
    await expect(repository.saveGrant(ownerB, grant, hash)).rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerB)).toBeNull();
    await repository.saveGrant(ownerA, grant, hash);
    expect(await repository.getGrant(ownerA)).toEqual(grant);
  });

  it("um novo intent invalida o anterior e preserva o grant até confirmação válida", async () => {
    const previous = { refreshTokenCipher: "cipher-anterior", scope: "scope-anterior" };
    const replacement = { refreshTokenCipher: "cipher-novo", scope: "scope-novo" };
    await storeGrant(ownerA, previous);
    const obsoleteHash = await beginIntent(ownerA);
    const currentHash = await beginIntent(ownerA);
    await expect(repository.saveGrant(ownerA, replacement, obsoleteHash)).rejects.toMatchObject({ code: "sheet_invalid_grant_intent" });
    expect(await repository.getGrant(ownerA)).toEqual(previous);
    await repository.saveGrant(ownerA, replacement, currentHash);
    expect(await repository.getGrant(ownerA)).toEqual(replacement);
  });
});
