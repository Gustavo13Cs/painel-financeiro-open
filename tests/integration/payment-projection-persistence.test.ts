import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgPaymentProjection, type ProjectionSettlement } from "@/modules/overview/infrastructure/pg-payment-projection";
import { PgBillsRepository } from "@/modules/bills/infrastructure/pg-bills-repository";

const owner = { ownerId: "projection-persistence-owner" }, other = { ownerId: "projection-persistence-other" };
const schema = `projection_test_${randomUUID().replaceAll("-", "")}`;
const month = "2027-01";
let control: Pool | undefined, pool: Pool, repository: PgPaymentProjection, bills: PgBillsRepository;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required.");
  control = new Pool({ connectionString, max: 1 });
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, max: 4, options: `-c search_path=${schema}` });
  const database = createDatabase(pool);
  await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });
  repository = new PgPaymentProjection(database); bills = new PgBillsRepository(database);
});
beforeEach(async () => {
  await pool.query("TRUNCATE payment_projection_settlements,bill_payments,card_invoice_bill_links,card_invoice_payments,card_invoices,payment_cards,bills,bill_categories CASCADE");
});
afterAll(async () => {
  await pool?.end();
  if (control) { try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await control.end(); } }
});

async function bill(context = owner, dueDate = "2027-01-10", amountCents = 10000n) {
  const id = randomUUID();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros') ON CONFLICT DO NOTHING", [context.ownerId]);
  await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Conta fictícia','outros',$3,$4)", [context.ownerId, id, amountCents.toString(), dueDate]);
  return id;
}
function cards(changes: Partial<ProjectionSettlement> = {}): ProjectionSettlement {
  return { key: `cards:${month}`, kind: "cards", billId: null, originMonth: month, scheduledMonth: "2027-02", revision: 0, ...changes };
}
async function billCommand(id: string, originMonth = month) {
  const row = (await repository.read(owner, originMonth)).bills.find(row => row.id === id)!;
  return { key: `bill:${id}`, kind: "bill" as const, billId: id, originMonth, scheduledMonth: "2027-02", revision: 0, expectedBillBasis: row.basis };
}
async function ledgerSnapshot() {
  return Promise.all(["bills", "bill_payments", "card_invoice_payments"].map(async table =>
    (await pool.query(`SELECT row_to_json(t)::text AS data FROM ${table} t ORDER BY 1`)).rows));
}
async function waitForBillWaiters(blockerPid: number, minimum: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    // The second row-lock waiter can be blocked by the first waiter's tuple lock,
    // rather than directly by the transaction holding the original bill lock.
    const result = await control!.query(`WITH RECURSIVE blocked(pid) AS (
      SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
      ) SELECT count(*)::int AS n FROM pg_stat_activity a JOIN blocked b ON b.pid=a.pid
      WHERE a.pid<>$1::int AND a.query ILIKE '%bills%' AND a.query ILIKE '%for update%'`, [blockerPid]);
    if (result.rows[0].n >= minimum) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("A operação fictícia não aguardou o bloqueio da conta.");
}

describe("persistência das exceções de pagamento projetado", () => {
  it("começa sem exceções, lê centavos exatos e não cria quitação ao adiar ou restaurar", async () => {
    const id = await bill(owner, "2027-01-10", 9007199254740993n);
    const initial = await repository.read(owner, month);
    expect(initial.settlements).toEqual([]);
    expect(initial.bills[0]).toMatchObject({ id, dueDate: "2027-01-10", amountCents: 9007199254740993n, payments: [] });
    const before = await ledgerSnapshot(), command = await billCommand(id);
    await repository.save(owner, command);
    await repository.save(owner, { ...command, scheduledMonth: month, revision: 1 });
    expect((await repository.read(owner, month)).settlements).toEqual([{ key: command.key, kind: "bill", billId: id, originMonth: month, scheduledMonth: month, revision: 2 }]);
    expect(await ledgerSnapshot()).toEqual(before);
  });

  it("isola leituras e gravações por proprietário e recusa referência desconhecida", async () => {
    const mine = await bill(), theirs = await bill(other), command = await billCommand(mine);
    expect((await repository.read(other, month)).bills.map(row => row.id)).toEqual([theirs]);
    await expect(repository.save(other, command)).rejects.toMatchObject({ code: "stale_payment_projection" });
    const unknown = randomUUID();
    await expect(repository.save(owner, { ...command, key: `bill:${unknown}`, billId: unknown })).rejects.toMatchObject({ code: "stale_payment_projection" });
    await expect(repository.save(owner, { ...command, key: "bill:invalid", billId: "invalid" })).rejects.toMatchObject({ code: "stale_payment_projection" });
    await expect(repository.save(owner, { ...command, originMonth: "2027-02" })).rejects.toMatchObject({ code: "stale_payment_projection" });
    await repository.save(owner, cards()); await repository.save(other, cards({ scheduledMonth: "2027-03" }));
    expect((await repository.read(owner, month)).settlements[0]?.scheduledMonth).toBe("2027-02");
    expect((await repository.read(other, month)).settlements[0]?.scheduledMonth).toBe("2027-03");
  });

  it("repetição concorrente avança uma revisão e CAS divergente aceita somente uma escolha", async () => {
    const initial = cards();
    await Promise.all([repository.save(owner, initial), repository.save(owner, initial)]);
    expect((await repository.read(owner, month)).settlements[0]).toMatchObject({ revision: 1, scheduledMonth: "2027-02" });
    const outcomes = await Promise.allSettled(["2027-03", "2027-04"].map(scheduledMonth => repository.save(owner, { ...initial, scheduledMonth, revision: 1 })));
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "stale_payment_projection" } });
    expect((await repository.read(owner, month)).settlements[0]?.revision).toBe(2);
    await expect(repository.save(owner, initial)).rejects.toMatchObject({ code: "stale_payment_projection" });
  });

  it("o mesmo destino após um ciclo ABA não ressuscita o comando antigo", async () => {
    const original = cards();
    await repository.save(owner, original);
    await repository.save(owner, { ...original, scheduledMonth: month, revision: 1 });
    const latest = { ...original, revision: 2 };
    await repository.save(owner, latest); await repository.save(owner, latest);
    expect((await repository.read(owner, month)).settlements[0]).toMatchObject({ revision: 3, scheduledMonth: "2027-02" });
    await expect(repository.save(owner, original)).rejects.toMatchObject({ code: "stale_payment_projection" });
    expect((await repository.read(owner, month)).settlements[0]?.revision).toBe(3);
  });

  it("pagamento real altera a base material e invalida até o reenvio imediato da escolha", async () => {
    const id = await bill(), command = await billCommand(id);
    await repository.save(owner, command);
    await bills.payBill(owner, { billId: id, amountCents: 2000n, paidOn: "2027-01-08", idempotencyKey: randomUUID() });
    await expect(repository.save(owner, command)).rejects.toMatchObject({ code: "stale_payment_projection" });
    const current = (await repository.read(owner, month)).bills[0]!;
    expect(current.basis).not.toBe(command.expectedBillBasis);
    expect(current.payments).toEqual([{ amountCents: 2000n, paidOn: "2027-01-08" }]);
    const before = await ledgerSnapshot();
    await repository.save(owner, { ...command, revision: 1, expectedBillBasis: current.basis });
    expect(await ledgerSnapshot()).toEqual(before);
  });

  it("a corrida com pagamento real aguarda a conta e rejeita o saldo antigo sem pagamento fictício", async () => {
    const id = await bill(), command = await billCommand(id), paymentKey = randomUUID();
    const blocker = await pool.connect();
    let payment: Promise<unknown> | undefined, projection: Promise<unknown> | undefined;
    try {
      await blocker.query("BEGIN");
      const blockerPid = Number((await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await blocker.query("SELECT id FROM bills WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner.ownerId, id]);
      payment = bills.payBill(owner, { billId: id, amountCents: 10000n, paidOn: "2027-01-09", idempotencyKey: paymentKey }).then(() => "paid", error => error);
      await waitForBillWaiters(blockerPid, 1);
      projection = repository.save(owner, command).then(() => "saved", error => error);
      await waitForBillWaiters(blockerPid, 2);
      await blocker.query("COMMIT");
      expect(await payment).toBe("paid");
      expect(await projection).toMatchObject({ code: "stale_payment_projection" });
      expect((await repository.read(owner, month)).settlements).toEqual([]);
      expect((await pool.query("SELECT idempotency_key,amount_cents::text AS amount,paid_on::text AS paid FROM bill_payments")).rows)
        .toEqual([{ idempotency_key: paymentKey, amount: "10000", paid: "2027-01-09" }]);
      expect((await pool.query("SELECT amount_cents::text AS amount,due_date::text AS due FROM bills WHERE id=$1", [id])).rows)
        .toEqual([{ amount: "10000", due: "2027-01-10" }]);
    } finally {
      await blocker.query("ROLLBACK"); blocker.release();
      await Promise.all([payment, projection]);
    }
  });

  it("lê toda a linha de pagamentos de uma exceção anterior, mesmo adiada além do mês selecionado", async () => {
    const prior = await bill(), current = await bill(owner, "2027-02-10"), ignoredPrior = await bill(owner, "2027-01-15"), future = await bill(owner, "2027-03-10");
    const command = await billCommand(prior);
    await repository.save(owner, { ...command, scheduledMonth: "2027-04" });
    await bills.payBill(owner, { billId: prior, amountCents: 2000n, paidOn: "2027-03-05", idempotencyKey: randomUUID() });
    await bills.payBill(owner, { billId: prior, amountCents: 1000n, paidOn: "2027-01-09", idempotencyKey: randomUUID() });
    await repository.save(owner, cards({ originMonth: "2027-03", key: "cards:2027-03", scheduledMonth: "2027-04" }));
    const result = await repository.read(owner, "2027-02");
    expect(result.bills.map(row => row.id)).toEqual([prior, current]);
    expect(result.bills.map(row => row.id)).not.toContain(ignoredPrior); expect(result.bills.map(row => row.id)).not.toContain(future);
    expect(result.bills[0]?.payments).toEqual([{ amountCents: 1000n, paidOn: "2027-01-09" }, { amountCents: 2000n, paidOn: "2027-03-05" }]);
    expect(result.settlements).toEqual([{ key: command.key, kind: "bill", billId: prior, originMonth: month, scheduledMonth: "2027-04", revision: 1 }]);
  });

  it("conta vinculada à fatura não participa da projeção nem aceita uma escolha antiga", async () => {
    const id = await bill(), command = await billCommand(id), card = randomUUID(), invoice = randomUUID();
    await pool.query("INSERT INTO payment_cards(owner_id,id,name) VALUES($1,$2,'Cartão fictício')", [owner.ownerId, card]);
    await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2027-01-01','2027-01-10',10000)", [owner.ownerId, invoice, card]);
    await pool.query("INSERT INTO card_invoice_bill_links(owner_id,invoice_id,bill_id) VALUES($1,$2,$3)", [owner.ownerId, invoice, id]);
    expect((await repository.read(owner, month)).bills).toEqual([]);
    await expect(repository.save(owner, command)).rejects.toMatchObject({ code: "stale_payment_projection" });
  });

  it("restrições do banco exigem proprietário, chave, meses e revisão coerentes", async () => {
    const id = await bill();
    const insert = "INSERT INTO payment_projection_settlements(owner_id,key,kind,bill_id,origin_month,scheduled_month,revision) VALUES($1,$2,$3,$4,$5,$6,$7)";
    const valid = [owner.ownerId, `bill:${id}`, "bill", id, "2027-01-01", "2027-02-01", 1];
    await expect(pool.query(insert, [other.ownerId, ...valid.slice(1)])).rejects.toMatchObject({ code: "23503" });
    const unknown = randomUUID();
    await expect(pool.query(insert, [owner.ownerId, `bill:${unknown}`, "bill", unknown, ...valid.slice(4)])).rejects.toMatchObject({ code: "23503" });
    for (const [position, value] of [[1, "wrong-key"], [2, "unknown"], [4, "2026-12-01"], [4, "2027-01-02"], [5, "2026-12-01"], [5, "2027-02-02"], [5, "2100-01-01"], [6, 0]] as const) {
      const invalid = [...valid]; invalid[position] = value;
      await expect(pool.query(insert, invalid)).rejects.toMatchObject({ code: "23514" });
    }
    await pool.query(insert, valid);
    await expect(pool.query(insert, valid)).rejects.toMatchObject({ code: "23505" });
  });

  it.each([
    { key: "cards:2027-02" }, { billId: randomUUID() }, { originMonth: "2026-12", key: "cards:2026-12" },
    { scheduledMonth: "2026-12" }, { scheduledMonth: "2100-01" }, { revision: -1 }, { revision: 1.5 },
  ])("recusa comando inválido sem gravação: %o", async changes => {
    await expect(repository.save(owner, cards(changes))).rejects.toMatchObject({ code: "invalid_payment_projection" });
    expect((await repository.read(owner, month)).settlements).toEqual([]);
  });
});
