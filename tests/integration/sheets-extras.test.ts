import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgSheetsRepository } from "@/modules/sheets/infrastructure/pg-sheets-repository";
import { SHEET_COLUMNS, MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";
import type { Fence, SheetExtraInput } from "@/modules/sheets/application/sheets-repository";

const owner = { ownerId: "extra-owner-ficticio" };
const otherOwner = { ownerId: "extra-outro-owner-ficticio" };
const schema = "sheets_extras_test_" + randomUUID().replaceAll("-", "");
let control: Pool | undefined;
let pool: Pool;
let repository: PgSheetsRepository;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para PostgreSQL dedicado com dados fictícios.");
  control = new Pool({ connectionString });
  await control.query('CREATE SCHEMA "' + schema + '"');
  pool = new Pool({ connectionString, options: "-c search_path=" + schema });
  const database = createDatabase(pool);
  await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
  repository = new PgSheetsRepository(database);
});

beforeEach(async () => { await pool.query("TRUNCATE installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,finance_sheet_extras, sheet_plan_cells, sheet_sources"); });

afterAll(async () => {
  await pool?.end();
  if (control) {
    try { await control.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); }
    finally { await control.end(); }
  }
});

async function activated(context = owner, year = 2027, amount = 10_000n) {
  const source = await repository.ensureSource(context, {
    spreadsheetId: "fictitious-extra-" + year, year, sheetId: 7,
    tabTitle: "Plano fictício", label: "Planejamento fictício " + year,
  });
  const month = year + "-01";
  const fence = await repository.acquire(context, source.id);
  await repository.replaceMonth(context, fence, month, SHEET_COLUMNS.map(column => ({
    key: column.key, label: column.label, kind: column.kind, categoryId: column.key,
    cell: String.fromCharCode(64 + column.column) + "2", amountCents: amount,
    baseCents: amount, remoteCents: amount, state: "synced" as const, writable: true,
  })), true);
  return { source, fence, month };
}

function input(sourceId: string, change: Partial<SheetExtraInput> = {}): SheetExtraInput {
  return { sourceId, month: "2027-01", description: "Serviço fictício", amountCents: 2_345n,
    idempotencyKey: randomUUID(), ...change };
}

async function extras() {
  return (await pool.query("SELECT operation_key, amount_cents, target_cents FROM finance_sheet_extras ORDER BY target_cents")).rows;
}

async function current(sourceId: string) {
  return (await repository.listCells(owner, sourceId, "2027-01")).find(cell => cell.key === "ganhos-extras")!;
}

describe("outbox transacional de entradas extras Sheets", () => {
  it("persiste recibo e valor pendente exatos, sem alterar outras células nem receita manual", async () => {
    const { source, fence } = await activated();
    const before = await repository.listCells(owner, source.id);
    const command = input(source.id);
    const receipt = await repository.queueExtra(owner, fence, command);
    expect(receipt).toMatchObject({ ...command, targetCents: 12_345n });
    expect(receipt.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await current(source.id)).toMatchObject({
      amountCents: 12_345n, baseCents: 10_000n, remoteCents: 10_000n, revision: 2, state: "pending",
    });
    expect((await repository.listCells(owner, source.id)).filter(cell => cell.key !== "ganhos-extras"))
      .toEqual(before.filter(cell => cell.key !== "ganhos-extras"));
    expect((await pool.query("SELECT count(*) AS count FROM budget_incomes")).rows).toEqual([{ count: "0" }]);
    expect(await extras()).toHaveLength(1);
    await repository.release(owner, fence);
    expect((await repository.getSource(owner, source.id))?.lastSuccessfulSync).toBeNull();
    expect(await repository.acquire(owner, source.id)).toMatchObject({ version: fence.version + 1 });
  });

  it("reenvio concorrente e retry com nova lease retornam o mesmo recibo sem incrementar novamente", async () => {
    const { source, fence } = await activated();
    const command = input(source.id);
    const [first, duplicate] = await Promise.all([
      repository.queueExtra(owner, fence, command), repository.queueExtra(owner, fence, command),
    ]);
    expect(duplicate).toEqual(first);
    await repository.release(owner, fence);
    const next = await repository.acquire(owner, source.id);
    expect(await repository.queueExtra(owner, next, command)).toEqual(first);
    expect(await current(source.id)).toMatchObject({ amountCents: 12_345n, revision: 2 });
    expect(await extras()).toHaveLength(1);
  });

  it("serializa duas entradas distintas na mesma célula incluindo uma alteração já pendente", async () => {
    const { source, fence } = await activated();
    const receipts = await Promise.all([
      repository.queueExtra(owner, fence, input(source.id, { amountCents: 1_001n })),
      repository.queueExtra(owner, fence, input(source.id, { amountCents: 2_002n })),
    ]);
    expect(receipts).toHaveLength(2);
    expect(await current(source.id)).toMatchObject({
      amountCents: 13_003n, baseCents: 10_000n, remoteCents: 10_000n, state: "pending", revision: 3,
    });
    expect(await extras()).toHaveLength(2);
  });

  it("unicidade por proprietário impede duplicação concorrente da chave entre fontes diferentes", async () => {
    const first = await activated(owner, 2027);
    const second = await activated(owner, 2028);
    const idempotencyKey = randomUUID();
    const attempts = await Promise.allSettled([
      repository.queueExtra(owner, first.fence, input(first.source.id, { idempotencyKey })),
      repository.queueExtra(owner, second.fence, input(second.source.id, { idempotencyKey, month: "2028-01" })),
    ]);
    expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(attempt => attempt.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: "sheet_extra_idempotency_conflict" }) }),
    ]);
    expect(await extras()).toHaveLength(1);
    const amounts = (await pool.query("SELECT amount_cents FROM sheet_plan_cells WHERE key='ganhos-extras' ORDER BY amount_cents")).rows;
    expect(amounts).toEqual([{ amount_cents: "10000" }, { amount_cents: "12345" }]);
  });

  it("retry de recibo preservado não reaplica nem apaga conflito descoberto depois", async () => {
    const { source, fence } = await activated();
    const command = input(source.id);
    const receipt = await repository.queueExtra(owner, fence, command);
    const cell = await current(source.id);
    await repository.saveCell(owner, fence, { ...cell, remoteCents: 11_000n, state: "conflict" }, cell.revision);
    const conflict = await current(source.id);
    expect(await repository.queueExtra(owner, fence, command)).toEqual(receipt);
    expect(await current(source.id)).toEqual(conflict);
    await expect(repository.queueExtra(owner, fence, input(source.id))).rejects.toMatchObject({ code: "sheet_extra_conflict" });
    expect(await extras()).toHaveLength(1);
  });

  it.each(["amountCents", "description", "month", "sourceId"] as const)("recusa idempotencyKey reutilizada com outro %s", async (field) => {
    const { source, fence } = await activated();
    const command = input(source.id);
    await repository.queueExtra(owner, fence, command);
    const other = await activated(owner, 2028);
    const changes = { amountCents: 2_346n, description: "Outro serviço fictício", month: "2027-02", sourceId: other.source.id };
    const changed = { ...command, [field]: changes[field], ...(field === "sourceId" ? { month: other.month } : {}) };
    await expect(repository.queueExtra(owner, field === "sourceId" ? other.fence : fence, changed))
      .rejects.toMatchObject({ code: "sheet_extra_idempotency_conflict" });
    expect(await current(source.id)).toMatchObject({ amountCents: 12_345n, revision: 2 });
    expect(await extras()).toHaveLength(1);
  });

  it("faz rollback do recibo se a atualização da célula falhar", async () => {
    const { source, fence } = await activated();
    await pool.query("ALTER TABLE sheet_plan_cells ADD CONSTRAINT extra_fixture_reject CHECK (amount_cents <> 12345)");
    try {
      await expect(repository.queueExtra(owner, fence, input(source.id))).rejects.toThrow();
      expect(await current(source.id)).toMatchObject({ amountCents: 10_000n, revision: 1, state: "synced" });
      expect(await extras()).toEqual([]);
    } finally { await pool.query("ALTER TABLE sheet_plan_cells DROP CONSTRAINT extra_fixture_reject"); }
  });

  it.each(["conflict", "readonly", "inactive", "mapping", "overflow"] as const)("não grava recibo em %s", async (kind) => {
    const { source, fence } = await activated(owner, 2027, kind === "overflow" ? MAX_SHEET_WRITE_CENTS : 10_000n);
    if (kind === "conflict") await pool.query("UPDATE sheet_plan_cells SET state='conflict' WHERE key='ganhos-extras'");
    if (kind === "readonly") await pool.query("UPDATE sheet_plan_cells SET writable=false WHERE key='ganhos-extras'");
    if (kind === "inactive") await pool.query("DELETE FROM sheet_plan_cells WHERE key='ganhos-extras'");
    if (kind === "mapping") await pool.query("UPDATE sheet_plan_cells SET category_id='salario' WHERE key='ganhos-extras'");
    const codes = { conflict: "sheet_extra_conflict", readonly: "sheet_cell_readonly", inactive: "sheet_extra_not_active",
      mapping: "sheet_invalid_cells", overflow: "sheet_money_out_of_range" };
    await expect(repository.queueExtra(owner, fence, input(source.id))).rejects.toMatchObject({ code: codes[kind] });
    expect(await extras()).toEqual([]);
  });

  it("recusa outro proprietário e fence vencida sem inserir nada", async () => {
    const { source, fence } = await activated();
    const command = input(source.id);
    await expect(repository.queueExtra(otherOwner, fence, command)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await pool.query("UPDATE sheet_sources SET lease_until=clock_timestamp()-interval '1 second'");
    const next = await repository.acquire(owner, source.id);
    await expect(repository.queueExtra(owner, fence, command)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await expect(repository.release(owner, fence)).rejects.toMatchObject({ code: "sheet_fence_expired" });
    await repository.queueExtra(owner, next, command);
    expect(await extras()).toHaveLength(1);
  });

  it("permite a mesma chave para proprietários distintos sem compartilhar recibos", async () => {
    const first = await activated(owner);
    const second = await activated(otherOwner);
    const key = randomUUID();
    const receiptA = await repository.queueExtra(owner, first.fence, input(first.source.id, { idempotencyKey: key }));
    const receiptB = await repository.queueExtra(otherOwner, second.fence, input(second.source.id, { idempotencyKey: key }));
    expect(receiptA.id).not.toBe(receiptB.id);
    expect(await extras()).toHaveLength(2);
  });

  it("não aceita fonte diferente da fence nem ano 2026", async () => {
    const first = await activated(owner);
    const second = await activated(owner, 2026);
    await expect(repository.queueExtra(owner, first.fence, input(second.source.id)))
      .rejects.toMatchObject({ code: "sheet_revision_conflict" });
    await expect(repository.queueExtra(owner, second.fence, input(second.source.id, { month: "2026-01" })))
      .rejects.toMatchObject({ code: "sheet_extra_month_readonly" });
    expect(await extras()).toEqual([]);
  });

  it("a lease de uma sincronização bloqueia aquisição concorrente para entrada extra", async () => {
    const { source, fence } = await activated();
    await expect(repository.acquire(owner, source.id)).rejects.toMatchObject({ code: "sheet_sync_busy" });
    await repository.release(owner, fence);
    const next: Fence = await repository.acquire(owner, source.id);
    await repository.queueExtra(owner, next, input(source.id));
    expect(await current(source.id)).toMatchObject({ amountCents: 12_345n });
  });
});
