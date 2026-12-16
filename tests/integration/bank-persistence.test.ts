import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankOpenPreview, BankSnapshot, BankStatement, EnsureBankSourceInput } from "@/modules/banking/application/bank-repository";
import { PgBankRepository } from "@/modules/banking/infrastructure/pg-bank-repository";
import { PgInstallmentsRepository } from "@/modules/installments/infrastructure/pg-installments-repository";
import { parseBankPurchase } from "@/modules/banking/domain/bank-purchase";
import { createDatabase } from "@/server/db/client";
import { MAX_CENTS } from "@/shared/money/money";

const ownerA = { ownerId: "bank-proprietario-ficticio-a" };
const ownerB = { ownerId: "bank-proprietario-ficticio-b" };
const sourceInput: EnsureBankSourceInput = { institution: "nubank", itemId: "10000000-0000-4000-8000-000000000001" };
const schema = `bank_test_${randomUUID().replaceAll("-", "")}`;
const migrationOptions = { migrationsFolder: "drizzle", migrationsSchema: schema };
let controlPool: Pool | undefined;
let pool: Pool;
let database: ReturnType<typeof createDatabase>;
let repository: PgBankRepository;

function statement(changes: Partial<BankStatement> = {}): BankStatement {
  const cents = changes.totalCents ?? 12_345n;
  const magnitude = cents < 0n ? -cents : cents;
  const reportedTotal = `${cents < 0n ? "-" : ""}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, "0")}`;
  return {
    accountId: "20000000-0000-4000-8000-000000000001",
    billId: "30000000-0000-4000-8000-000000000001",
    accountLabel: "Cartão fictício", totalCents: cents, reportedTotal, roundedToCents: false, currency: "BRL",
    dueDate: "2027-01-10", closingDate: "2027-01-02", ...changes,
  };
}

function preview(changes: Partial<BankOpenPreview> = {}): BankOpenPreview {
  return {
    accountId: statement().accountId, accountLabel: "Cartão fictício", periodKey: "2027-01",
    totalCents: 12345n, reportedTotal: "123.4501", roundedToCents: true,
    transactionIds: ["40000000-0000-4000-8000-000000000001"], excludedPaymentCount: 1, ...changes,
  };
}

function snapshot(changes: Partial<BankSnapshot> = {}): BankSnapshot {
  return { statements: [], openPreviews: [], transactionBillLinks: [], ...changes };
}

async function saveSnapshot(sourceId: string, input: BankSnapshot) {
  const fence = await repository.acquire(ownerA, sourceId);
  await repository.complete(ownerA, fence, input);
  return fence;
}

async function cancelledAnchor(sourceId: string, accountId: string, transactionId: string, context = ownerA) {
  const card = await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão fictício',$2,$3) ON CONFLICT(owner_id,source_id,account_id) DO UPDATE SET name=excluded.name RETURNING id", [context.ownerId, sourceId, accountId]);
  const result = await pool.query(`INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,active)
    VALUES($1,$2,$3,'{"active":false}','Compra fictícia cancelada','outros','2027-01-01',1,3,8008,$4,$5,$6,false) RETURNING id`,
  [context.ownerId, card.rows[0].id, randomUUID(), sourceId, accountId, transactionId]);
  return result.rows[0].id as string;
}

function pendingPreviewPurchase(transactionId: string, accountId = preview().accountId, amount = "80.08") {
  return parseBankPurchase({ id: transactionId, accountId, description: "Compra fictícia", amount, type: "DEBIT", status: "PENDING",
    currencyCode: "BRL", date: "2027-01-05", creditCardMetadata: { billForecastDate: "2027-01", installmentNumber: 1, totalInstallments: 3 } }, accountId);
}

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Defina TEST_DATABASE_URL para um PostgreSQL dedicado com dados fictícios.");
  controlPool = new Pool({ connectionString });
  await controlPool.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, migrationOptions);
  repository = new PgBankRepository(database);
});

beforeEach(async () => {
  await pool.query("TRUNCATE card_payment_signals,card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,expense_month_coverage,expense_budget_targets,bill_expense_details,manual_purchases,purchase_adjustments,bank_purchase_observations,card_invoice_bill_links, card_invoice_payments, card_invoices, card_month_coverage, payment_cards, bank_open_previews, bank_statement_observations, bank_sources, bill_payments, bills, bill_categories, budget_incomes");
});

afterAll(async () => {
  await pool?.end();
  if (controlPool) {
    try { await controlPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await controlPool.end(); }
  }
});

async function synchronized(statements = [statement()]) {
  const source = await repository.ensureSource(ownerA, sourceInput);
  const fence = await repository.acquire(ownerA, source.id);
  await repository.complete(ownerA, fence, statements);
  return { source, fence };
}

describe("persistência de observações bancárias no PostgreSQL", () => {
  it("retira só a referência cancelada do parcial lido, preserva raw/Bill e restaura ao reativar", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const cancelled = randomUUID(), kept = randomUUID();
    const original = preview({ totalCents: 20013n, reportedTotal: "200.13", roundedToCents: false, transactionIds: [cancelled, kept] });
    const input = snapshot({ statements: [statement()], openPreviews: [original], purchases: [pendingPreviewPurchase(cancelled), pendingPreviewPurchase(kept, original.accountId, "120.05")] });
    await saveSnapshot(source.id, input);
    const planId = await cancelledAnchor(source.id, original.accountId, cancelled);
    const raw = async () => (await pool.query("SELECT * FROM bank_open_previews WHERE owner_id=$1 AND source_id=$2", [ownerA.ownerId, source.id])).rows;
    const rawBefore = await raw(), billsBefore = await repository.listStatements(ownerA, source.id);
    const read = () => repository.listOpenPreviews(ownerA, source.id, "2027-01");
    expect((await read())[0]).toMatchObject({ totalCents: 12005n, reportedTotal: "120.05", transactionIds: [kept], excludedCancelledCount: 1, originalTotalCents: 20013n });
    expect(await read()).toEqual(await read());
    expect(await raw()).toEqual(rawBefore);
    expect(await repository.listStatements(ownerA, source.id)).toEqual(billsBefore);
    await saveSnapshot(source.id, input);
    expect((await read())[0]).toMatchObject({ totalCents: 12005n, excludedCancelledCount: 1 });
    expect((await pool.query("SELECT active FROM installment_plans WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, planId])).rows[0].active).toBe(false);
    await pool.query("UPDATE bank_purchase_observations SET status='POSTED' WHERE owner_id=$1 AND transaction_id=$2", [ownerA.ownerId, cancelled]);
    await new PgInstallmentsRepository(database, [source.id], () => new Date("2027-02-01T12:00:00Z"))
      .setActive(ownerA, { id: planId, revision: 1, active: true });
    expect((await read())[0]).toMatchObject({ totalCents: 20013n, transactionIds: [cancelled, kept] });
    expect((await read())[0]).not.toHaveProperty("excludedCancelledCount");
  });

  it("mantém precisão de meio centavo e permite parcial zero sem alterar a observação", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const cancelled = randomUUID(), kept = randomUUID();
    const original = preview({ totalCents: 1n, reportedTotal: "0.01", roundedToCents: false, transactionIds: [cancelled, kept] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(cancelled, original.accountId, "0.005"), pendingPreviewPurchase(kept, original.accountId, "0.005")] }));
    await cancelledAnchor(source.id, original.accountId, cancelled);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ totalCents: 1n, reportedTotal: "0.005", roundedToCents: true, excludedCancelledCount: 1 });
    await cancelledAnchor(source.id, original.accountId, kept);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ totalCents: 0n, reportedTotal: "0", transactionIds: [], excludedCancelledCount: 2 });
    expect((await pool.query("SELECT reported_total,transaction_ids FROM bank_open_previews WHERE owner_id=$1", [ownerA.ownerId])).rows[0])
      .toEqual({ reported_total: "0.01", transaction_ids: [cancelled, kept] });
  });

  it("preserva o parcial e pede revisão se a observação cancelada vier de outro snapshot", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const cancelled = randomUUID();
    const original = preview({ totalCents: 8008n, reportedTotal: "80.08", roundedToCents: false, transactionIds: [cancelled] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(cancelled)] }));
    await cancelledAnchor(source.id, original.accountId, cancelled);
    await saveSnapshot(source.id, snapshot({ purchases: [pendingPreviewPurchase(cancelled, original.accountId, "90.00")] }));
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ ...original, cancelledAdjustmentNeedsReview: true });
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
  });

  it("uma pausa legada sem confirmação de retirada não reduz o parcial bancário", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput), transactionId = randomUUID();
    const original = preview({ totalCents: 8008n, reportedTotal: "80.08", roundedToCents: false, transactionIds: [transactionId] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(transactionId)] }));
    const planId = await cancelledAnchor(source.id, original.accountId, transactionId);
    await pool.query("UPDATE installment_plans SET creation_payload='{}' WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, planId]);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject(original);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
    await pool.query("UPDATE installment_plans SET creation_payload=$3::jsonb WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, planId, JSON.stringify({ active: "false" })]);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
    await pool.query("UPDATE installment_plans SET creation_payload=$3::jsonb WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, planId, JSON.stringify({ previewWithdrawal: true })]);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ totalCents: 0n, excludedCancelledCount: 1 });
    await pool.query("UPDATE installment_plans SET creation_payload=$3::jsonb WHERE owner_id=$1 AND id=$2", [ownerA.ownerId, planId, JSON.stringify({ active: false, previewWithdrawal: false })]);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject(original);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
  });

  it("não desconta outra vez uma compra quando a prévia já contém crédito ou estorno", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const cancelled = randomUUID(), refundId = randomUUID(), kept = randomUUID();
    const original = preview({ totalCents: 12005n, reportedTotal: "120.05", roundedToCents: false, transactionIds: [cancelled, refundId, kept] });
    const refund = parseBankPurchase({ id: refundId, accountId: original.accountId, description: "Estorno fictício", amount: "-80.08", type: "CREDIT", status: "PENDING",
      currencyCode: "BRL", operationType: "ESTORNO", date: "2027-01-05", creditCardMetadata: { billForecastDate: "2027-01" } }, original.accountId);
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(cancelled), refund, pendingPreviewPurchase(kept, original.accountId, "120.05")] }));
    await cancelledAnchor(source.id, original.accountId, cancelled);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ ...original, cancelledAdjustmentNeedsReview: true });
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
    expect((await pool.query("SELECT reported_total,transaction_ids FROM bank_open_previews WHERE owner_id=$1", [ownerA.ownerId])).rows[0])
      .toEqual({ reported_total: "120.05", transaction_ids: original.transactionIds });
  });

  it("não ajusta parcial cuja composição contém um ID sem observação confiável", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput), cancelled = randomUUID(), unknown = randomUUID();
    const original = preview({ totalCents: 20013n, reportedTotal: "200.13", roundedToCents: false, transactionIds: [cancelled, unknown] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(cancelled)] }));
    await cancelledAnchor(source.id, original.accountId, cancelled);
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({ ...original, cancelledAdjustmentNeedsReview: true });
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).not.toHaveProperty("excludedCancelledCount");
  });

  it("não usa cancelamentos de outro proprietário, fonte ou conta nem planos manuais sem identidade", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput), otherSource = await repository.ensureSource(ownerA, { institution: "mercado-pago", itemId: randomUUID() });
    const transactionId = randomUUID(), otherAccount = randomUUID();
    const original = preview({ totalCents: 8008n, reportedTotal: "80.08", roundedToCents: false, transactionIds: [transactionId] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original], purchases: [pendingPreviewPurchase(transactionId)] }));
    const before = await repository.listOpenPreviews(ownerA, source.id);
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id) VALUES($1,$2,'nubank',$3)", [ownerB.ownerId, source.id, randomUUID()]);
    for (const [context, sourceId, accountId] of [[ownerB, source.id, original.accountId], [ownerA, otherSource.id, original.accountId], [ownerA, source.id, otherAccount]] as const) {
      await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,observed_at,observed_version)
        VALUES($1,$2,$3,$4,'Compra fictícia',8008,'80.08','BRL','PENDING','purchase',now(),1)`, [context.ownerId, sourceId, accountId, transactionId]);
      await cancelledAnchor(sourceId, accountId, transactionId, context);
    }
    const card = await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão manual fictício') RETURNING id", [ownerA.ownerId]);
    await pool.query(`INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,active)
      VALUES($1,$2,$3,'{}','Compra fictícia','outros','2027-01-01',1,3,8008,false)`, [ownerA.ownerId, card.rows[0].id, randomUUID()]);
    expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual(before);
    expect(await repository.listOpenPreviews(ownerB, source.id)).toEqual([]);
  });

  it("migra banco vazio e reaplica preservando fontes e observações", async () => {
    const { source } = await synchronized();
    const previousSource = await repository.getSource(ownerA, source.id);
    const previous = await repository.listStatements(ownerA, source.id);
    await migrate(database, migrationOptions);
    expect(await repository.getSource(ownerA, source.id)).toEqual(previousSource);
    expect(await repository.listStatements(ownerA, source.id)).toEqual(previous);
    expect((await pool.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows).toEqual([{ total: currentMigrationCount }]);
    const constraint = await pool.query("SELECT confrelid::regclass::text AS target FROM pg_constraint WHERE conrelid='bank_statement_observations'::regclass AND contype='f'");
    expect(constraint.rows).toEqual([{ target: "bank_sources" }]);
  });

  it("cria fonte uma vez em concorrência e rejeita trocar instituição ou item", async () => {
    const [first, second] = await Promise.all([
      repository.ensureSource(ownerA, sourceInput), repository.ensureSource(ownerA, sourceInput),
    ]);
    expect(first.id).toBe(second.id);
    expect(first).toMatchObject({ lastCompletedVersion: 0, lastSuccessfulSync: null, lastAttempt: null, lastError: null });
    expect(await repository.listSources(ownerA)).toHaveLength(1);
    await expect(repository.ensureSource(ownerA, { ...sourceInput, itemId: randomUUID() }))
      .rejects.toMatchObject({ code: "bank_source_config_conflict" });
    await expect(repository.ensureSource(ownerA, { ...sourceInput, institution: "mercado-pago" }))
      .rejects.toMatchObject({ code: "bank_source_config_conflict" });
    const other = await repository.ensureSource(ownerA, { institution: "mercado-pago", itemId: randomUUID() });
    expect(other.id).not.toBe(first.id);
    await expect(repository.ensureSource(ownerA, { ...sourceInput, itemId: other.itemId }))
      .rejects.toMatchObject({ code: "bank_source_config_conflict" });
    expect(await repository.listSources(ownerA)).toHaveLength(2);
  });

  it("consulta fonte existente com um SELECT e retorna o estado atual sem registrar novamente", async () => {
    const { source } = await synchronized();
    const successful = await repository.getSource(ownerA, source.id);
    expect(successful).toMatchObject({ lastSuccessfulSync: expect.any(Date), lastAttempt: expect.any(Date), lastCompletedVersion: 1, lastError: null });
    const queries = vi.spyOn(Client.prototype, "query");
    const pooledQueries = vi.spyOn(pool, "query");
    const expectSingleRead = () => {
      expect(queries).toHaveBeenCalledTimes(1);
      expect(pooledQueries).toHaveBeenCalledTimes(1);
      const query = queries.mock.calls[0]?.[0] as unknown;
      const text = typeof query === "string" ? query : (query as { text: string }).text;
      expect(text).toMatch(/^select\b/iu);
    };
    try {
      expect(await repository.ensureSource(ownerA, sourceInput)).toEqual(successful);
      expectSingleRead();

      const fence = await repository.acquire(ownerA, source.id);
      await repository.finishFailure(ownerA, fence, "bank_provider_unavailable");
      const failed = await repository.getSource(ownerA, source.id);
      queries.mockClear();
      pooledQueries.mockClear();
      expect(await repository.ensureSource(ownerA, sourceInput)).toEqual(failed);
      expectSingleRead();
      expect(failed).toMatchObject({ id: source.id, lastError: "bank_provider_unavailable", lastSuccessfulSync: successful!.lastSuccessfulSync, lastCompletedVersion: 1 });
    } finally {
      pooledQueries.mockRestore();
      queries.mockRestore();
    }
  });

  it("isola fontes, leitura, leases e gravação por proprietário", async () => {
    const { source } = await synchronized();
    const sourceB = await repository.ensureSource(ownerB, sourceInput);
    expect(sourceB.id).not.toBe(source.id);
    expect(await repository.getSource(ownerB, source.id)).toBeNull();
    expect(await repository.listStatements(ownerB, source.id)).toEqual([]);
    expect(await repository.listSources(ownerB)).toEqual([sourceB]);
    await expect(repository.acquire(ownerB, source.id)).rejects.toMatchObject({ code: "bank_source_not_found" });
    const fence = await repository.acquire(ownerA, source.id);
    await expect(repository.renew(ownerB, fence)).rejects.toMatchObject({ code: "bank_fence_expired" });
    await expect(repository.complete(ownerB, fence, [statement({ totalCents: 99n })])).rejects.toMatchObject({ code: "bank_fence_expired" });
    await expect(repository.finishFailure(ownerB, fence, "bank_provider_unavailable")).rejects.toMatchObject({ code: "bank_fence_expired" });
    expect((await repository.listStatements(ownerA, source.id))[0]?.totalCents).toBe(12_345n);
  });

  it("permite apenas um lease concorrente e renova sem mudar a geração", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const results = await Promise.allSettled([
      repository.acquire(ownerA, source.id), repository.acquire(ownerA, source.id),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "bank_sync_busy" }) }));
    const winner = results.find(result => result.status === "fulfilled");
    if (!winner || winner.status !== "fulfilled") throw new Error("Lease fictício ausente.");
    expect(winner.value.version).toBe(1);
    await pool.query("UPDATE bank_sources SET lease_until=clock_timestamp()+interval '5 seconds' WHERE id=$1", [source.id]);
    await repository.renew(ownerA, winner.value);
    expect((await pool.query("SELECT lease_until>clock_timestamp()+interval '170 seconds' AS renewed FROM bank_sources WHERE id=$1", [source.id])).rows).toEqual([{ renewed: true }]);
    expect((await repository.getSource(ownerA, source.id))?.lastAttempt).toBeInstanceOf(Date);
    await repository.complete(ownerA, winner.value, []);
  });

  it("lease expirado e geração substituída impedem renovação, conclusão e falha tardias", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const expired = await repository.acquire(ownerA, source.id);
    await pool.query("UPDATE bank_sources SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [source.id]);
    await expect(repository.renew(ownerA, expired)).rejects.toMatchObject({ code: "bank_fence_expired" });
    await expect(repository.complete(ownerA, expired, [statement()])).rejects.toMatchObject({ code: "bank_fence_expired" });
    const current = await repository.acquire(ownerA, source.id);
    expect(current.version).toBe(expired.version + 1);
    await expect(repository.finishFailure(ownerA, expired, "bank_provider_unavailable")).rejects.toMatchObject({ code: "bank_fence_expired" });
    await expect(repository.complete(ownerA, expired, [statement()])).rejects.toMatchObject({ code: "bank_fence_expired" });
    await repository.complete(ownerA, current, [statement()]);
    expect((await repository.listStatements(ownerA, source.id))[0]?.observedVersion).toBe(current.version);
  });

  it("repetição faz upsert, atualiza versão e preserva faturas ausentes", async () => {
    const second = statement({ billId: randomUUID(), dueDate: "2027-02-10", closingDate: null, totalCents: -1n });
    const { source, fence: firstFence } = await synchronized([statement(), second]);
    const previous = await repository.listStatements(ownerA, source.id);
    const fence = await repository.acquire(ownerA, source.id);
    await repository.complete(ownerA, fence, [statement({ totalCents: 54_321n, reportedTotal: "543.21001", roundedToCents: true, accountLabel: "Nome fictício atualizado" })]);
    const current = await repository.listStatements(ownerA, source.id);
    expect(current).toHaveLength(2);
    expect(current.find(row => row.billId === second.billId)).toEqual(previous.find(row => row.billId === second.billId));
    expect(current.find(row => row.billId === statement().billId)).toMatchObject({ totalCents: 54_321n, reportedTotal: "543.21001", roundedToCents: true, observedVersion: fence.version, accountLabel: "Nome fictício atualizado" });
    expect(fence.version).toBeGreaterThan(firstFence.version);
    expect(await repository.getSource(ownerA, source.id)).toMatchObject({ lastCompletedVersion: fence.version, lastError: null, lastSuccessfulSync: expect.any(Date) });
    const emptyFence = await repository.acquire(ownerA, source.id);
    await repository.complete(ownerA, emptyFence, []);
    expect(await repository.listStatements(ownerA, source.id)).toEqual(current);
    expect((await repository.getSource(ownerA, source.id))?.lastCompletedVersion).toBe(emptyFence.version);
  });

  it("conclusões concorrentes da mesma geração só podem confirmar uma vez", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const fence = await repository.acquire(ownerA, source.id);
    const results = await Promise.allSettled([
      repository.complete(ownerA, fence, [statement({ totalCents: 1n })]),
      repository.complete(ownerA, fence, [statement({ totalCents: 2n })]),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "bank_fence_expired" }) }));
    expect(await repository.listStatements(ownerA, source.id)).toHaveLength(1);
    expect([1n, 2n]).toContain((await repository.listStatements(ownerA, source.id))[0]?.totalCents);
  });

  it("falha preserva última conclusão, libera lease e aceita somente código seguro", async () => {
    const { source } = await synchronized();
    const before = await repository.getSource(ownerA, source.id);
    const statements = await repository.listStatements(ownerA, source.id);
    const fence = await repository.acquire(ownerA, source.id);
    await expect(repository.finishFailure(ownerA, fence, "Mensagem privada https://example.test/token"))
      .rejects.toMatchObject({ code: "bank_invalid_error_code" });
    await repository.finishFailure(ownerA, fence, "bank_provider_unavailable");
    const after = await repository.getSource(ownerA, source.id);
    expect(after).toMatchObject({ lastSuccessfulSync: before?.lastSuccessfulSync, lastCompletedVersion: before?.lastCompletedVersion, lastError: "bank_provider_unavailable" });
    expect(await repository.listStatements(ownerA, source.id)).toEqual(statements);
    expect((await repository.acquire(ownerA, source.id)).version).toBeGreaterThan(fence.version);
  });

  it("filtra pelo vencimento e ordena datas decrescentes preservando o fechamento oficial", async () => {
    const { source } = await synchronized([
      statement({ dueDate: "2027-01-10", closingDate: "2027-01-12" }),
      statement({ billId: randomUUID(), dueDate: "2027-01-20", closingDate: null }),
      statement({ billId: randomUUID(), dueDate: "2027-02-01", closingDate: "2027-01-25" }),
    ]);
    expect((await repository.listStatements(ownerA, source.id)).map(row => row.dueDate)).toEqual(["2027-02-01", "2027-01-20", "2027-01-10"]);
    const january = await repository.listStatements(ownerA, source.id, "2027-01");
    expect(january.map(row => row.dueDate)).toEqual(["2027-01-20", "2027-01-10"]);
    expect(january[1]?.closingDate).toBe("2027-01-12");
    expect(await repository.listStatements(ownerA, source.id, "2027-03")).toEqual([]);
    await expect(repository.listStatements(ownerA, source.id, "2027-13")).rejects.toMatchObject({ code: "invalid_month" });
  });

  it("preserva centavos assinados exatos nos dois limites do PostgreSQL", async () => {
    const { source } = await synchronized([
      statement({ totalCents: MAX_CENTS }),
      statement({ billId: randomUUID(), totalCents: -MAX_CENTS - 1n }),
      statement({ billId: randomUUID(), totalCents: 9_007_199_254_740_993n }),
    ]);
    expect((await repository.listStatements(ownerA, source.id)).map(row => row.totalCents))
      .toEqual(expect.arrayContaining([MAX_CENTS, -MAX_CENTS - 1n, 9_007_199_254_740_993n]));
    const fence = await repository.acquire(ownerA, source.id);
    for (const totalCents of [MAX_CENTS + 1n, -MAX_CENTS - 2n]) {
      await expect(repository.complete(ownerA, fence, [statement({ totalCents })])).rejects.toMatchObject({ code: "bank_invalid_statements" });
    }
  });

  it("preserva o decimal original e o indicador de arredondamento acima de 2^53", async () => {
    const original = statement({ totalCents: 9_007_199_254_740_993n, reportedTotal: "90071992547409.9301", roundedToCents: true });
    const { source } = await synchronized([original]);
    const [stored] = await repository.listStatements(ownerA, source.id);
    expect(stored).toMatchObject(original);
    const fence = await repository.acquire(ownerA, source.id);
    const replaced = { ...original, reportedTotal: "9.007199254740993e13", roundedToCents: false };
    await repository.complete(ownerA, fence, [replaced]);
    expect(await repository.listStatements(ownerA, source.id)).toEqual([
      expect.objectContaining({ ...replaced, observedVersion: fence.version }),
    ]);
  });

  it("preserva pagamentos oficiais como centavos exatos e isola os mesmos IDs por proprietário", async () => {
    const payments = [{ id: "official-payment-fixture-1", amountCents: 9_007_199_254_740_993n, paidOn: "2027-01-09" },
      { id: "official-payment-fixture-2", amountCents: 1234n, paidOn: "2027-01-10" }];
    const { source } = await synchronized([statement({ payments })]);
    expect((await repository.listStatements(ownerA, source.id))[0]?.payments).toEqual(payments);
    expect((await pool.query("SELECT payments FROM bank_statement_observations WHERE owner_id=$1 AND source_id=$2", [ownerA.ownerId, source.id])).rows)
      .toEqual([{ payments: payments.map(payment => ({ ...payment, amountCents: payment.amountCents.toString() })) }]);
    expect(await repository.listStatements(ownerB, source.id)).toEqual([]);
    const sourceB = await repository.ensureSource(ownerB, sourceInput);
    const fenceB = await repository.acquire(ownerB, sourceB.id);
    await repository.complete(ownerB, fenceB, [statement({ payments: [{ ...payments[0]!, amountCents: 99n }] })]);
    expect((await repository.listStatements(ownerB, sourceB.id))[0]?.payments).toEqual([{ ...payments[0], amountCents: 99n }]);
    expect((await repository.listStatements(ownerA, source.id))[0]?.payments).toEqual(payments);
  });

  it("repetição atualiza a mesma observação e preserva a distinção entre pagamentos ausentes e vazios", async () => {
    const payments = [{ id: "official-payment-fixture-1", amountCents: 1234n, paidOn: "2027-01-09" }];
    const { source } = await synchronized([statement({ payments })]);
    let fence = await repository.acquire(ownerA, source.id);
    await repository.complete(ownerA, fence, [statement({ payments })]);
    expect(await repository.listStatements(ownerA, source.id)).toHaveLength(1);
    expect((await repository.listStatements(ownerA, source.id))[0]?.payments).toEqual(payments);
    for (const replacement of [[], null, payments, undefined] as const) {
      fence = await repository.acquire(ownerA, source.id);
      await repository.complete(ownerA, fence, [statement({ payments: replacement === undefined || replacement === null ? replacement : [...replacement] })]);
      expect((await repository.listStatements(ownerA, source.id))[0]?.payments).toEqual(replacement ?? null);
    }
    expect((await pool.query("SELECT payments IS NULL AS absent FROM bank_statement_observations WHERE owner_id=$1 AND source_id=$2", [ownerA.ownerId, source.id])).rows)
      .toEqual([{ absent: true }]);
  });

  it("rejeita pagamentos inválidos na fronteira do snapshot sem sobrescrever a observação válida", async () => {
    const payments = [{ id: "official-payment-fixture-1", amountCents: 1234n, paidOn: "2027-01-09" }];
    const { source } = await synchronized([statement({ payments })]);
    const before = await repository.listStatements(ownerA, source.id);
    const fence = await repository.acquire(ownerA, source.id);
    const invalidPayments = [
      [payments[0], payments[0]], [{ ...payments[0], amountCents: 12.34 }], [{ ...payments[0], amountCents: -1n }],
      [{ ...payments[0], amountCents: MAX_CENTS + 1n }], [{ ...payments[0], paidOn: "2027-02-29" }],
      [{ ...payments[0], id: "payment\nprivate" }], Array.from({ length: 1001 }, (_, index) => ({ ...payments[0], id: `payment-${index}` })),
    ];
    for (const invalid of invalidPayments) await expect(repository.complete(ownerA, fence, [statement({ payments: invalid as BankStatement["payments"] })]))
      .rejects.toMatchObject({ code: "bank_statement_invalid_payments" });
    expect(await repository.listStatements(ownerA, source.id)).toEqual(before);
  });

  it("reverte todas as observações e o sucesso quando qualquer linha falha no banco", async () => {
    const { source } = await synchronized();
    const previous = await repository.listStatements(ownerA, source.id);
    const before = await repository.getSource(ownerA, source.id);
    const fence = await repository.acquire(ownerA, source.id);
    await pool.query("ALTER TABLE bank_statement_observations ADD CONSTRAINT fixture_reject_label CHECK (account_label <> 'Falha fictícia')");
    try {
      await expect(repository.complete(ownerA, fence, [
        statement({ totalCents: 55n }), statement({ billId: randomUUID(), accountLabel: "Falha fictícia" }),
      ])).rejects.toThrow();
      expect(await repository.listStatements(ownerA, source.id)).toEqual(previous);
      const after = await repository.getSource(ownerA, source.id);
      expect(after?.lastSuccessfulSync).toEqual(before?.lastSuccessfulSync);
      expect(after?.lastCompletedVersion).toBe(before?.lastCompletedVersion);
      await repository.renew(ownerA, fence);
    } finally { await pool.query("ALTER TABLE bank_statement_observations DROP CONSTRAINT fixture_reject_label"); }
  });

  it("limita lote, rejeita duplicatas de UUID normalizado e datas ou metadados inválidos antes de persistir", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const fence = await repository.acquire(ownerA, source.id);
    await expect(repository.complete(ownerA, fence, Array.from({ length: 1001 }, () => statement())))
      .rejects.toMatchObject({ code: "bank_invalid_statements" });
    const duplicate = statement({ billId: "abcdef00-0000-4000-8000-000000000001" });
    await expect(repository.complete(ownerA, fence, [duplicate, { ...duplicate, billId: duplicate.billId.toUpperCase() }]))
      .rejects.toMatchObject({ code: "bank_invalid_statements" });
    for (const invalid of [statement({ accountId: "inválido" }), statement({ accountLabel: " " }), statement({ accountLabel: "Label\nprivado" }), statement({ reportedTotal: "" }), statement({ reportedTotal: "1".repeat(513) }), statement({ reportedTotal: "NaN" })]) {
      await expect(repository.complete(ownerA, fence, [invalid])).rejects.toMatchObject({ code: "bank_invalid_statements" });
    }
    await expect(repository.complete(ownerA, fence, [statement({ dueDate: "2027-02-29" })])).rejects.toMatchObject({ code: "invalid_date" });
    expect(await repository.listStatements(ownerA, source.id)).toEqual([]);
    expect((await repository.getSource(ownerA, source.id))?.lastCompletedVersion).toBe(0);
  });

  it("aceita lote no limite e limita a leitura às mil observações mais recentes", async () => {
    const batch = Array.from({ length: 1000 }, () => statement({ billId: randomUUID() }));
    const { source } = await synchronized(batch);
    expect(await repository.listStatements(ownerA, source.id)).toHaveLength(1000);
    const fence = await repository.acquire(ownerA, source.id);
    const newest = statement({ billId: randomUUID(), dueDate: "2027-02-10" });
    await repository.complete(ownerA, fence, [newest]);
    const listed = await repository.listStatements(ownerA, source.id);
    expect(listed).toHaveLength(1000);
    expect(listed[0]).toMatchObject({ billId: newest.billId, dueDate: newest.dueDate });
    expect((await pool.query("SELECT count(*) AS total FROM bank_statement_observations")).rows).toEqual([{ total: "1001" }]);
  });

  it("FK e checks impedem proprietário cruzado, moeda divergente, data infinita e versão inválida", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const insert = "INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version) VALUES($1,$2,$3,$4,'Cartão fictício',$5,$9,false,$6,$7,NULL,clock_timestamp(),$8)";
    const values = [ownerA.ownerId, source.id, statement().accountId, statement().billId, "-123", "BRL", "2027-01-10", 1, "-1.23"];
    await expect(pool.query(insert, [ownerB.ownerId, ...values.slice(1)])).rejects.toMatchObject({ code: "23503" });
    for (const [index, value] of [[5, "USD"], [6, "infinity"], [7, 0], [4, "9223372036854775808"], [8, "NaN"], [8, ""], [8, "1".repeat(513)]] as const) {
      const changed = [...values]; changed[index] = value;
      await expect(pool.query(insert, changed)).rejects.toThrow();
    }
    expect(await repository.listStatements(ownerA, source.id)).toEqual([]);
  });

  it("sincronização bancária não altera receitas, contas nem pagamentos manuais", async () => {
    await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [ownerA.ownerId]);
    const bill = await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Conta fictícia','outros',12345,'2027-01-10') RETURNING id", [ownerA.ownerId]);
    await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,'payment-fixture',$2,1234,'2027-01-09')", [ownerA.ownerId, bill.rows[0].id]);
    await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES($1,'Receita fictícia',9007199254740993,'2027-01-01')", [ownerA.ownerId]);
    const snapshot = async () => Promise.all(["bill_categories", "bills", "bill_payments", "budget_incomes"].map(async table =>
      (await pool.query(`SELECT * FROM ${table} ORDER BY owner_id`)).rows));
    const before = await snapshot();
    const { source } = await synchronized();
    const fence = await repository.acquire(ownerA, source.id);
    await repository.complete(ownerA, fence, [statement({ totalCents: -456n })]);
    expect(await snapshot()).toEqual(before);
  });

  it("faz upsert da prévia exata, filtra mês mais unassigned e preserva fechamento informado localmente", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const original = preview({ totalCents: 9_007_199_254_740_993n, reportedTotal: "90071992547409.9301" });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original,
      preview({ periodKey: "unassigned", transactionIds: [randomUUID()] }),
      preview({ periodKey: "2027-02", transactionIds: [randomUUID()] }),
    ] }));
    const january = await repository.listOpenPreviews(ownerA, source.id, "2027-01");
    expect(january).toHaveLength(2);
    expect(january.find(row => row.periodKey === "2027-01")).toMatchObject({ ...original, resolvedBillId: null, expectedClosingDate: null });
    const before = january.find(row => row.periodKey === "2027-01")!;
    await repository.setExpectedClosingDate(ownerA, source.id, original.accountId, original.periodKey, "2027-01-03");
    expect((await repository.listOpenPreviews(ownerA, source.id)).find(row => row.periodKey === "2027-01"))
      .toEqual({ ...before, expectedClosingDate: "2027-01-03" });
    const fence = await saveSnapshot(source.id, snapshot({ openPreviews: [{ ...original, totalCents: -1n, reportedTotal: "-0.01001", excludedPaymentCount: 2 }] }));
    const after = (await repository.listOpenPreviews(ownerA, source.id)).find(row => row.periodKey === "2027-01");
    expect(after).toMatchObject({ totalCents: -1n, reportedTotal: "-0.01001", roundedToCents: true,
      expectedClosingDate: "2027-01-03", observedVersion: fence.version, excludedPaymentCount: 2 });
    expect(await repository.listOpenPreviews(ownerA, source.id)).toHaveLength(3);
    await repository.setExpectedClosingDate(ownerA, source.id, original.accountId, original.periodKey, null);
    expect((await repository.listOpenPreviews(ownerA, source.id)).find(row => row.periodKey === "2027-01")?.expectedClosingDate).toBeNull();
  });

  it("isola prévias e edição local por proprietário, fonte e identidade sem tocar a versão da rede", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const otherSource = await repository.ensureSource(ownerA, { institution: "mercado-pago", itemId: randomUUID() });
    await saveSnapshot(source.id, snapshot({ openPreviews: [preview()] }));
    const before = await repository.listOpenPreviews(ownerA, source.id);
    expect(await repository.listOpenPreviews(ownerB, source.id)).toEqual([]);
    expect(await repository.listOpenPreviews(ownerA, otherSource.id)).toEqual([]);
    for (const [context, id, accountId, period] of [
      [ownerB, source.id, preview().accountId, "2027-01"],
      [ownerA, otherSource.id, preview().accountId, "2027-01"],
      [ownerA, source.id, randomUUID(), "2027-01"],
      [ownerA, source.id, preview().accountId, "2027-02"],
    ] as const) {
      await expect(repository.setExpectedClosingDate(context, id, accountId, period, "2027-01-03"))
        .rejects.toMatchObject({ code: "bank_open_preview_missing" });
    }
    await expect(repository.setExpectedClosingDate(ownerA, source.id, preview().accountId, "2027-01", "2027-02-29"))
      .rejects.toMatchObject({ code: "invalid_date" });
    expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual(before);
  });

  it("resolve somente com todos os IDs oficiais da mesma conta para uma fatura presente, sem casar pelo mês", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const original = preview({ transactionIds: [randomUUID(), randomUUID()] });
    await saveSnapshot(source.id, snapshot({ openPreviews: [original] }));
    await repository.setExpectedClosingDate(ownerA, source.id, original.accountId, original.periodKey, "2027-01-03");
    const published = statement({ dueDate: "2027-03-10" });
    const fence = await saveSnapshot(source.id, snapshot({ statements: [published], transactionBillLinks: original.transactionIds.map(transactionId => ({
      transactionId, accountId: original.accountId, billId: published.billId,
    })) }));
    const resolved = await repository.listOpenPreviews(ownerA, source.id);
    expect(resolved).toEqual([expect.objectContaining({ ...original, expectedClosingDate: "2027-01-03",
      resolvedBillId: published.billId, observedVersion: fence.version, observedAt: expect.any(Date) })]);
    // The read contract retains resolved rows; the UI decides how to present them.
    expect(await repository.listOpenPreviews(ownerA, source.id, "2027-01")).toEqual(resolved);
    const fresh = { ...original, transactionIds: [randomUUID()] };
    await saveSnapshot(source.id, snapshot({ openPreviews: [fresh] }));
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject({
      ...fresh, resolvedBillId: null, expectedClosingDate: "2027-01-03",
    });
  });

  it("preserva prévias sem vínculo, parciais, ambíguas e de conta divergente, mesmo com mês e valor iguais", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const published = statement();
    const another = statement({ billId: randomUUID() });
    const absent = statement({ billId: randomUUID() });
    const group = [
      preview({ periodKey: "2027-01", transactionIds: [randomUUID()] }),
      preview({ periodKey: "2027-02", transactionIds: [randomUUID(), randomUUID()] }),
      preview({ periodKey: "2027-03", transactionIds: [randomUUID(), randomUUID()] }),
      preview({ periodKey: "2027-04", transactionIds: [randomUUID()] }),
      preview({ periodKey: "2027-05", transactionIds: [randomUUID()] }),
      preview({ periodKey: "2027-06", transactionIds: [randomUUID()] }),
    ];
    await saveSnapshot(source.id, snapshot({ statements: [absent], openPreviews: group }));
    const before = await repository.listOpenPreviews(ownerA, source.id);
    await saveSnapshot(source.id, snapshot({ statements: [published, another], transactionBillLinks: [
      { transactionId: group[1]!.transactionIds[0]!, accountId: published.accountId, billId: published.billId },
      { transactionId: group[2]!.transactionIds[0]!, accountId: published.accountId, billId: published.billId },
      { transactionId: group[2]!.transactionIds[1]!, accountId: published.accountId, billId: another.billId },
      { transactionId: group[3]!.transactionIds[0]!, accountId: randomUUID(), billId: published.billId },
      { transactionId: group[4]!.transactionIds[0]!, accountId: published.accountId, billId: absent.billId },
    ] }));
    expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual(before);
  });

  it("prévia ainda presente na coleta permanece aberta e chamadas antigas de complete não alteram prévias", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const previous = preview();
    await saveSnapshot(source.id, snapshot({ openPreviews: [previous] }));
    const fresh = preview({ transactionIds: [randomUUID()] });
    const fence = await saveSnapshot(source.id, snapshot({ statements: [statement()], openPreviews: [fresh], transactionBillLinks: [
      { transactionId: previous.transactionIds[0]!, accountId: previous.accountId, billId: statement().billId },
    ] }));
    const before = await repository.listOpenPreviews(ownerA, source.id);
    expect(before[0]).toMatchObject({ ...fresh, resolvedBillId: null, observedVersion: fence.version });
    const legacyFence = await repository.acquire(ownerA, source.id);
    await repository.complete(ownerA, legacyFence, [statement()]);
    expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual(before);
  });

  it("falha de conclusão reverte faturas, resolução e novas prévias juntas", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const previous = preview();
    await saveSnapshot(source.id, snapshot({ statements: [statement()], openPreviews: [previous] }));
    const before = await repository.listOpenPreviews(ownerA, source.id);
    const beforeStatements = await repository.listStatements(ownerA, source.id);
    const beforeSource = await repository.getSource(ownerA, source.id);
    const fence = await repository.acquire(ownerA, source.id);
    await pool.query(`ALTER TABLE bank_sources ADD CONSTRAINT fixture_reject_completion CHECK (last_completed_version < ${fence.version})`);
    try {
      await expect(repository.complete(ownerA, fence, snapshot({
        statements: [statement({ totalCents: 999n })],
        openPreviews: [preview({ periodKey: "2027-02", transactionIds: [randomUUID()] })],
        transactionBillLinks: [{ transactionId: previous.transactionIds[0]!, accountId: previous.accountId, billId: statement().billId }],
      }))).rejects.toThrow();
      expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual(before);
      expect(await repository.listStatements(ownerA, source.id)).toEqual(beforeStatements);
      const afterSource = await repository.getSource(ownerA, source.id);
      expect(afterSource?.lastSuccessfulSync).toEqual(beforeSource?.lastSuccessfulSync);
      expect(afterSource?.lastCompletedVersion).toBe(beforeSource?.lastCompletedVersion);
    } finally { await pool.query("ALTER TABLE bank_sources DROP CONSTRAINT fixture_reject_completion"); }
  });

  it("impede snapshot de prévias com fence alheio ou expirado", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const fence = await repository.acquire(ownerA, source.id);
    await expect(repository.complete(ownerB, fence, snapshot({ openPreviews: [preview()] })))
      .rejects.toMatchObject({ code: "bank_fence_expired" });
    await pool.query("UPDATE bank_sources SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [source.id]);
    await expect(repository.complete(ownerA, fence, snapshot({ openPreviews: [preview()] })))
      .rejects.toMatchObject({ code: "bank_fence_expired" });
    expect(await repository.listOpenPreviews(ownerA, source.id)).toEqual([]);
  });

  it("valida identidades únicas, período, proveniência e limite global de dez mil transações", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    const fence = await repository.acquire(ownerA, source.id);
    const original = preview();
    const invalid = [
      snapshot({ openPreviews: [original, original] }),
      snapshot({ openPreviews: [preview({ periodKey: "0000-01" })] }),
      snapshot({ openPreviews: [preview({ periodKey: "2027-13" })] }),
      snapshot({ openPreviews: [preview({ reportedTotal: "NaN" })] }),
      snapshot({ openPreviews: [preview({ totalCents: MAX_CENTS + 1n })] }),
      snapshot({ openPreviews: [preview({ excludedPaymentCount: -1 })] }),
      snapshot({ openPreviews: [preview({ transactionIds: ["invalid"] })] }),
      snapshot({ openPreviews: [preview({ transactionIds: [] })] }),
      snapshot({ openPreviews: [preview({ transactionIds: [original.transactionIds[0]!, original.transactionIds[0]!.toUpperCase()] })] }),
      snapshot({ openPreviews: [preview({ transactionIds: Array.from({ length: 10001 }, () => randomUUID()) })] }),
      snapshot({ openPreviews: [preview({ excludedPaymentCount: 10000 })] }),
      snapshot({ openPreviews: [original], transactionBillLinks: [{ transactionId: original.transactionIds[0]!, accountId: original.accountId, billId: statement().billId }] }),
      snapshot({ transactionBillLinks: [
        { transactionId: original.transactionIds[0]!, accountId: original.accountId, billId: statement().billId },
        { transactionId: original.transactionIds[0]!, accountId: original.accountId, billId: randomUUID() },
      ] }),
    ];
    for (const input of invalid) {
      await expect(repository.complete(ownerA, fence, input)).rejects.toMatchObject({ code: "bank_invalid_open_previews" });
    }
    const allowed = preview({ transactionIds: Array.from({ length: 10000 }, () => randomUUID()), excludedPaymentCount: 0 });
    await repository.complete(ownerA, fence, snapshot({ openPreviews: [allowed] }));
    expect((await repository.listOpenPreviews(ownerA, source.id))[0]).toMatchObject(allowed);
  });

  it("FK de prévias e checks de período, data e JSON protegem também escritas SQL diretas", async () => {
    const source = await repository.ensureSource(ownerA, sourceInput);
    await saveSnapshot(source.id, snapshot({ openPreviews: [preview()] }));
    await expect(pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) SELECT $1,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version FROM bank_open_previews WHERE owner_id=$2", [ownerB.ownerId, ownerA.ownerId]))
      .rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("UPDATE bank_open_previews SET expected_closing_date='infinity'"))
      .rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE bank_open_previews SET period_key='2027-13'"))
      .rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE bank_open_previews SET transaction_ids='{}'::jsonb")).rejects.toThrow();
    await expect(pool.query("UPDATE bank_open_previews SET transaction_ids='[]'::jsonb")).rejects.toMatchObject({ code: "23514" });
    expect(await repository.listOpenPreviews(ownerA, source.id)).toHaveLength(1);
  });
});
