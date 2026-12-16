import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgCardsRepository } from "@/modules/cards/infrastructure/pg-cards-repository";

const owner = { ownerId: "automatic-payments-owner-fixture" }, otherOwner = { ownerId: "automatic-payments-other-fixture" };
const schema = `automatic_payments_${randomUUID().replaceAll("-", "")}`;
const clock = () => new Date("2027-03-15T15:00:00.000Z");
const month = "2027-01", today = "2027-03-15";
type Payment = { id: string; amountCents: string; paidOn: string };
const payment = (amount = "10000", id = "official-payment-fixture", paidOn = "2027-01-08"): Payment => ({ id, amountCents: amount, paidOn });
let control: Pool | undefined, pool: Pool, database: ReturnType<typeof createDatabase>, repository: PgCardsRepository;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Use o banco dedicado painel_test para os cenários fictícios.");
  control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
});
beforeEach(async () => {
  await pool.query("TRUNCATE quick_payments,card_bank_payments,card_invoice_payments,card_invoice_bill_links,card_invoice_checks,card_invoices,payment_cards,bank_open_previews,bank_statement_observations,bank_sources,bill_payments,bills,bill_categories CASCADE");
  repository = new PgCardsRepository(database, [], clock);
});
afterAll(async () => {
  await pool?.end();
  if (control) {
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await control.end(); }
  }
});

async function seed(payments: Payment[] | null = [payment()]) {
  const sourceId = randomUUID(), accountId = randomUUID(), previousBill = randomUUID(), reportingBill = randomUUID();
  await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,clock_timestamp(),1,1)", [owner.ownerId, sourceId, randomUUID()]);
  for (const [bill, amount, due, closing, evidence] of [
    [previousBill, "10000", "2027-01-10", "2027-01-02", []],
    [reportingBill, "2000", "2027-02-10", "2027-02-02", payments],
  ] as const) {
    await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version,payments)
      VALUES($1,$2,$3,$4,'Cartão fictício automático',$5,'100.00',false,'BRL',$6,$7,clock_timestamp(),1,$8::jsonb)`,
    [owner.ownerId, sourceId, accountId, bill, amount, due, closing, evidence === null ? null : JSON.stringify(evidence)]);
  }
  repository = new PgCardsRepository(database, [sourceId], clock);
  await repository.synchronizeObserved(owner, [sourceId]);
  const workspace = await repository.workspace(owner, month, today);
  const invoice = workspace.invoices.find(invoice => invoice.apiBillId === previousBill)!;
  if (!invoice) throw new Error("Fatura fictícia anterior ausente.");
  return { sourceId, accountId, previousBill, reportingBill, invoiceId: invoice.id, cardId: invoice.cardId };
}
type Fixture = Awaited<ReturnType<typeof seed>>;
async function synchronize(fixture: Fixture) {
  await repository.synchronizeObserved(owner, [fixture.sourceId]);
  await repository.synchronizePayments(owner, [fixture.sourceId]);
}
async function advance(fixture: Fixture, payments: Payment[] | null) {
  const result = await pool.query("UPDATE bank_sources SET last_completed_version=last_completed_version+1,lease_version=lease_version+1,last_error=null,last_successful_sync_at=clock_timestamp() WHERE owner_id=$1 AND id=$2 RETURNING last_completed_version", [owner.ownerId, fixture.sourceId]);
  const version = Number(result.rows[0].last_completed_version);
  await pool.query("UPDATE bank_statement_observations SET observed_version=$3 WHERE owner_id=$1 AND source_id=$2", [owner.ownerId, fixture.sourceId, version]);
  await pool.query("UPDATE bank_statement_observations SET payments=$4::jsonb WHERE owner_id=$1 AND source_id=$2 AND bill_id=$3", [owner.ownerId, fixture.sourceId, fixture.reportingBill, payments === null ? null : JSON.stringify(payments)]);
}
async function invoice(fixture: Fixture) {
  const result = (await repository.workspace(owner, month, today)).invoices.find(row => row.id === fixture.invoiceId);
  if (!result) throw new Error("Fatura fictícia ausente.");
  return result;
}
async function evidence(fixture: Fixture, id = "official-payment-fixture") {
  const row = (await repository.workspace(owner, month, today)).bankPayments?.find(row => row.sourceId === fixture.sourceId && row.paymentId === id);
  if (!row) throw new Error("Evidência fictícia ausente.");
  return row;
}
async function manualPay(fixture: Fixture, amount = 10_000n, paidOn = "2027-01-08") {
  const idempotencyKey = randomUUID();
  await repository.pay(owner, { invoiceId: fixture.invoiceId, amountCents: amount, paidOn, idempotencyKey });
  return idempotencyKey;
}
async function existingBill(fixture: Fixture, amount = 10_000n, paid = 10_000n, key = "legacy-receipt-fixture") {
  const billId = randomUUID();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros') ON CONFLICT DO NOTHING", [owner.ownerId]);
  await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Fatura fictícia em contas','outros',$3,'2027-01-10')", [owner.ownerId, billId, amount.toString()]);
  await pool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) VALUES($1,$2,$3,$4,'2027-01-08')", [owner.ownerId, billId, key, paid.toString()]);
  return billId;
}

describe("reconhecimento e conciliação automática de pagamentos oficiais", () => {
  it("a marcação rápida exige saldo conferido e não desfaz um recibo já conciliado pelo banco", async () => {
    const fixture = await seed([]);
    const now = () => new Date("2027-01-08T12:00:00Z");
    repository = new PgCardsRepository(database, [fixture.sourceId], now);
    const command = { invoiceId: fixture.invoiceId, amountCents: 10_000n, paidOn: "2027-01-08", idempotencyKey: randomUUID(), quick: true as const };
    const initial = await invoice(fixture);
    expect(initial.paymentStatus).toBe("unconfirmed");
    await expect(repository.pay(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
    await repository.confirmUnpaid(owner, { invoiceId: fixture.invoiceId, revision: initial.revision, checkRevision: 0,
      confirmed: true, confirmedOn: command.paidOn });
    await repository.pay(owner, command);
    await advance(fixture, [payment()]);
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualOperationKey: command.idempotencyKey });
    for (const repo of [repository, new PgCardsRepository(database, [], now)]) {
      await expect(repo.undoQuickPayment(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
    }
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
    expect((await pool.query("SELECT undone_at FROM quick_payments")).rows).toEqual([{ undone_at: null }]);
  });
  it("não troca um pagamento parcial do banco por recibo rápido de mesmo valor e dia", async () => {
    const fixture = await seed([payment("5000")]);
    repository = new PgCardsRepository(database, [fixture.sourceId], () => new Date("2027-01-08T12:00:00Z"));
    await synchronize(fixture);
    const command = { invoiceId: fixture.invoiceId, amountCents: 5_000n, paidOn: "2027-01-08", idempotencyKey: randomUUID(), quick: true as const };
    await expect(repository.pay(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 5_000n, paymentOrigin: "api" });
    expect(await evidence(fixture)).toMatchObject({ state: "recognized" });
    expect((await pool.query("SELECT * FROM quick_payments")).rows).toEqual([]);
  });
  it("o ajuste manual do total não libera marcação nem reversão se a fatura oficial ficar desatualizada", async () => {
    const fixture = await seed([]);
    await repository.setInvoiceOverride(owner, { invoiceId: fixture.invoiceId, revision: (await invoice(fixture)).revision, amountCents: 10_000n });
    await manualPay(fixture, 3_000n);
    const disabled = new PgCardsRepository(database, [], clock);
    const command = { invoiceId: fixture.invoiceId, amountCents: 7_000n, paidOn: today, idempotencyKey: randomUUID(), quick: true as const };
    expect((await disabled.workspace(owner, month, today)).invoices[0]).toMatchObject({
      current: false, needsReview: false, paymentStatus: "partial", remainingCents: 7_000n, quickPaymentBlocked: true,
    });
    await expect(disabled.pay(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
    await repository.pay(owner, command);
    await expect(disabled.undoQuickPayment(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
  });
  it("a pendência bancária impede o atalho mesmo com pagamento parcial e mantém o formulário disponível", async () => {
    const fixture = await seed([payment("8000")]);
    await manualPay(fixture, 3_000n);
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "review", invoiceId: fixture.invoiceId });
    expect(await invoice(fixture)).toMatchObject({
      current: true, needsReview: false, paymentStatus: "partial", remainingCents: 7_000n, quickPaymentBlocked: true,
    });
    const command = { invoiceId: fixture.invoiceId, amountCents: 7_000n, paidOn: today, idempotencyKey: randomUUID() };
    await expect(repository.pay(owner, { ...command, quick: true })).rejects.toMatchObject({ code: "card_payment_needs_review" });
    await repository.pay(owner, command);
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
  });
  it("uma pendência bancária posterior à marcação impede desfazer", async () => {
    const fixture = await seed([]);
    await manualPay(fixture, 3_000n);
    const command = { invoiceId: fixture.invoiceId, amountCents: 7_000n, paidOn: today, idempotencyKey: randomUUID(), quick: true as const };
    await repository.pay(owner, command);
    await advance(fixture, [payment("8000")]);
    await synchronize(fixture);
    expect(await invoice(fixture)).toMatchObject({ current: true, needsReview: false, paidCents: 10_000n, quickPaymentBlocked: true });
    await expect(repository.undoQuickPayment(owner, command)).rejects.toMatchObject({ code: "card_payment_needs_review" });
  });
  it("liquida N pelos pagamentos de N+1 sem quitar a publicação nem criar despesa", async () => {
    const fixture = await seed();
    await synchronize(fixture);
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, remainingCents: 0n, paymentStatus: "paid", paymentOrigin: "api", lastPaidOn: "2027-01-08", amountCents: 10_000n, month });
    expect((await repository.workspace(owner, "2027-02", today)).invoices.find(row => row.apiBillId === fixture.reportingBill)?.paidCents).toBe(0n);
    expect(await evidence(fixture)).toMatchObject({ state: "recognized", invoiceId: fixture.invoiceId, amountCents: 10_000n, manualDecision: false });
    expect((await pool.query("SELECT (SELECT count(*) FROM card_invoice_payments)::int AS local,(SELECT count(*) FROM bills)::int AS bills,(SELECT count(*) FROM budget_incomes)::int AS incomes")).rows).toEqual([{ local: 0, bills: 0, incomes: 0 }]);
  });
  it("soma liquidações parciais de IDs oficiais distintos e mantém centavos exatos", async () => {
    const fixture = await seed([payment("3000", "first-payment"), payment("7000", "second-payment", "2027-01-09")]);
    await synchronize(fixture);
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid", lastPaidOn: "2027-01-09" });
    expect((await repository.workspace(owner, month, today)).bankPayments?.map(row => row.state)).toEqual(["recognized", "recognized"]);
  });
  it("mantém a exatidão de uma liquidação bancária acima de 2^53 no PostgreSQL", async () => {
    const amount = 9_007_199_254_740_995n;
    const fixture = await seed([payment(amount.toString())]);
    await pool.query("UPDATE bank_statement_observations SET total_cents=$3::bigint WHERE owner_id=$1 AND bill_id=$2", [owner.ownerId, fixture.previousBill, amount.toString()]);
    await synchronize(fixture);
    expect(await invoice(fixture)).toMatchObject({ amountCents: amount, paidCents: amount, remainingCents: 0n, paymentStatus: "paid" });
    expect((await evidence(fixture)).amountCents).toBe(amount);
  });
  it("repetição e nova versão da mesma evidência não criam outro pagamento", async () => {
    const fixture = await seed();
    await synchronize(fixture);
    const first = await evidence(fixture);
    await repository.synchronizePayments(owner, [fixture.sourceId]);
    await advance(fixture, [payment()]);
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "recognized", revision: first.revision });
    expect((await pool.query("SELECT count(*)::int AS total FROM card_bank_payments")).rows).toEqual([{ total: 1 }]);
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
  });
  it("recibo manual anterior absorve a evidência única sem copiar a liquidação", async () => {
    const fixture = await seed();
    const key = await manualPay(fixture);
    await synchronize(fixture);
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentOrigin: "manual", paymentStatus: "paid" });
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualOperationKey: key });
    expect((await pool.query("SELECT count(*)::int AS total FROM card_invoice_payments")).rows).toEqual([{ total: 1 }]);
  });
  it("confirmação manual posterior substitui a contribuição API uma vez", async () => {
    const fixture = await seed();
    await synchronize(fixture);
    const key = await manualPay(fixture);
    await repository.pay(owner, { invoiceId: fixture.invoiceId, amountCents: 10_000n, paidOn: "2027-01-08", idempotencyKey: key });
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualDecision: true, manualOperationKey: key });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentOrigin: "manual", paymentStatus: "paid" });
  });
  it("datas divergentes preservam prioridade manual e aguardam associação explícita", async () => {
    const fixture = await seed();
    const key = await manualPay(fixture, 10_000n, "2027-01-07");
    await synchronize(fixture);
    const row = await evidence(fixture);
    expect(row.state).toBe("review");
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid", lastPaidOn: "2027-01-07" });
    await repository.resolveBankPayment(owner, { ...row, decision: "match_manual", invoiceId: fixture.invoiceId, manualOperationKey: key });
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualDecision: true });
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
  });
  it("não escolhe recibo manual por ordem quando há dois equivalentes", async () => {
    const fixture = await seed([payment("5000")]);
    await manualPay(fixture, 5_000n); await manualPay(fixture, 5_000n);
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "review", manualOperationKey: null });
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
  });
  it("ID bancário duplicado não é somado duas vezes nem escolhe uma obrigação", async () => {
    const fixture = await seed([payment("5000"), payment("5000")]);
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "review", invoiceId: null });
    expect((await invoice(fixture)).paidCents).toBe(0n);
    expect((await pool.query("SELECT count(*)::int AS total FROM card_bank_payments")).rows).toEqual([{ total: 1 }]);
  });
  it("mudança do payload preserva evidência aceita e pede revisão sem pagamento novo", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, [payment("9000", "official-payment-fixture", "2027-01-09")]); await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "review", amountCents: 10_000n, paidOn: "2027-01-08" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 0n, paymentStatus: "review", needsReview: true });
  });
  it("mostra a correção observada e aceita novo valor/data somente após decisão explícita", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, [payment("9000", "official-payment-fixture", "2027-01-09")]); await synchronize(fixture);
    const row = await evidence(fixture);
    expect(row).toMatchObject({ state: "review", amountCents: 10_000n, paidOn: "2027-01-08", observedAmountCents: 9_000n, observedPaidOn: "2027-01-09" });
    await repository.resolveBankPayment(owner, { ...row, decision: "recognize", invoiceId: fixture.invoiceId });
    expect(await evidence(fixture)).toMatchObject({ state: "recognized", manualDecision: true, amountCents: 9_000n, paidOn: "2027-01-09" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 9_000n, remainingCents: 1_000n, paymentStatus: "partial", lastPaidOn: "2027-01-09" });
    await advance(fixture, [payment("8500", "official-payment-fixture", "2027-01-10")]); await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "recognized", manualDecision: true, amountCents: 9_000n, observedAmountCents: 8_500n });
    expect((await invoice(fixture)).paidCents).toBe(9_000n);
  });
  it("outra correção enquanto já está em revisão invalida o formulário anterior", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, [payment("9000", "official-payment-fixture", "2027-01-09")]); await synchronize(fixture);
    const opened = await evidence(fixture);
    await advance(fixture, [payment("8500", "official-payment-fixture", "2027-01-10")]); await synchronize(fixture);
    const current = await evidence(fixture);
    expect(current.revision).toBeGreaterThan(opened.revision);
    await expect(repository.resolveBankPayment(owner, { ...opened, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_stale_revision" });
    await repository.resolveBankPayment(owner, { ...current, decision: "recognize", invoiceId: fixture.invoiceId });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 8_500n, lastPaidOn: "2027-01-10" });
  });
  it("a nova evidência não pode ser aceita acima do saldo e o registro anterior é preservado", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, [payment("10001", "official-payment-fixture", "2027-01-09")]); await synchronize(fixture);
    const row = await evidence(fixture);
    await expect(repository.resolveBankPayment(owner, { ...row, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_payment_exceeds_balance" });
    expect(await evidence(fixture)).toMatchObject({ state: "review", amountCents: 10_000n, paidOn: "2027-01-08", observedAmountCents: 10_001n });
    expect((await invoice(fixture)).paidCents).toBe(0n);
  });
  it("correção recebida antes de sincronizar o vínculo também rejeita formulário antigo", async () => {
    const fixture = await seed(); await synchronize(fixture);
    const opened = await evidence(fixture);
    await advance(fixture, [payment("9000", "official-payment-fixture", "2027-01-09")]);
    await expect(repository.resolveBankPayment(owner, { ...opened, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_stale_revision" });
    expect((await evidence(fixture)).amountCents).toBe(10_000n);
  });
  it("aceitação espera a gravação bancária concorrente e recusa a evidência antiga", async () => {
    const fixture = await seed(); await synchronize(fixture);
    const opened = await evidence(fixture);
    const writer = await pool.connect();
    let resolving: Promise<unknown> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      if (!Number.isInteger(pid)) throw new Error("Conexão PostgreSQL fictícia não identificada.");
      await writer.query("SELECT id FROM bank_sources WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner.ownerId, fixture.sourceId]);
      await writer.query("UPDATE bank_sources SET last_completed_version=2,lease_version=2 WHERE owner_id=$1 AND id=$2", [owner.ownerId, fixture.sourceId]);
      await writer.query("UPDATE bank_statement_observations SET observed_version=2 WHERE owner_id=$1 AND source_id=$2", [owner.ownerId, fixture.sourceId]);
      await writer.query("UPDATE bank_statement_observations SET payments=$3::jsonb WHERE owner_id=$1 AND bill_id=$2", [owner.ownerId, fixture.reportingBill, JSON.stringify([payment("9000", "official-payment-fixture", "2027-01-09")])]);
      resolving = repository.resolveBankPayment(owner, { ...opened, decision: "recognize", invoiceId: fixture.invoiceId }).then(() => "accepted", error => error);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await control!.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity a WHERE $1::int=ANY(pg_blocking_pids(a.pid)) AND a.query LIKE '%bank_sources%' AND a.query LIKE '%for share%') AS waiting", [pid]);
        if (result.rows[0]?.waiting === true) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await writer.query("COMMIT");
      expect(await resolving).toMatchObject({ code: "card_stale_revision" });
      expect(await evidence(fixture)).toMatchObject({ amountCents: 10_000n, manualDecision: false });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await resolving;
    }
  });
  it("não aceita silenciosamente o valor antigo quando uma correção fica indisponível", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, [payment("9000", "official-payment-fixture", "2027-01-09")]); await synchronize(fixture);
    const opened = await evidence(fixture);
    await advance(fixture, null); await synchronize(fixture);
    await expect(repository.resolveBankPayment(owner, { ...opened, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_bank_payment_unavailable" });
    expect(await evidence(fixture)).toMatchObject({ state: "review", amountCents: 10_000n, observedAmountCents: null });
    expect((await invoice(fixture)).paidCents).toBe(0n);
  });
  it("desaparecimento em snapshot completo pede revisão; falha de origem preserva o conhecido", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await pool.query("UPDATE bank_sources SET last_error='temporary_unavailable' WHERE owner_id=$1 AND id=$2", [owner.ownerId, fixture.sourceId]);
    await repository.synchronizePayments(owner, [fixture.sourceId]);
    expect((await evidence(fixture)).state).toBe("recognized");
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
    await advance(fixture, []); await synchronize(fixture);
    expect((await evidence(fixture)).state).toBe("review");
    expect((await invoice(fixture)).paidCents).toBe(0n);
  });
  it("payments null preserva o pagamento conhecido e informa a cobertura indisponível", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, null); await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "recognized", amountCents: 10_000n });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
    expect((await repository.workspace(owner, month, today)).notices).toContain("A consulta atual não trouxe novamente os detalhes de alguns pagamentos. Os registros conhecidos foram preservados; ausência de dados não foi tratada como ausência de pagamento.");
  });
  it("Bill fora da janela atual não apaga nem reabre uma liquidação conhecida", async () => {
    const fixture = await seed(); await synchronize(fixture);
    await advance(fixture, []);
    await pool.query("UPDATE bank_statement_observations SET observed_version=1 WHERE owner_id=$1 AND bill_id=$2", [owner.ownerId, fixture.reportingBill]);
    await synchronize(fixture);
    expect((await evidence(fixture)).state).toBe("recognized");
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
    expect((await repository.workspace(owner, month, today)).notices.some(notice => notice.includes("pagamentos") && notice.includes("preservados"))).toBe(true);
  });
  it("decisão manual de ignorar é CAS e não é revertida pela API", async () => {
    const fixture = await seed(); await synchronize(fixture);
    const row = await evidence(fixture);
    await repository.resolveBankPayment(owner, { ...row, decision: "ignore", invoiceId: null });
    await expect(repository.resolveBankPayment(owner, { ...row, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_stale_revision" });
    await advance(fixture, [payment("9000")]); await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "ignored", manualDecision: true, amountCents: 10_000n });
    expect((await invoice(fixture)).paidCents).toBe(0n);
  });
  it("sem ciclo anterior oficial não escolhe fatura pelo total; aceita vínculo explícito compatível", async () => {
    const fixture = await seed();
    await pool.query("DELETE FROM card_invoices WHERE owner_id=$1 AND id=$2", [owner.ownerId, fixture.invoiceId]);
    await pool.query("DELETE FROM bank_statement_observations WHERE owner_id=$1 AND bill_id=$2", [owner.ownerId, fixture.previousBill]);
    const target = await repository.createManualInvoice(owner, { cardId: fixture.cardId, month, amountCents: 10_000n, dueDate: "2027-01-10", closingDate: "2027-01-02", idempotencyKey: randomUUID() });
    await repository.synchronizePayments(owner, [fixture.sourceId]);
    const row = await evidence(fixture);
    expect(row).toMatchObject({ state: "review", invoiceId: null });
    await repository.resolveBankPayment(owner, { ...row, decision: "recognize", invoiceId: target.id });
    expect((await repository.workspace(owner, month, today)).invoices.find(invoice => invoice.id === target.id)).toMatchObject({ paidCents: 10_000n, apiBillId: null, manualAmountCents: 10_000n, paymentStatus: "paid" });
    const disabled = new PgCardsRepository(database, [], clock);
    const hidden = await disabled.workspace(owner, month, today);
    expect(hidden.bankPayments).toEqual([]);
    expect(hidden.invoices.find(invoice => invoice.id === target.id)).toMatchObject({
      current: true, needsReview: false, paidCents: 0n, paymentStatus: "unpaid", quickPaymentBlocked: true,
    });
    await expect(disabled.pay(owner, { invoiceId: target.id, amountCents: 10_000n, paidOn: today, idempotencyKey: randomUUID(), quick: true }))
      .rejects.toMatchObject({ code: "card_payment_needs_review" });
  });
  it("nega outro proprietário, outra conexão e fatura de cartão diferente", async () => {
    const fixture = await seed(); await synchronize(fixture);
    const row = await evidence(fixture);
    await expect(repository.resolveBankPayment(otherOwner, { ...row, decision: "ignore", invoiceId: null })).rejects.toMatchObject({ code: "card_bank_payment_not_found" });
    await expect(new PgCardsRepository(database, [], clock).resolveBankPayment(owner, { ...row, decision: "ignore", invoiceId: null })).rejects.toMatchObject({ code: "card_bank_payment_not_found" });
    const card = await repository.createCard(owner, { name: "Outro cartão fictício", idempotencyKey: randomUUID() });
    const other = await repository.createManualInvoice(owner, { cardId: card.id, month, amountCents: 10_000n, dueDate: "2027-01-10", idempotencyKey: randomUUID() });
    await expect(repository.resolveBankPayment(owner, { ...row, decision: "recognize", invoiceId: other.id })).rejects.toMatchObject({ code: "card_bank_payment_wrong_card" });
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
  });
  it("não reconhece valor acima do devido ou data futura", async () => {
    const fixture = await seed([payment("10001"), payment("100", "future-payment", "2027-04-01")]); await synchronize(fixture);
    expect((await evidence(fixture)).state).toBe("review");
    const future = await evidence(fixture, "future-payment");
    expect(future.state).toBe("review");
    await expect(repository.resolveBankPayment(owner, { ...future, decision: "recognize", invoiceId: fixture.invoiceId })).rejects.toMatchObject({ code: "card_bank_payment_invalid" });
    expect((await invoice(fixture)).paidCents).toBe(0n);
  });
  it("serializa confirmação manual concorrente com reconhecimento automático", async () => {
    const fixture = await seed();
    const key = randomUUID();
    await Promise.all([
      repository.synchronizePayments(owner, [fixture.sourceId]),
      repository.pay(owner, { invoiceId: fixture.invoiceId, amountCents: 10_000n, paidOn: "2027-01-08", idempotencyKey: key }),
    ]);
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualOperationKey: key });
  });
  it("duas sincronizações concorrentes geram uma evidência única", async () => {
    const fixture = await seed();
    await Promise.all([repository.synchronizePayments(owner, [fixture.sourceId]), repository.synchronizePayments(owner, [fixture.sourceId])]);
    expect((await pool.query("SELECT count(*)::int AS total FROM card_bank_payments")).rows).toEqual([{ total: 1 }]);
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
  });
  it("pagamentos independem de lease e conflito da planilha", async () => {
    const fixture = await seed();
    await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_until) VALUES($1,'fixture-sheet-busy',2027,0,'Plano','Plano fictício',clock_timestamp()+interval '60 seconds')", [owner.ownerId]);
    await repository.synchronizePayments(owner, [fixture.sourceId]);
    expect((await invoice(fixture)).paidCents).toBe(10_000n);
    await pool.query("DELETE FROM sheet_sources WHERE owner_id=$1", [owner.ownerId]);
  });
  it("recibo legado de conta vinculada é referenciado mesmo quando sua chave não é UUID", async () => {
    const fixture = await seed();
    const billId = await existingBill(fixture);
    await repository.reconcileBill(owner, { invoiceId: fixture.invoiceId, billId, confirmed: true });
    await synchronize(fixture);
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualOperationKey: "legacy-receipt-fixture" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, linkedBillId: billId });
    expect((await pool.query("SELECT count(*)::int AS total FROM card_invoice_payments")).rows).toEqual([{ total: 0 }]);
  });
  it("conta conciliada depois do reconhecimento também não duplica o pagamento", async () => {
    const fixture = await seed(); await synchronize(fixture);
    const billId = await existingBill(fixture);
    await repository.reconcileBill(owner, { invoiceId: fixture.invoiceId, billId, confirmed: true });
    expect(await evidence(fixture)).toMatchObject({ state: "matched_manual", manualDecision: true, manualOperationKey: "legacy-receipt-fixture" });
    expect(await invoice(fixture)).toMatchObject({ paidCents: 10_000n, linkedBillId: billId, paymentOrigin: "manual" });
  });
});
