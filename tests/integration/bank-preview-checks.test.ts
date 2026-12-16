import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BankOpenPreview, BankSnapshot, BankStatement, SetPreviewCheck } from "@/modules/banking/application/bank-repository";
import { PgBankRepository } from "@/modules/banking/infrastructure/pg-bank-repository";
import { previewCheckFingerprint } from "@/modules/banking/domain/preview-check";
import { createDatabase } from "@/server/db/client";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { MAX_CENTS } from "@/shared/money/money";

const owner = { ownerId: "preview-check-owner-ficticio" };
const otherOwner = { ownerId: "preview-check-other-owner-ficticio" };
const schema = `preview_checks_${randomUUID().replaceAll("-", "")}`;
const accountId = "20000000-0000-4000-8000-000000000001";
const transactions = ["40000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000002"];
const periodKey = "2027-01", checkedOn = todayInSaoPaulo();
let control: Pool | undefined, pool: Pool, repo: PgBankRepository;

function preview(changes: Partial<BankOpenPreview> = {}): BankOpenPreview {
  return { accountId, accountLabel: "Cartão fictício", periodKey, totalCents: 12345n,
    reportedTotal: "123.45", roundedToCents: false, transactionIds: [...transactions], excludedPaymentCount: 0, ...changes };
}
function statement(changes: Partial<BankStatement> = {}): BankStatement {
  return { accountId: "20000000-0000-4000-8000-000000000002", billId: "30000000-0000-4000-8000-000000000001",
    accountLabel: "Outro cartão fictício", totalCents: 20000n, reportedTotal: "200.00", roundedToCents: false,
    currency: "BRL", dueDate: "2027-01-10", closingDate: "2027-01-02",
    payments: [{ id: "official-payment-fictitious", amountCents: 20000n, paidOn: checkedOn }], ...changes };
}
async function save(sourceId: string, changes: Partial<BankSnapshot> = {}) {
  const fence = await repo.acquire(owner, sourceId);
  await repo.complete(owner, fence, { statements: [], openPreviews: [preview()], transactionBillLinks: [], ...changes });
  return fence;
}
async function setup() {
  const source = await repo.ensureSource(owner, { institution: "nubank", itemId: "10000000-0000-4000-8000-000000000001" });
  const fence = await save(source.id);
  const input: SetPreviewCheck = { sourceId: source.id, accountId, periodKey, totalCents: 13345n, checkedOn,
    expectedFingerprint: previewCheckFingerprint(preview()), expectedVersion: fence.version, revision: 0 };
  return { source, input };
}
async function checks() {
  return (await pool.query("SELECT owner_id,source_id,account_id,period_key,total_cents::text,checked_on::text,basis_fingerprint,revision,active,updated_at FROM bank_preview_checks ORDER BY owner_id,source_id,account_id,period_key")).rows;
}
async function preserved() {
  const result = [];
  for (const table of ["bank_sources", "bank_open_previews", "bank_statement_observations", "payment_cards", "card_invoices", "card_invoice_payments", "bills", "bill_payments"]) {
    result.push({ table, rows: (await pool.query(`SELECT row_to_json(t)::text AS data FROM ${table} t WHERE owner_id=$1 ORDER BY 1`, [owner.ownerId])).rows });
  }
  return result;
}

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("Dedicated *_test PostgreSQL required.");
  control = new Pool({ connectionString, max: 1 });
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
  expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe(schema);
  await migrate(createDatabase(pool), { migrationsFolder: "drizzle", migrationsSchema: schema });
  repo = new PgBankRepository(createDatabase(pool));
});
beforeEach(async () => {
  await pool.query("TRUNCATE bank_sources,payment_cards,bills,bill_categories,budget_incomes,sheet_sources CASCADE");
});
afterAll(async () => {
  await pool?.end();
  if (control) { try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); } }
});

describe("conferência manual de prévias no PostgreSQL", () => {
  it("guarda a conferência separadamente e preserva origem, Bills, contas e pagamentos", async () => {
    const { source, input } = await setup();
    await save(source.id, { statements: [statement()] });
    const card = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão fictício',$2,$3) RETURNING id", [owner.ownerId, source.id, accountId])).rows[0].id;
    const invoice = (await pool.query("INSERT INTO card_invoices(owner_id,card_id,operation_key,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2027-01-01','2027-01-10',17000) RETURNING id", [owner.ownerId, card, randomUUID()])).rows[0].id;
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,17000,$4)", [owner.ownerId, randomUUID(), invoice, checkedOn]);
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [owner.ownerId]);
    const bill = (await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Conta fictícia','outros',10000,'2027-01-10') RETURNING id", [owner.ownerId])).rows[0].id;
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,$2,$3,10000,$4)", [owner.ownerId, randomUUID(), bill, checkedOn]);
    const before = await preserved();
    await repo.setPreviewCheck(owner, input);
    const [observed] = await repo.listOpenPreviews(owner, source.id, periodKey);
    expect(observed).toMatchObject({ totalCents: 12345n, reportedTotal: "123.45", transactionIds: transactions,
      check: { totalCents: 13345n, checkedOn, current: true, matchedByApi: false, revision: 1 } });
    expect(await preserved()).toEqual(before);
    expect((await checks())[0]).toMatchObject({ total_cents: "13345", revision: 1 });
  });
  it("isola proprietário, fonte, conta e período tanto na gravação quanto na remoção", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    await expect(repo.setPreviewCheck(otherOwner, input)).rejects.toMatchObject({ code: "bank_open_preview_missing" });
    await expect(repo.setPreviewCheck(owner, { ...input, accountId: randomUUID() })).rejects.toMatchObject({ code: "bank_open_preview_missing" });
    await expect(repo.setPreviewCheck(owner, { ...input, periodKey: "2027-02" })).rejects.toMatchObject({ code: "bank_open_preview_missing" });
    expect(await repo.listOpenPreviews(otherOwner, source.id, periodKey)).toEqual([]);
    await repo.removePreviewCheck(otherOwner, { ...input, revision: 1 });
    expect(await checks()).toHaveLength(1);
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.current).toBe(true);
  });
  it("repetir a mesma confirmação não duplica nem aumenta a revisão", async () => {
    const { input } = await setup();
    await repo.setPreviewCheck(owner, input);
    const before = await checks();
    await repo.setPreviewCheck(owner, input);
    expect(await checks()).toEqual(before);
  });
  it("alterações e remoções distintas exigem CAS; remoção repetida permanece idempotente", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    await expect(repo.setPreviewCheck(owner, { ...input, totalCents: 14000n })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    await repo.setPreviewCheck(owner, { ...input, totalCents: 14000n, revision: 1 });
    expect((await checks())[0]).toMatchObject({ total_cents: "14000", revision: 2 });
    await expect(repo.removePreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    await repo.removePreviewCheck(owner, { ...input, revision: 2 });
    const removed = await checks();
    await repo.removePreviewCheck(owner, { ...input, revision: 2 });
    expect(await checks()).toEqual(removed);
    expect(removed[0]).toMatchObject({ active: false, revision: 3 });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check).toMatchObject({ active: false, current: false, revision: 3 });
  });
  it("remover e recriar preserva revisão monotônica e recusa a aba anterior sem colisão ABA", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    await repo.removePreviewCheck(owner, { ...input, revision: 1 });
    expect((await checks())[0]).toMatchObject({ active: false, revision: 2 });
    await repo.setPreviewCheck(owner, { ...input, revision: 2, totalCents: 14500n });
    expect((await checks())[0]).toMatchObject({ active: true, revision: 3, total_cents: "14500" });
    await expect(repo.removePreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    await expect(repo.setPreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check).toMatchObject({ current: true, totalCents: 14500n, revision: 3 });
  });
  it("uma lease de escrita da planilha impede salvar ou remover a conferência enquanto o alvo está em envio", async () => {
    const { input } = await setup();
    const sheet = (await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_version,lease_until) VALUES($1,'preview-check-fictitious-sheet',2027,1,'Plano fictício','Planejamento fictício',1,clock_timestamp()+interval '180 seconds') RETURNING id", [owner.ownerId])).rows[0].id;
    await expect(repo.setPreviewCheck(owner, input)).rejects.toMatchObject({ code: "sheet_sync_busy" });
    expect(await checks()).toEqual([]);
    await pool.query("UPDATE sheet_sources SET lease_until=null WHERE owner_id=$1 AND id=$2", [owner.ownerId, sheet]);
    await repo.setPreviewCheck(owner, input);
    await pool.query("UPDATE sheet_sources SET lease_until=clock_timestamp()+interval '180 seconds' WHERE owner_id=$1 AND id=$2", [owner.ownerId, sheet]);
    await expect(repo.removePreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "sheet_sync_busy" });
    expect((await checks())[0]).toMatchObject({ active: true, revision: 1 });
  });
  it("concorrência entre confirmações distintas só aceita uma revisão inicial", async () => {
    const { input } = await setup();
    const results = await Promise.allSettled([12000n, 14000n].map(totalCents => repo.setPreviewCheck(owner, { ...input, totalCents })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")[0]).toMatchObject({ reason: { code: "bank_preview_check_stale" } });
    const rows = await checks(); expect(rows).toHaveLength(1); expect(rows[0].revision).toBe(1);
  });
  it("concorrência da mesma operação preserva um único registro", async () => {
    const { input } = await setup();
    await Promise.all([repo.setPreviewCheck(owner, input), repo.setPreviewCheck(owner, input)]);
    expect(await checks()).toHaveLength(1); expect((await checks())[0].revision).toBe(1);
  });
  it("não confirma durante uma coleta em andamento", async () => {
    const { source, input } = await setup();
    const fence = await repo.acquire(owner, source.id);
    await expect(repo.setPreviewCheck(owner, input)).rejects.toMatchObject({ code: "bank_sync_busy" });
    expect(await checks()).toEqual([]);
    await repo.complete(owner, fence, { statements: [], openPreviews: [preview()], transactionBillLinks: [] });
  });
  it("falha da fonte preserva a confirmação, mas ela deixa de ser atual", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    const fence = await repo.acquire(owner, source.id);
    await repo.finishFailure(owner, fence, "pluggy_unavailable");
    await expect(repo.setPreviewCheck(owner, { ...input, totalCents: 15000n, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check).toMatchObject({ totalCents: 13345n, current: false });
    expect(await checks()).toHaveLength(1);
  });
  it("ausência da prévia na coleta atual não autoriza confirmar o histórico", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    await save(source.id, { openPreviews: [] });
    await expect(repo.setPreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.current).toBe(false);
  });
  it.each(["amount", "membership"] as const)("mudança de %s invalida a base e exige nova conferência explícita", async change => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    const changed = preview(change === "amount" ? { totalCents: 12445n, reportedTotal: "124.45" } : { transactionIds: [transactions[0]!, randomUUID()] });
    const fence = await save(source.id, { openPreviews: [changed] });
    await expect(repo.setPreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.current).toBe(false);
    await repo.setPreviewCheck(owner, { ...input, expectedVersion: fence.version, expectedFingerprint: previewCheckFingerprint(changed), revision: 1 });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check).toMatchObject({ current: true, revision: 2 });
  });
  it("nova versão com os mesmos membros e valor mantém a conferência, inclusive com IDs reordenados", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    const before = await checks();
    await save(source.id, { openPreviews: [preview({ transactionIds: [...transactions].reverse(), accountLabel: "Nome atualizado fictício" })] });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.current).toBe(true);
    await repo.setPreviewCheck(owner, input);
    expect(await checks()).toEqual(before);
  });
  it("quando a API alcança o valor conferido preserva a origem sem fabricar um pagamento", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    await save(source.id, { openPreviews: [preview({ totalCents: input.totalCents, reportedTotal: "133.45" })] });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]).toMatchObject({ totalCents: 13345n,
      check: { totalCents: 13345n, current: false, matchedByApi: true } });
    for (const table of ["bill_payments", "card_invoice_payments", "card_invoices"]) expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(0);
  });
  it("uma Bill que resolve a prévia impede outra conferência manual dessa prévia", async () => {
    const { source, input } = await setup();
    await repo.setPreviewCheck(owner, input);
    const official = statement({ accountId });
    await save(source.id, { openPreviews: [], statements: [official],
      transactionBillLinks: transactions.map(transactionId => ({ transactionId, accountId, billId: official.billId })) });
    await expect(repo.setPreviewCheck(owner, { ...input, revision: 1 })).rejects.toMatchObject({ code: "bank_open_preview_missing" });
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.current).toBe(false);
  });
  it("recusa versão futura, datas futuras e valores fora dos limites sem gravação parcial", async () => {
    const { input } = await setup();
    await expect(repo.setPreviewCheck(owner, { ...input, expectedVersion: 999 })).rejects.toMatchObject({ code: "bank_preview_check_stale" });
    const next = new Date(`${checkedOn}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    for (const changes of [{ totalCents: -1n }, { totalCents: MAX_CENTS + 1n }, { expectedFingerprint: "invalid" },
      { expectedVersion: 0 }, { revision: -1 }, { checkedOn: next.toISOString().slice(0, 10) }]) {
      await expect(repo.setPreviewCheck(owner, { ...input, ...changes })).rejects.toMatchObject({ code: "bank_preview_check_invalid" });
    }
    expect(await checks()).toEqual([]);
  });
  it("preserva centavos exatos acima de 2^53", async () => {
    const { source, input } = await setup();
    const totalCents = 9007199254740993n;
    await repo.setPreviewCheck(owner, { ...input, totalCents });
    expect((await checks())[0].total_cents).toBe(totalCents.toString());
    expect((await repo.listOpenPreviews(owner, source.id, periodKey))[0]?.check?.totalCents).toBe(totalCents);
  });
});
