import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { ReplaceSheetMonthCell } from "@/modules/sheets/application/sheets-repository";
import { PgSheetsRepository } from "@/modules/sheets/infrastructure/pg-sheets-repository";
import { sheetProjectionBaseline } from "@/modules/sheets/domain/sheet-projection";
import { createDatabase } from "@/server/db/client";

const owner = { ownerId: "projection-owner-fictitious" }, otherOwner = { ownerId: "projection-other-owner-fictitious" };
const schema = `sheet_projection_${randomUUID().replaceAll("-", "")}`;
let control: Pool | undefined, pool: Pool, repo: PgSheetsRepository;
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required.");
  control = new Pool({ connectionString, max: 1 }); await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  await migrate(createDatabase(pool), { migrationsFolder: "drizzle", migrationsSchema: schema });
  repo = new PgSheetsRepository(createDatabase(pool));
});
beforeEach(async () => { await pool.query("TRUNCATE sheet_sources CASCADE"); });
afterAll(async () => {
  await pool?.end();
  if (control) { try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); } }
});
async function setup() {
  const source = await repo.ensureSource(owner, { spreadsheetId: "projection-fictitious-spreadsheet", year: 2027,
    sheetId: 1, tabTitle: "Plano fictício", label: "Planejamento fictício" });
  const fence = await repo.acquire(owner, source.id);
  const cells = [..."BCDEFGHIJK"].map<ReplaceSheetMonthCell>((column, index) => ({
    key: column === "D" ? "cartao" : `column_${column}`, label: `Campo ${column}`, kind: index < 2 ? "income" : "expense",
    categoryId: column === "D" ? "cartao" : "outros", cell: `${column}2`, amountCents: 30000n, baseCents: 30000n,
    remoteCents: 30000n, writable: true, state: "synced",
  }));
  await repo.replaceMonth(owner, fence, "2027-01", cells, true);
  const current = async () => (await repo.listCells(owner, source.id, "2027-01")).find(cell => cell.key === "cartao")!;
  return { source, fence, current };
}

it("persiste base/alvo junto do estado e dinheiro sob fence/CAS, recuperando e limpando o recibo atomicamente", async () => {
  const { source, fence, current } = await setup();
  const original = await current();
  expect(original).toMatchObject({ projectionBaselineCents: null, projectionWrittenCents: null });
  await repo.saveCell(owner, fence, { ...original, amountCents: 50000n, state: "pending",
    projectionBaselineCents: 30000n, projectionWrittenCents: 50000n }, original.revision);
  let pending = await current();
  expect(pending).toMatchObject({ amountCents: 50000n, state: "pending", revision: 2, projectionBaselineCents: 30000n, projectionWrittenCents: 50000n });
  await expect(repo.saveCell(otherOwner, fence, pending, pending.revision)).rejects.toMatchObject({ code: "sheet_fence_expired" });
  await expect(repo.saveCell(owner, fence, { ...pending, revision: 1 }, 1)).rejects.toMatchObject({ code: "sheet_revision_conflict" });
  await repo.release(owner, fence);
  await expect(repo.saveCell(owner, fence, pending, pending.revision)).rejects.toMatchObject({ code: "sheet_fence_expired" });
  expect(await current()).toEqual(pending);
  const resumed = await repo.acquire(owner, source.id);
  await repo.saveCell(owner, resumed, { ...pending, baseCents: 50000n, remoteCents: 50000n, state: "synced" }, pending.revision);
  const exported = await current(); expect(sheetProjectionBaseline(exported)).toBe(30000n);
  await repo.saveCell(owner, resumed, { ...exported, amountCents: 35000n, state: "pending",
    projectionBaselineCents: 30000n, projectionWrittenCents: 35000n }, exported.revision);
  pending = await current();
  await repo.saveCell(owner, resumed, { ...pending, baseCents: 35000n, remoteCents: 35000n, state: "synced" }, pending.revision);
  const reduced = await current();
  expect(reduced).toMatchObject({ amountCents: 35000n, projectionBaselineCents: 30000n, projectionWrittenCents: 35000n });
  expect(sheetProjectionBaseline(reduced)).toBe(30000n);
  await repo.saveCell(owner, resumed, { ...reduced, amountCents: 25000n, baseCents: 25000n, remoteCents: 25000n,
    projectionBaselineCents: 30000n, projectionWrittenCents: 25000n }, reduced.revision);
  const belowOriginal = await current();
  expect(belowOriginal).toMatchObject({ amountCents: 25000n, projectionBaselineCents: 30000n, projectionWrittenCents: 25000n });
  expect(sheetProjectionBaseline(belowOriginal)).toBe(30000n);
  await repo.saveCell(owner, resumed, { ...belowOriginal, projectionBaselineCents: null, projectionWrittenCents: null }, belowOriginal.revision);
  expect(sheetProjectionBaseline(await current())).toBe(25000n);
  expect(await current()).toMatchObject({ projectionBaselineCents: null, projectionWrittenCents: null });
  await repo.finish(owner, resumed);
});

it("valida par, coluna e valores sem alteração parcial, inclusive na fronteira SQL", async () => {
  const { fence, current } = await setup(); const cell = await current();
  for (const changes of [{ projectionBaselineCents: 100n }, { projectionBaselineCents: 100n, projectionWrittenCents: -1n },
    { key: "column_B", projectionBaselineCents: 100n, projectionWrittenCents: 100n }]) {
    await expect(repo.saveCell(owner, fence, { ...cell, ...changes }, cell.revision)).rejects.toMatchObject({ code: "sheet_invalid_cells" });
  }
  expect(await current()).toEqual(cell);
  await expect(pool.query("UPDATE sheet_plan_cells SET projection_baseline_cents=1 WHERE key='cartao'")).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE sheet_plan_cells SET projection_baseline_cents=1,projection_written_cents=1 WHERE key='column_B'")).rejects.toMatchObject({ code: "23514" });
  const exact = 9007199254740993n;
  await repo.saveCell(owner, fence, { ...cell, amountCents: exact, baseCents: exact, remoteCents: exact,
    projectionBaselineCents: exact - 1n, projectionWrittenCents: exact }, cell.revision);
  expect((await pool.query("SELECT projection_baseline_cents::text AS baseline,projection_written_cents::text AS written FROM sheet_plan_cells WHERE key='cartao'")).rows[0])
    .toEqual({ baseline: (exact - 1n).toString(), written: exact.toString() });
});
