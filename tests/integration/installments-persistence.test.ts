import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgInstallmentsRepository } from "@/modules/installments/infrastructure/pg-installments-repository";
import type { InstallmentPlanInput } from "@/modules/installments/domain/installment-plan";
import { MAX_CENTS } from "@/shared/money/money";

const owner = { ownerId: "installments-owner-fixture" }, other = { ownerId: "installments-other-fixture" };
const sourceId = "10000000-0000-4000-8000-000000000001", accountId = "20000000-0000-4000-8000-000000000001";
const cardId = "30000000-0000-4000-8000-000000000001", today = "2026-12-04", schema = "installments_" + randomUUID().replaceAll("-", "");
let pool: Pool, control: Pool, repo: PgInstallmentsRepository;
const data = (change: Partial<InstallmentPlanInput> = {}): InstallmentPlanInput => ({ cardId, description: "Compra fictícia", categoryId: "outros", anchorMonth: "2026-12", anchorNumber: 1, totalInstallments: 3, installmentCents: 10001n, ...change });
const create = (change: Partial<InstallmentPlanInput> = {}) => repo.create(owner, { ...data(change), operationKey: randomUUID(), confirmed: true });
const workspace = () => repo.workspace(owner, "2027-01", today);
async function observed(number = 1, month = "2026-12", amount = 10001n, status = "POSTED") {
  const transactionId = randomUUID();
  await pool.query(`insert into bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version)
    values($1,$2,$3,$4,'Compra fictícia',$5,'100.01','BRL',$6,'purchase','2026-12-03',$7,$8,3,now(),1)`, [owner.ownerId, sourceId, accountId, transactionId, amount.toString(), status, month, number]);
  return { sourceId, accountId, transactionId };
}
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required");
  control = new Pool({ connectionString, max: 1 }); await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, max: 4, options: `-c search_path=${schema}` });
  const db = createDatabase(pool); await migrate(db, { migrationsFolder: "drizzle", migrationsSchema: schema });
  repo = new PgInstallmentsRepository(db, [sourceId], () => new Date("2026-12-04T15:00:00Z"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE installment_observation_links,installment_plans,manual_purchases,purchase_adjustments,bank_purchase_observations,payment_cards,bank_sources CASCADE");
  await pool.query("insert into bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) values($1,$2,'nubank',$3,now(),1,1)", [owner.ownerId, sourceId, randomUUID()]);
  await pool.query("insert into payment_cards(owner_id,id,operation_key,creation_payload,name,source_id,account_id) values($1,$2,$3,'{}','Cartão fictício',$4,$5)", [owner.ownerId, cardId, randomUUID(), sourceId, accountId]);
});
afterAll(async () => { await pool?.end(); if (control) { try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); } } });

describe("planos explícitos e parcelas privadas", () => {
  it("atribui terceiro à âncora e às próximas até julho, preservando recibo, bruto e todos os demais registros", async () => {
    const input = { ...data({ anchorMonth: "2027-01", anchorNumber: 6, totalInstallments: 12, installmentCents: 35025n }), operationKey: randomUUID(), confirmed: true as const };
    const created = await repo.create(owner, input);
    const before = (await pool.query("select creation_payload,manual_override,installment_cents::text as amount from installment_plans where owner_id=$1 and id=$2", [owner.ownerId, created.id])).rows[0];
    const gross = (await workspace()).totals;
    const attribution = { id: created.id, revision: 1, responsibility: { label: "Pessoa fictícia", amountCents: 35025n } };
    await Promise.all([repo.setResponsibility(owner, attribution), repo.setResponsibility(owner, attribution)]);
    await repo.create(owner, input);
    const state = await workspace();
    expect(state.plans[0]).toMatchObject({ responsibility: attribution.responsibility, revision: 2 });
    expect(state.totals).toEqual(gross);
    expect(state.responsibilityRows).toHaveLength(7);
    expect(state.responsibilityRows?.[0]).toMatchObject({ reference: true, number: 6, month: "2027-01", grossCents: 35025n, personalCents: 0n, thirdPartyCents: 35025n });
    expect(state.responsibilityRows?.at(-1)).toMatchObject({ number: 12, month: "2027-07", personalCents: 0n });
    expect((await pool.query("select creation_payload,manual_override,installment_cents::text as amount from installment_plans where owner_id=$1 and id=$2", [owner.ownerId, created.id])).rows[0]).toEqual(before);
    for (const table of ["bank_purchase_observations", "bank_open_previews", "bank_statement_observations", "card_invoices", "card_invoice_payments", "bills", "bill_payments", "budget_incomes", "sheet_plan_cells"]) {
      expect((await pool.query(`select count(*)::int as count from ${table} where owner_id=$1`, [owner.ownerId])).rows[0].count).toBe(0);
    }
    await expect(repo.create(owner, { ...input, installmentCents: 1n })).rejects.toMatchObject({ code: "installment_operation_conflict" });
    await repo.setResponsibility(owner, { id: created.id, revision: 2, responsibility: null });
    await repo.setResponsibility(owner, { id: created.id, revision: 2, responsibility: null });
    expect((await workspace()).plans[0]).toMatchObject({ responsibility: null, revision: 3 });
    expect((await workspace()).responsibilityRows?.every(row => row.thirdPartyCents === 0n && row.personalCents === row.grossCents)).toBe(true);
  });
  it("CAS protege atribuições concorrentes e dados de outro proprietário", async () => {
    const created = await create();
    const results = await Promise.allSettled([5000n, 6000n].map(amountCents => repo.setResponsibility(owner, { id: created.id, revision: 1, responsibility: { label: "Pessoa", amountCents } })));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "installment_stale_revision" } });
    await expect(repo.setResponsibility(other, { id: created.id, revision: 2, responsibility: null })).rejects.toMatchObject({ code: "installment_not_found" });
    expect((await workspace()).plans[0]?.revision).toBe(2);
  });
  it("atribuição não congela API nem se transfere para compra de mesmo nome e valor", async () => {
    const anchor = await observed();
    const created = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const otherPlan = await create();
    await repo.setResponsibility(owner, { id: created.id, revision: 1, responsibility: { label: "Pessoa", amountCents: 10000n } });
    expect((await workspace()).plans.find(row => row.id === created.id)).toMatchObject({ manualOverride: false });
    expect((await workspace()).plans.find(row => row.id === otherPlan.id)).toMatchObject({ responsibility: null });
    const next = await observed(2, "2027-01", 9000n, "PENDING");
    await repo.linkObservation(owner, { ...next, id: created.id, revision: 2, installmentNumber: 2, confirmed: true });
    let state = await workspace();
    expect(state.forecasts.find(row => row.planId === created.id && row.number === 2)).toMatchObject({ amountCents: 9000n, basis: "observed" });
    expect(state.responsibilityRows?.find(row => row.planId === created.id && row.number === 2)).toMatchObject({ grossCents: 9000n, thirdPartyCents: null, personalCents: null, needsReview: true });
    await pool.query("update bank_purchase_observations set amount_cents=9000,reported_amount='90' where owner_id=$1 and transaction_id=$2", [owner.ownerId, anchor.transactionId]);
    state = await repo.workspace(owner, "2026-12", today);
    expect(state.plans.find(row => row.id === created.id)).toMatchObject({ installmentCents: 9000n, responsibility: { amountCents: 10000n }, manualOverride: false });
    expect(state.responsibilityRows?.find(row => row.planId === created.id && row.reference)).toMatchObject({ grossCents: 9000n, personalCents: null, needsReview: true });
  });
  it("recusa parte acima da parcela e edição do bruto que tornaria a parte local inválida", async () => {
    const created = await create();
    await expect(repo.setResponsibility(owner, { id: created.id, revision: 1, responsibility: { label: "Pessoa", amountCents: 10002n } })).rejects.toMatchObject({ code: "installment_responsibility_invalid" });
    await repo.setResponsibility(owner, { id: created.id, revision: 1, responsibility: { label: "Pessoa", amountCents: 5000n } });
    await expect(repo.update(owner, { ...data({ installmentCents: 4999n }), id: created.id, revision: 2 })).rejects.toMatchObject({ code: "installment_responsibility_invalid" });
    expect((await workspace()).plans[0]).toMatchObject({ installmentCents: 10001n, revision: 2, responsibility: { amountCents: 5000n } });
  });
  it("projeta dinheiro exato sem criar compra, fatura, pagamento ou alterar planilha", async () => {
    const created = await create({ installmentCents: MAX_CENTS }); const state = await workspace();
    expect(state.plans[0]).toMatchObject({ id: created.id, manualOverride: true, revision: 1 });
    expect(state.forecasts.map(row => [row.number, row.month, row.amountCents])).toEqual([[2, "2027-01", MAX_CENTS], [3, "2027-02", MAX_CENTS]]);
    for (const table of ["manual_purchases", "card_invoices", "card_invoice_payments", "bills", "bill_payments", "sheet_plan_cells"]) expect((await pool.query(`select count(*)::int as count from ${table}`)).rows[0].count).toBe(0);
  });
  it("criação concorrente é idempotente e recibo divergente é rejeitado", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const };
    const [a, b] = await Promise.all([repo.create(owner, input), repo.create(owner, input)]);
    expect(a).toEqual(b); expect((await workspace()).plans).toHaveLength(1);
    await expect(repo.create(owner, { ...input, installmentCents: 1n })).rejects.toMatchObject({ code: "installment_operation_conflict" });
  });
  it("CAS preserva edição manual e repetir criação não desfaz alteração", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const }, created = await repo.create(owner, input);
    const results = await Promise.allSettled([20002n, 30003n].map(installmentCents => repo.update(owner, { ...data({ installmentCents }), id: created.id, revision: 1 })));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    await repo.create(owner, input); expect((await workspace()).plans[0]?.installmentCents).not.toBe(10001n);
    expect((await workspace()).plans[0]?.revision).toBe(2);
  });
  it("outro proprietário não consulta, altera, cancela ou reutiliza o cartão", async () => {
    const created = await create(); expect((await repo.workspace(other, "2027-01", today)).plans).toEqual([]);
    await expect(repo.update(other, { ...data(), id: created.id, revision: 1 })).rejects.toMatchObject({ code: "installment_not_found" });
    await expect(repo.setActive(other, { id: created.id, revision: 1, active: false })).rejects.toMatchObject({ code: "installment_not_found" });
    await expect(repo.create(other, { ...data(), operationKey: randomUUID(), confirmed: true })).rejects.toMatchObject({ code: "installment_not_found" });
  });
  it("cancelamento repetido não apaga recibo nem reativa o plano", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const }, created = await repo.create(owner, input);
    await repo.setActive(owner, { id: created.id, revision: 1, active: false });
    await repo.setActive(owner, { id: created.id, revision: 1, active: false }); await repo.create(owner, input);
    expect((await workspace()).forecasts).toEqual([]); expect((await workspace()).plans[0]).toMatchObject({ active: false, revision: 2 });
  });
  it("pausa legada interrompe projeção sem marcar retirada bancária nem alterar o recibo original", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const }, created = await repo.create(owner, input);
    const original = (await pool.query("select creation_payload as payload from installment_plans where id=$1", [created.id])).rows[0].payload;
    await repo.setActive(owner, { id: created.id, revision: 1, active: false });
    const state = await workspace(); expect(state.plans[0]).toMatchObject({ active: false, previewWithdrawn: false, revision: 2 });
    const stored = (await pool.query("select creation_payload as payload from installment_plans where id=$1", [created.id])).rows[0].payload;
    expect(stored).toEqual({ ...original, previewWithdrawal: false }); expect(await repo.create(owner, input)).toEqual(created);
  });
  it("cancelar uma pausa legada exige CAS mesmo sem mudar active e preserva o recibo no replay", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const }, created = await repo.create(owner, input);
    await pool.query("update installment_plans set active=false,creation_payload=creation_payload-'active' where id=$1", [created.id]);
    const original = (await pool.query("select creation_payload as payload from installment_plans where id=$1", [created.id])).rows[0].payload;
    expect((await workspace()).plans[0]).toMatchObject({ active: false, previewWithdrawn: false, revision: 1 });
    const cancel = { id: created.id, revision: 1, active: false, cancelled: true };
    await repo.setActive(owner, cancel); await repo.setActive(owner, cancel);
    expect((await workspace()).plans[0]).toMatchObject({ active: false, previewWithdrawn: true, revision: 2 });
    expect((await pool.query("select creation_payload as payload from installment_plans where id=$1", [created.id])).rows[0].payload).toEqual({ ...original, previewWithdrawal: true });
    expect(await repo.create(owner, input)).toEqual(created);
    await expect(repo.setActive(owner, { id: created.id, revision: 1, active: false })).rejects.toMatchObject({ code: "installment_stale_revision" });
    await repo.setActive(owner, { id: created.id, revision: 2, active: false });
    expect((await workspace()).plans[0]).toMatchObject({ active: false, previewWithdrawn: false, revision: 3 });
    await repo.setActive(owner, { id: created.id, revision: 3, active: true });
    expect((await workspace()).plans[0]).toMatchObject({ active: true, previewWithdrawn: false, revision: 4 });
  });
  it("descarte direto já publicado é explícito e marca booleana posterior prevalece sem reescrever active original", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const, active: false }, created = await repo.create(owner, input);
    expect((await workspace()).plans[0]).toMatchObject({ active: false, previewWithdrawn: true, revision: 1 });
    await repo.setActive(owner, { id: created.id, revision: 1, active: false });
    expect((await workspace()).plans[0]).toMatchObject({ active: false, previewWithdrawn: false, revision: 2 });
    expect((await pool.query("select creation_payload->'active' as active,creation_payload->'previewWithdrawal' as withdrawn from installment_plans where id=$1", [created.id])).rows[0]).toEqual({ active: false, withdrawn: false });
    expect(await repo.create(owner, input)).toEqual(created); expect((await workspace()).plans[0]?.previewWithdrawn).toBe(false);
  });
  it.each([false, true])("marca operacional não booleana é ignorada com recibo active=%s", async active => {
    const created = await repo.create(owner, { ...data(), operationKey: randomUUID(), confirmed: true, active });
    await pool.query("update installment_plans set active=false,creation_payload=jsonb_set(creation_payload,'{previewWithdrawal}',$2::jsonb) where id=$1", [created.id, JSON.stringify("true")]);
    expect((await workspace()).plans[0]?.previewWithdrawn).toBe(!active);
  });
  it("descarta uma referência em uma transação e o reenvio não cria previsão nem outra despesa", async () => {
    const observation = await observed();
    const input = { ...data(), observation, operationKey: randomUUID(), confirmed: true as const, active: false };
    const [a, b] = await Promise.all([repo.create(owner, input), repo.create(owner, input)]);
    expect(a).toEqual(b);
    let state = await workspace();
    expect(state.plans).toHaveLength(1); expect(state.plans[0]).toMatchObject({ active: false, revision: 1 });
    expect(state.forecasts).toEqual([]); expect(state.candidates).toEqual([]);
    await pool.query("update bank_sources set last_completed_version=2,lease_version=2 where owner_id=$1", [owner.ownerId]);
    await pool.query("update bank_purchase_observations set observed_version=2 where owner_id=$1", [owner.ownerId]);
    state = await workspace(); expect(state.candidates).toEqual([]); expect(state.forecasts).toEqual([]);
    await expect(repo.create(owner, { ...input, active: true })).rejects.toMatchObject({ code: "installment_operation_conflict" });
    for (const table of ["manual_purchases", "card_invoices", "card_invoice_payments", "bills", "bill_payments"]) expect((await pool.query(`select count(*)::int as count from ${table}`)).rows[0].count).toBe(0);
  });
  it("recibo anterior sem active continua idempotente e não reativa decisão posterior", async () => {
    const input = { ...data(), operationKey: randomUUID(), confirmed: true as const };
    const created = await repo.create(owner, input);
    await pool.query("update installment_plans set creation_payload=creation_payload-'active' where owner_id=$1 and id=$2", [owner.ownerId, created.id]);
    await repo.setActive(owner, { id: created.id, revision: 1, active: false });
    expect(await repo.create(owner, { ...input, active: true })).toEqual(created);
    expect((await workspace()).plans[0]).toMatchObject({ active: false, revision: 2 });
    await expect(repo.create(owner, { ...input, active: false })).rejects.toMatchObject({ code: "installment_operation_conflict" });
  });
  it.each([false, true])("estorno atual da mesma referência suspende a projeção mesmo com ajuste próprio %s", async manualOverride => {
    const observation = await observed();
    const created = await repo.create(owner, { ...data(), observation, operationKey: randomUUID(), confirmed: true });
    if (manualOverride) await repo.update(owner, { ...data({ installmentCents: 15000n }), id: created.id, revision: 1 });
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01' where owner_id=$1 and transaction_id=$2", [owner.ownerId, observation.transactionId]);
    const state = await workspace();
    expect(state.plans[0]).toMatchObject({ id: created.id, active: true, anchorRefunded: true });
    expect(state.forecasts).toEqual([]); expect(state.totals).toEqual([]);
    expect((await pool.query("select kind from bank_purchase_observations where transaction_id=$1", [observation.transactionId])).rows[0].kind).toBe("refund");
  });
  it("ajuste local não mascara estorno integral publicado e atraso da fonte não recria parcelas canceladas", async () => {
    const observation = await observed();
    await repo.create(owner, { ...data(), observation, operationKey: randomUUID(), confirmed: true });
    await pool.query("insert into purchase_adjustments(owner_id,source_id,account_id,transaction_id,amount_cents,month_start,status,kind) values($1,$2,$3,$4,10001,'2026-12-01','POSTED','purchase')", [owner.ownerId, sourceId, accountId, observation.transactionId]);
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01' where owner_id=$1 and transaction_id=$2", [owner.ownerId, observation.transactionId]);
    expect((await workspace()).forecasts).toEqual([]);
    await pool.query("update bank_sources set last_completed_version=2,lease_version=2 where owner_id=$1", [owner.ownerId]);
    const stale = await workspace();
    expect(stale.plans[0]).toMatchObject({ anchorRefunded: true, needsReview: true }); expect(stale.forecasts).toEqual([]);
    expect(stale.notices.some(notice => notice.includes("estorno") && notice.includes("conferência"))).toBe(true);
  });
  it.each(["failed", "unauthorized"])("estorno integral já publicado não reaparece quando a fonte fica %s", async condition => {
    const anchor = await observed();
    await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01' where owner_id=$1 and transaction_id=$2", [owner.ownerId, anchor.transactionId]);
    if (condition === "failed") await pool.query("update bank_sources set last_error='bank_unavailable' where owner_id=$1", [owner.ownerId]);
    const selectedRepo = condition === "unauthorized" ? new PgInstallmentsRepository(createDatabase(pool)) : repo;
    const state = await selectedRepo.workspace(owner, "2027-01", today);
    expect(state.plans[0]).toMatchObject({ anchorRefunded: true, needsReview: true });
    expect(state.forecasts).toEqual([]); expect(state.totals).toEqual([]);
  });
  it("estorno de versão ainda não publicada não comprova cancelamento", async () => {
    const anchor = await observed();
    await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01',observed_version=2 where owner_id=$1 and transaction_id=$2", [owner.ownerId, anchor.transactionId]);
    const state = await workspace();
    expect(state.plans[0]?.anchorRefunded).not.toBe(true); expect(state.forecasts).toHaveLength(2);
    expect(state.forecasts.every(row => row.needsReview)).toBe(true);
  });
  it("estorno de outra identidade com mesmo nome e valor não cancela o parcelamento", async () => {
    const anchor = await observed();
    await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const refund = await observed();
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01' where owner_id=$1 and transaction_id=$2", [owner.ownerId, refund.transactionId]);
    const state = await workspace(); expect(state.forecasts).toHaveLength(2); expect(state.plans[0]?.anchorRefunded).not.toBe(true);
  });
  it("estorno parcial da referência pede revisão sem cancelar parcelas posteriores", async () => {
    const anchor = await observed();
    await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-5000,reported_amount='-50.00' where owner_id=$1 and transaction_id=$2", [owner.ownerId, anchor.transactionId]);
    const state = await workspace();
    expect(state.plans[0]).toMatchObject({ needsReview: true }); expect(state.plans[0]?.anchorRefunded).not.toBe(true);
    expect(state.forecasts).toHaveLength(2); expect(state.forecasts.every(row => row.needsReview)).toBe(true);
  });
  it("candidatos são somente compras lançadas e parceladas, com data conhecida não futura", async () => {
    const valid = await observed(), single = await observed(), pending = await observed(1, "2026-12", 10001n, "PENDING");
    const future = await observed(), undated = await observed();
    await pool.query("update bank_purchase_observations set total_installments=1 where transaction_id=$1", [single.transactionId]);
    await pool.query("update bank_purchase_observations set purchase_date='2026-12-05' where transaction_id=$1", [future.transactionId]);
    await pool.query("update bank_purchase_observations set purchase_date=null where transaction_id=$1", [undated.transactionId]);
    expect((await workspace()).candidates.map(candidate => candidate.transactionId)).toEqual([valid.transactionId]);
    await expect(repo.create(owner, { ...data(), observation: pending, operationKey: randomUUID(), confirmed: true })).rejects.toMatchObject({ code: "installment_observation_invalid" });
    await expect(repo.create(owner, { ...data({ totalInstallments: 1 }), observation: single, operationKey: randomUUID(), confirmed: true })).rejects.toMatchObject({ code: "installment_invalid_data" });
  });
  it.each(["pending", "future", "undated"])("referência %s pode sair das previsões sem se tornar compra ativa", async condition => {
    const observation = await observed(2, "2027-01", 10001n, condition === "pending" ? "PENDING" : "POSTED");
    if (condition === "future") await pool.query("update bank_purchase_observations set purchase_date='2027-01-01' where transaction_id=$1", [observation.transactionId]);
    if (condition === "undated") await pool.query("update bank_purchase_observations set purchase_date=null where transaction_id=$1", [observation.transactionId]);
    const initial = await workspace();
    expect(initial.candidates).toEqual([]); expect(initial.dismissalCandidates?.map(row => row.transactionId)).toEqual([observation.transactionId]);
    const input = { ...data({ anchorMonth: "2027-01", anchorNumber: 2 }), observation, operationKey: randomUUID(), confirmed: true as const, active: false };
    const created = await repo.create(owner, input); expect(await repo.create(owner, input)).toEqual(created);
    const state = await workspace(); expect(state.forecasts).toEqual([]); expect(state.candidates).toEqual([]); expect(state.dismissalCandidates).toEqual([]);
    expect(state.plans[0]).toMatchObject({ id: created.id, active: false, revision: 1 });
    await pool.query("update bank_sources set last_completed_version=2,lease_version=2 where owner_id=$1", [owner.ownerId]);
    await pool.query("update bank_purchase_observations set observed_version=2 where owner_id=$1 and transaction_id=$2", [owner.ownerId, observation.transactionId]);
    expect((await workspace()).dismissalCandidates).toEqual([]);
    await expect(repo.create(owner, { ...input, operationKey: randomUUID(), active: true })).rejects.toMatchObject({ code: "installment_observation_invalid" });
    await expect(repo.setActive(owner, { id: created.id, revision: 1, active: true })).rejects.toMatchObject({ code: "installment_observation_invalid" });
    await expect(repo.setActive(other, { id: created.id, revision: 1, active: true })).rejects.toMatchObject({ code: "installment_not_found" });
    expect((await repo.workspace(other, "2027-01", today)).dismissalCandidates).toEqual([]);
    const raw = (await pool.query("select status,kind,purchase_date::text as date from bank_purchase_observations where transaction_id=$1", [observation.transactionId])).rows[0];
    expect(raw).toEqual({ status: condition === "pending" ? "PENDING" : "POSTED", kind: "purchase", date: condition === "future" ? "2027-01-01" : condition === "undated" ? null : "2026-12-03" });
  });
  it("referência descartada só pode ser retomada após virar compra lançada com data passada conhecida", async () => {
    const observation = await observed(1, "2026-12", 10001n, "PENDING");
    const created = await repo.create(owner, { ...data(), observation, operationKey: randomUUID(), confirmed: true, active: false });
    await expect(repo.setActive(owner, { id: created.id, revision: 1, active: true })).rejects.toMatchObject({ code: "installment_observation_invalid" });
    await pool.query("update bank_purchase_observations set status='POSTED' where owner_id=$1 and transaction_id=$2", [owner.ownerId, observation.transactionId]);
    await repo.setActive(owner, { id: created.id, revision: 1, active: true });
    const state = await workspace(); expect(state.plans[0]).toMatchObject({ active: true, revision: 2 }); expect(state.forecasts).toHaveLength(2);
  });
  it("descarte de referência futura respeita autorização e atualidade da fonte", async () => {
    const observation = await observed(2, "2027-01", 10001n, "PENDING");
    const unauthorized = new PgInstallmentsRepository(createDatabase(pool));
    expect((await unauthorized.workspace(owner, "2027-01", today)).dismissalCandidates).toEqual([]);
    const input = { ...data({ anchorMonth: "2027-01", anchorNumber: 2 }), observation, operationKey: randomUUID(), confirmed: true as const, active: false };
    await expect(unauthorized.create(owner, input)).rejects.toMatchObject({ code: "installment_observation_invalid" });
    await expect(repo.create(other, input)).rejects.toMatchObject({ code: "installment_not_found" });
    await pool.query("update bank_sources set last_error='bank_unavailable' where owner_id=$1", [owner.ownerId]);
    expect((await workspace()).dismissalCandidates).toEqual([]);
    await expect(repo.create(owner, input)).rejects.toMatchObject({ code: "installment_observation_invalid" });
  });
  it("âncora da API exige confirmação e não pode gerar dois planos", async () => {
    const observation = await observed(); const input = { ...data(), observation, operationKey: randomUUID(), confirmed: true as const };
    await repo.create(owner, input);
    await expect(repo.create(owner, { ...input, operationKey: randomUUID() })).rejects.toMatchObject({ code: "installment_anchor_exists" });
    expect((await workspace()).candidates).toEqual([]);
    await expect(repo.create(owner, { ...input, operationKey: randomUUID(), confirmed: false as unknown as true })).rejects.toThrow();
  });
  it("plano da API segue ajustes da compra até receber ajuste próprio prioritário", async () => {
    const observation = await observed(), created = await repo.create(owner, { ...data(), observation, operationKey: randomUUID(), confirmed: true });
    await pool.query("insert into purchase_adjustments(owner_id,source_id,account_id,transaction_id,amount_cents,month_start,status,kind,category_id) values($1,$2,$3,$4,20002,'2027-02-01','POSTED','purchase','alimentacao')", [owner.ownerId, sourceId, accountId, observation.transactionId]);
    let state = await workspace(); expect(state.forecasts[0]).toMatchObject({ month: "2027-03", amountCents: 20002n, categoryId: "alimentacao" });
    await repo.update(owner, { ...data({ anchorMonth: "2027-01", installmentCents: 30003n }), id: created.id, revision: 1 });
    await pool.query("update purchase_adjustments set amount_cents=40004,month_start='2027-03-01' where owner_id=$1", [owner.ownerId]);
    state = await workspace(); expect(state.forecasts[0]).toMatchObject({ month: "2027-02", amountCents: 30003n, basis: "manual" });
  });
  it("observação PENDING vinculada substitui parcela estimada e aceita repetição", async () => {
    const anchor = await observed(), created = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const next = await observed(2, "2027-01", 12345n, "PENDING");
    const input = { ...next, id: created.id, revision: 1, installmentNumber: 2, confirmed: true as const };
    await repo.linkObservation(owner, input); await repo.linkObservation(owner, input);
    const state = await workspace(); expect(state.forecasts).toHaveLength(2);
    expect(state.forecasts[0]).toMatchObject({ number: 2, amountCents: 12345n, basis: "observed", status: "PENDING", observedPurchaseId: next.transactionId });
    expect(state.plans[0]?.revision).toBe(2);
  });
  it("estorno de um vínculo sem snapshot monetário pede revisão sem cancelar a compra", async () => {
    const anchor = await observed(), created = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const next = await observed(2, "2027-01");
    await repo.linkObservation(owner, { ...next, id: created.id, revision: 1, installmentNumber: 2, confirmed: true });
    await pool.query("update bank_purchase_observations set kind='refund',amount_cents=-10001,reported_amount='-100.01' where owner_id=$1 and transaction_id=$2", [owner.ownerId, next.transactionId]);
    const state = await workspace();
    expect(state.forecasts.map(row => row.number)).toEqual([2, 3]);
    expect(state.forecasts[0]?.needsReview).toBe(true);
    expect(state.plans[0]?.anchorRefunded).not.toBe(true);
  });
  it("não reutiliza a mesma observação em dois planos", async () => {
    const anchor = await observed(), a = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const b = await create(), next = await observed(2, "2027-01");
    await repo.linkObservation(owner, { ...next, id: a.id, revision: 1, installmentNumber: 2, confirmed: true });
    await expect(repo.linkObservation(owner, { ...next, id: b.id, revision: 1, installmentNumber: 2, confirmed: true })).rejects.toMatchObject({ code: "installment_observation_conflict" });
  });
  it("conciliação concorrente só ocupa a mesma posição uma vez", async () => {
    const anchor = await observed(), created = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const candidates = await Promise.all([observed(2, "2027-01"), observed(2, "2027-01")]);
    const results = await Promise.allSettled(candidates.map(candidate => repo.linkObservation(owner, { ...candidate, id: created.id, revision: 1, installmentNumber: 2, confirmed: true })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await pool.query("select count(*)::int as count from installment_observation_links")).rows[0].count).toBe(1);
    expect((await workspace()).forecasts).toHaveLength(2);
  });
  it("mudança do número da âncora não esconde um vínculo agora incompatível", async () => {
    const anchor = await observed(), created = await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    const next = await observed(2, "2027-01");
    await repo.linkObservation(owner, { ...next, id: created.id, revision: 1, installmentNumber: 2, confirmed: true });
    await pool.query("update bank_purchase_observations set installment_number=2 where owner_id=$1 and transaction_id=$2", [owner.ownerId, anchor.transactionId]);
    expect((await workspace()).plans[0]?.needsReview).toBe(true);
  });
  it("conexão desautorizada ou observação antiga fica para revisão", async () => {
    const anchor = await observed(); await repo.create(owner, { ...data(), observation: anchor, operationKey: randomUUID(), confirmed: true });
    await pool.query("update bank_sources set last_completed_version=2,lease_version=2 where owner_id=$1", [owner.ownerId]);
    expect((await workspace()).forecasts.every(row => row.needsReview)).toBe(true);
    expect((await new PgInstallmentsRepository(createDatabase(pool)).workspace(owner, "2027-01", today)).candidates).toEqual([]);
  });
  it("nomes e valores iguais não agrupam compras diferentes", async () => {
    const a = await observed(), b = await observed(); expect((await workspace()).candidates).toHaveLength(2);
    await repo.create(owner, { ...data(), observation: a, operationKey: randomUUID(), confirmed: true });
    await repo.create(owner, { ...data(), observation: b, operationKey: randomUUID(), confirmed: true });
    expect((await workspace()).plans).toHaveLength(2); expect((await workspace()).totals[0]?.amountCents).toBe(20002n);
  });
});
