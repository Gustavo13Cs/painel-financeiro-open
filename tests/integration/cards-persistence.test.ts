import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { upgradeSnapshot } from "../support/upgrade-snapshot";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgCardsRepository } from "@/modules/cards/infrastructure/pg-cards-repository";
import { BillsService } from "@/modules/bills/application/bills-service";
import { PgBillsRepository } from "@/modules/bills/infrastructure/pg-bills-repository";
import { createDatabase } from "@/server/db/client";

const ownerA = { ownerId: "cards-owner-fixture-a" }, ownerB = { ownerId: "cards-owner-fixture-b" };
const schema = `cards_test_${randomUUID().replaceAll("-", "")}`;
const migrationOptions = { migrationsFolder: "drizzle", migrationsSchema: schema };
const clock = () => new Date("2027-03-15T15:00:00.000Z");
const month = "2027-01", today = "2027-03-15";
let control: Pool | undefined, pool: Pool;
let database: ReturnType<typeof createDatabase>, repository: PgCardsRepository;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Use TEST_DATABASE_URL do banco dedicado painel_test com dados fictícios.");
  control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, migrationOptions);
});
beforeEach(async () => {
  await pool.query("TRUNCATE card_payment_signals,quick_payments,card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,expense_month_coverage,expense_budget_targets,bill_expense_details,manual_purchases,purchase_adjustments,bank_purchase_observations,card_invoice_bill_links,card_invoice_payments,card_invoices,card_month_coverage,payment_cards,bank_open_previews,bank_statement_observations,bank_sources,bill_payments,bills,bill_categories,finance_sheet_extras,sheet_plan_cells,sheet_sources");
  repository = new PgCardsRepository(database, [], clock);
});
afterAll(async () => {
  await pool?.end();
  if (control) {
    try { await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await control.end(); }
  }
});

const createInput = () => ({ name: "Cartão fictício", closingDay: 2, dueDay: 10, idempotencyKey: randomUUID() });
async function manual(amountCents = 10_000n, selectedMonth = month) {
  const card = await repository.createCard(ownerA, createInput());
  const input = { cardId: card.id, month: selectedMonth, amountCents, dueDate: `${selectedMonth}-10`, idempotencyKey: randomUUID() };
  const invoice = await repository.createManualInvoice(ownerA, input);
  return { card, invoice, input };
}
async function view(id: string, selectedMonth = month) {
  const result = (await repository.workspace(ownerA, selectedMonth, today)).invoices.find(invoice => invoice.id === id);
  if (!result) throw new Error("Fatura fictícia ausente.");
  return result;
}
async function source(owner = ownerA) {
  const id = randomUUID();
  await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,clock_timestamp(),1,1)", [owner.ownerId, id, randomUUID()]);
  repository = new PgCardsRepository(database, [id], clock);
  return id;
}
async function official(sourceId: string, changes: { accountId?: string; billId?: string; dueDate?: string; amount?: bigint; version?: number } = {}) {
  const accountId = changes.accountId ?? randomUUID(), billId = changes.billId ?? randomUUID();
  await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
    VALUES($1,$2,$3,$4,'Cartão integrado fictício',$5,'100.00',false,'BRL',$6,'2027-01-02',clock_timestamp(),$7)`,
  [ownerA.ownerId, sourceId, accountId, billId, String(changes.amount ?? 10_000n), changes.dueDate ?? "2027-01-10", changes.version ?? 1]);
  return { accountId, billId };
}
async function manualBill(amountCents = 10_000n, paidCents = 0n, owner = ownerA) {
  const id = randomUUID();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros') ON CONFLICT DO NOTHING", [owner.ownerId]);
  await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Fatura cadastrada manualmente','outros',$3,'2027-01-10')", [owner.ownerId, id, String(amountCents)]);
  if (paidCents > 0n) await pool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) VALUES($1,$2,$3,$4,'2027-01-08')", [owner.ownerId, id, randomUUID(), String(paidCents)]);
  return id;
}
async function sheet(state: "synced" | "pending" | "conflict" = "synced", busy = false) {
  const id = randomUUID();
  await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label,lease_until) VALUES($1,$2,'spreadsheet-ficticio',2027,0,'Gastos Mensais','Plano fictício',CASE WHEN $3 THEN clock_timestamp()+interval '60 seconds' ELSE NULL END)", [ownerA.ownerId, id, busy]);
  await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01','cartao','Cartão','expense','cartao','D2',10000,10000,10000,true,$3)", [ownerA.ownerId, id, state]);
  return id;
}

describe("marcar como pago e desfazer", () => {
  const quick = (amountCents: bigint) => ({ amountCents, paidOn: today, idempotencyKey: randomUUID(), quick: true as const });

  it("quita só o saldo da compra sem cartão e desfaz apenas a marcação, inclusive com reenvios", async () => {
    const bills = new BillsService(new PgBillsRepository(database), clock);
    const billId = await manualBill(10_000n, 2_000n);
    await pool.query("UPDATE bills SET purchase_date='2026-12-20' WHERE id=$1", [billId]);
    const command = { billId, ...quick(8_000n) };
    await expect(bills.pay(ownerA, { ...command, paidOn: "2027-03-14" })).rejects.toMatchObject({ code: "invalid_quick_payment" });
    await expect(bills.pay(ownerA, { ...command, amountCents: 7_999n })).rejects.toMatchObject({ code: "stale_quick_payment" });
    await Promise.all([bills.pay(ownerA, command), bills.pay(ownerA, { ...command, idempotencyKey: command.idempotencyKey.toUpperCase() })]);
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 10_000n, purchase: { purchaseDate: "2026-12-20" } }]);
    await expect(bills.undoQuickPayment(ownerB, command)).rejects.toMatchObject({ code: "stale_quick_payment" });
    await expect(bills.undoQuickPayment(ownerA, { ...command, billId: randomUUID() })).rejects.toMatchObject({ code: "stale_quick_payment" });
    await Promise.all([bills.undoQuickPayment(ownerA, command), bills.undoQuickPayment(ownerA, command)]);
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 2_000n, remainingCents: 8_000n, budgetMonth: month }]);
    expect((await pool.query("SELECT amount_cents, paid_on::text, undone_at IS NOT NULL AS undone FROM quick_payments")).rows)
      .toEqual([{ amount_cents: "8000", paid_on: today, undone: true }]);
    await expect(bills.pay(ownerA, command)).rejects.toMatchObject({ code: "quick_payment_undone" });
    await expect(repository.pay(ownerA, { ...command, invoiceId: (await manual()).invoice.id, quick: undefined }))
      .rejects.toMatchObject({ code: "quick_payment_undone" });
    await bills.pay(ownerA, { billId, ...quick(8_000n) });
    await bills.undoQuickPayment(ownerA, command);
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 10_000n }]);
  });

  it("preserva o pagamento parcial da fatura e reserva a chave após desfazer", async () => {
    const { invoice } = await manual();
    const partial = { invoiceId: invoice.id, amountCents: 1_000n, paidOn: today, idempotencyKey: randomUUID() };
    await repository.pay(ownerA, partial);
    await expect(repository.undoQuickPayment(ownerA, partial)).rejects.toMatchObject({ code: "stale_quick_payment" });
    await expect(repository.pay(ownerA, { ...partial, quick: true })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    const command = { invoiceId: invoice.id, ...quick(9_000n) };
    await expect(repository.pay(ownerA, { ...command, amountCents: 8_999n })).rejects.toMatchObject({ code: "stale_quick_payment" });
    await Promise.all([repository.pay(ownerA, command), repository.pay(ownerA, command)]);
    expect(await view(invoice.id)).toMatchObject({ paidCents: 10_000n, paymentStatus: "paid" });
    await expect(repository.undoQuickPayment(ownerB, command)).rejects.toMatchObject({ code: "stale_quick_payment" });
    await Promise.all([repository.undoQuickPayment(ownerA, command), repository.undoQuickPayment(ownerA, command)]);
    expect(await view(invoice.id)).toMatchObject({ paidCents: 1_000n, remainingCents: 9_000n, paymentStatus: "partial" });
    await expect(repository.pay(ownerA, command)).rejects.toMatchObject({ code: "quick_payment_undone" });
    await expect(new PgBillsRepository(database).payBill(ownerA, { ...command, billId: await manualBill(), quick: undefined }))
      .rejects.toMatchObject({ code: "quick_payment_undone" });
  });

  it("serializa a mesma chave em contas e cartões, sem cruzar proprietários", async () => {
    const bills = new BillsService(new PgBillsRepository(database), clock);
    const command = quick(10_000n);
    const billId = await manualBill(), invoiceId = (await manual()).invoice.id;
    const results = await Promise.allSettled([
      bills.pay(ownerA, { ...command, billId }),
      repository.pay(ownerA, { ...command, invoiceId }),
    ]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect((await bills.list(ownerA, month, today))[0]!.paidCents + (await view(invoiceId)).paidCents).toBe(10_000n);
    const otherBill = await manualBill(10_000n, 0n, ownerB);
    await bills.pay(ownerB, { ...command, billId: otherBill });
    expect((await pool.query("SELECT owner_id FROM quick_payments")).rows).toHaveLength(2);
  });

  it("recusa desfazer após vínculo da conta e impede segunda marcação concorrente da fatura", async () => {
    const bills = new BillsService(new PgBillsRepository(database), clock);
    const billCommand = { billId: await manualBill(), ...quick(10_000n) };
    await bills.pay(ownerA, billCommand);
    const { invoice } = await manual(15_000n);
    await repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId: billCommand.billId, confirmed: true });
    await expect(bills.undoQuickPayment(ownerA, billCommand)).rejects.toMatchObject({ code: "bill_linked_to_card" });
    const commands = [quick(5_000n), quick(5_000n)].map(row => ({ ...row, invoiceId: invoice.id }));
    const results = await Promise.allSettled(commands.map(command => repository.pay(ownerA, command)));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    const saved = commands[results.findIndex(row => row.status === "fulfilled")]!;
    expect(await view(invoice.id)).toMatchObject({ paidCents: 15_000n });
    await repository.undoQuickPayment(ownerA, saved);
    expect(await view(invoice.id)).toMatchObject({ paidCents: 10_000n });
  });
});

describe("cartões, faturas e liquidações no PostgreSQL dedicado", () => {
  it("atualiza 0006→0007 sem alterar contas, pagamentos, Sheets ou observações pré-existentes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cards-upgrade-"));
    const upgradeSchema = `cards_upgrade_${randomUUID().replaceAll("-", "")}`;
    let upgradePool: Pool | undefined;
    try {
      const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8")) as { entries: { tag: string }[] };
      const entries = journal.entries.slice(0, 7);
      expect(entries.at(-1)?.tag).toBe("0006_unified_month_2027");
      await mkdir(join(directory, "meta"));
      await writeFile(join(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
      await Promise.all(entries.map(entry => copyFile(join("drizzle", `${entry.tag}.sql`), join(directory, `${entry.tag}.sql`))));
      await control!.query(`CREATE SCHEMA "${upgradeSchema}"`);
      upgradePool = new Pool({ connectionString: process.env.TEST_DATABASE_URL!, options: `-c search_path=${upgradeSchema}` });
      const upgradeDatabase = createDatabase(upgradePool);
      await migrate(upgradeDatabase, { migrationsFolder: directory, migrationsSchema: upgradeSchema });
      await upgradePool.query("INSERT INTO bill_categories(owner_id,code) VALUES('upgrade-fixture','outros')");
      const bill = randomUUID(), bank = randomUUID(), plan = randomUUID();
      await upgradePool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES('upgrade-fixture',$1,'Conta fictícia','outros',12345,'2027-01-10')", [bill]);
      await upgradePool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) VALUES('upgrade-fixture',$1,'upgrade-payment',2345,'2027-01-09')", [bill]);
      await upgradePool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES('upgrade-fixture','Renda fictícia',50000,'2027-01-01')");
      await upgradePool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES('upgrade-fixture',$1,'sheet-upgrade-ficticio',2027,0,'Gastos Mensais','Plano fictício')", [plan]);
      await upgradePool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES('upgrade-fixture',$1,2027,'2027-01-01','cartao','Cartão','expense','cartao','D2',10000,10000,10000,true,'synced')", [plan]);
      await upgradePool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents) VALUES('upgrade-fixture','2027-01-01','other-cards',0)");
      await upgradePool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_completed_version,lease_version) VALUES('upgrade-fixture',$1,'nubank',$2,1,1)", [bank, randomUUID()]);
      await upgradePool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,observed_at,observed_version) VALUES('upgrade-fixture',$1,$2,$3,'Fatura fictícia',12346,'123.456',true,'BRL','2027-01-10',clock_timestamp(),1)", [bank, randomUUID(), randomUUID()]);
      const snapshot = await upgradeSnapshot(upgradePool, ["bills", "bill_payments", "budget_incomes", "sheet_sources", "sheet_plan_cells", "finance_month_settings", "bank_sources", "bank_statement_observations"]);
      const previous = await snapshot();
      await migrate(upgradeDatabase, { migrationsFolder: "drizzle", migrationsSchema: upgradeSchema });
      await migrate(upgradeDatabase, { migrationsFolder: "drizzle", migrationsSchema: upgradeSchema });
      expect(await snapshot()).toEqual(previous);
      expect((await upgradePool.query("SELECT count(*) AS count FROM __drizzle_migrations")).rows).toEqual([{ count: currentMigrationCount }]);
      expect(await new PgCardsRepository(upgradeDatabase).workspace({ ownerId: "upgrade-fixture" }, month, today)).toMatchObject({ cards: [], invoices: [], linkedBillIds: [] });
    } finally {
      await upgradePool?.end();
      await control!.query(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
      const target = resolve(directory), prefix = resolve(tmpdir()) + sep;
      if (!target.startsWith(prefix) || !target.split(sep).at(-1)?.startsWith("cards-upgrade-")) throw new Error("Diretório temporário inesperado.");
      await rm(target, { recursive: true, force: true });
    }
  });
  it("migra vazio e reaplica preservando fatura, pagamento e dados manuais", async () => {
    const { invoice } = await manual();
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 100n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    const previous = await view(invoice.id);
    await migrate(database, migrationOptions);
    expect(await view(invoice.id)).toEqual(previous);
    expect((await pool.query("SELECT count(*) AS count FROM __drizzle_migrations")).rows).toEqual([{ count: currentMigrationCount }]);
  });
  it("cria cartão uma vez em concorrência, preserva o recibo após editar e rejeita payload diferente", async () => {
    const input = createInput();
    const [first, second] = await Promise.all([repository.createCard(ownerA, input), repository.createCard(ownerA, input)]);
    expect(first.id).toBe(second.id);
    await repository.updateCard(ownerA, { cardId: first.id, name: "Nome alterado", revision: 1 });
    expect(await repository.createCard(ownerA, input)).toMatchObject({ id: first.id, name: "Nome alterado", revision: 2 });
    await expect(repository.createCard(ownerA, { ...input, name: "Outro payload" })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    expect((await repository.workspace(ownerA, month, today)).cards).toHaveLength(1);
  });
  it("CAS do cadastro não perde edição concorrente e nunca altera vínculo bancário", async () => {
    const card = await repository.createCard(ownerA, createInput());
    const results = await Promise.allSettled(["Primeiro", "Segundo"].map(name => repository.updateCard(ownerA, { cardId: card.id, name, revision: 1 })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "card_stale_revision" }) }));
    expect((await repository.workspace(ownerA, month, today)).cards[0]).toMatchObject({ sourceId: null, accountId: null, revision: 2 });
  });
  it("isola cadastro, fatura, liquidação e conciliação por proprietário", async () => {
    const { card, invoice, input } = await manual();
    expect(await repository.workspace(ownerB, month, today)).toMatchObject({ cards: [], invoices: [], linkedBillIds: [] });
    await expect(repository.createManualInvoice(ownerB, { ...input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "card_not_found" });
    await expect(repository.pay(ownerB, { invoiceId: invoice.id, amountCents: 1n, paidOn: "2027-01-10", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "card_invoice_not_found" });
    await expect(repository.updateCard(ownerB, { cardId: card.id, name: "Intruso", revision: 1 })).rejects.toMatchObject({ code: "card_stale_revision" });
    const billId = await manualBill(100n, 0n, ownerB);
    await expect(repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true })).rejects.toMatchObject({ code: "card_bill_not_found" });
    expect((await view(invoice.id)).paidCents).toBe(0n);
  });
  it("recibo imutável da criação da fatura suporta replay depois de override", async () => {
    const { invoice, input } = await manual();
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 20_000n, revision: 1 });
    expect(await repository.createManualInvoice(ownerA, input)).toEqual(invoice);
    await expect(repository.createManualInvoice(ownerA, { ...input, amountCents: 30_000n })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    await expect(repository.createManualInvoice(ownerA, { ...input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "card_invoice_exists" });
    expect((await view(invoice.id)).amountCents).toBe(20_000n);
  });
  it("nega data inválida, mês divergente, pagamento futuro e remoção de valor sem API", async () => {
    const { invoice, input } = await manual();
    await expect(repository.createManualInvoice(ownerA, { ...input, dueDate: "2027-02-30" })).rejects.toMatchObject({ code: "invalid_date" });
    await expect(repository.createManualInvoice(ownerA, { ...input, dueDate: "2027-02-10" })).rejects.toMatchObject({ code: "card_invalid_data" });
    await expect(repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: null, revision: 1 })).rejects.toMatchObject({ code: "card_official_unavailable" });
    await expect(repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 1n, paidOn: "2027-03-16", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "card_invalid_data" });
    expect((await view(invoice.id)).paidCents).toBe(0n);
  });
  it("serializa pagamentos parciais, recusa excesso e aceita replay depois de quitar", async () => {
    const { invoice } = await manual();
    const inputs = [randomUUID(), randomUUID()].map(idempotencyKey => ({ invoiceId: invoice.id, amountCents: 6_000n, paidOn: "2027-01-10", idempotencyKey }));
    const results = await Promise.allSettled(inputs.map(input => repository.pay(ownerA, input)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "card_payment_exceeds_balance" }) }));
    const final = { invoiceId: invoice.id, amountCents: 4_000n, paidOn: "2027-01-11", idempotencyKey: randomUUID() };
    await repository.pay(ownerA, final);
    await repository.pay(ownerA, final);
    expect(await view(invoice.id)).toMatchObject({ paidCents: 10_000n, remainingCents: 0n, paymentStatus: "paid" });
    await expect(repository.pay(ownerA, { ...final, amountCents: 1n })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments")).rows).toEqual([{ count: "2" }]);
  });
  it("chave de pagamento não pode ser reutilizada simultaneamente em outra fatura", async () => {
    const first = await manual(), second = await manual();
    const idempotencyKey = randomUUID();
    const results = await Promise.allSettled([first, second].map(({ invoice }) => repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 100n, paidOn: "2027-01-10", idempotencyKey })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "card_idempotency_conflict" }) }));
    expect((await pool.query("SELECT sum(amount_cents)::text AS total FROM card_invoice_payments")).rows).toEqual([{ total: "100" }]);
  });
  it("mantém exatidão acima de 2^53 e reconhece excesso após ajuste manual", async () => {
    const total = 9_007_199_254_740_995n;
    const { invoice } = await manual(total);
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: total, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: total - 1n, revision: 2 });
    expect(await view(invoice.id)).toMatchObject({ amountCents: total - 1n, paidCents: total, overpaidCents: 1n, paymentStatus: "review", needsReview: true });
  });
  it("recusa conciliar uma compra sem cartão mesmo com valor e vencimento iguais aos da fatura", async () => {
    const { invoice, input } = await manual();
    const bills = new PgBillsRepository(database);
    await bills.createBill(ownerA, {
      description: "Compra fictícia", categoryId: "outros", amountCents: input.amountCents, dueDate: input.dueDate,
      purchase: { purchaseDate: "2026-12-28", payee: null }, idempotencyKey: randomUUID(),
    });
    const [bill] = await bills.listBills(ownerA, month, today);
    await bills.payBill(ownerA, { billId: bill!.id, amountCents: 2_000n, paidOn: "2027-01-08", idempotencyKey: randomUUID() });
    await expect(repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId: bill!.id, confirmed: true }))
      .rejects.toMatchObject({ code: "card_bill_direct_purchase" });
    expect(await view(invoice.id)).toMatchObject({ linkedBillId: null, paidCents: 0n, remainingCents: 10_000n });
    expect(await bills.listBills(ownerA, month, today)).toMatchObject([{ id: bill!.id, paidCents: 2_000n }]);
  });
  it("concilia uma vez usando os pagamentos originais sem copiar ou apagar a conta", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(10_000n, 2_000n);
    await repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true });
    await repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true });
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 1_000n, paidOn: "2027-01-11", idempotencyKey: randomUUID() });
    expect(await view(invoice.id)).toMatchObject({ paidCents: 3_000n, remainingCents: 7_000n, linkedBillId: billId });
    expect((await repository.workspace(ownerA, month, today)).linkedBillIds).toEqual([billId]);
    expect((await pool.query("SELECT (SELECT count(*) FROM bills)::int AS bills,(SELECT count(*) FROM bill_payments)::int AS old_payments,(SELECT count(*) FROM card_invoice_payments)::int AS new_payments")).rows)
      .toEqual([{ bills: 1, old_payments: 1, new_payments: 1 }]);
    const [original] = (await pool.query("SELECT idempotency_key FROM bill_payments WHERE bill_id=$1", [billId])).rows as { idempotency_key: string }[];
    await new PgBillsRepository(database).payBill(ownerA, { billId, amountCents: 2_000n, paidOn: "2027-01-08", idempotencyKey: original!.idempotency_key });
    await expect(new PgBillsRepository(database).payBill(ownerA, { billId, amountCents: 1n, paidOn: "2027-01-11", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "bill_linked_to_card" });
  });
  it("conciliação 1:1 recusa soma de pagamentos acima do total e reverte todo vínculo", async () => {
    const { invoice } = await manual();
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 6_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    const billId = await manualBill(10_000n, 5_000n);
    await expect(repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true })).rejects.toMatchObject({ code: "card_payment_exceeds_balance" });
    expect((await repository.workspace(ownerA, month, today)).linkedBillIds).toEqual([]);
    expect((await view(invoice.id)).paidCents).toBe(6_000n);
  });
  it("liquidação concorrente com conciliação nunca excede o saldo combinado", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(10_000n, 5_000n);
    const results = await Promise.allSettled([
      repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 6_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() }),
      repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await view(invoice.id)).paidCents <= 10_000n).toBe(true);
  });
  it("payBill antigo concorrente com vínculo respeita a ordem bill→invoice", async () => {
    const { invoice } = await manual();
    const billId = await manualBill();
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 6_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    const results = await Promise.allSettled([
      new PgBillsRepository(database).payBill(ownerA, { billId, amountCents: 5_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() }),
      repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const result = await view(invoice.id);
    expect(result.paidCents <= 10_000n).toBe(true);
    expect(result.overpaidCents).toBe(0n);
  });
  it("reenvio do recibo antigo pela fatura vinculada não copia a liquidação", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(10_000n, 2_000n);
    const [receipt] = (await pool.query("SELECT idempotency_key FROM bill_payments WHERE bill_id=$1", [billId])).rows as { idempotency_key: string }[];
    await repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true });
    const payment = { invoiceId: invoice.id, amountCents: 2_000n, paidOn: "2027-01-08", idempotencyKey: receipt!.idempotency_key };
    await repository.pay(ownerA, payment);
    await repository.pay(ownerA, { ...payment, idempotencyKey: payment.idempotencyKey.toUpperCase() });
    await expect(repository.pay(ownerA, { ...payment, amountCents: 3_000n })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    await expect(repository.pay(ownerA, { ...payment, paidOn: "2027-01-09" })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    expect(await view(invoice.id)).toMatchObject({ paidCents: 2_000n, remainingCents: 8_000n });
    expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments")).rows).toEqual([{ count: "0" }]);
    expect((await pool.query("SELECT count(*) AS count FROM bill_payments")).rows).toEqual([{ count: "1" }]);
  });
  it("recibo antigo sem vínculo não pode financiar outra obrigação com a mesma chave", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(10_000n, 2_000n);
    const [receipt] = (await pool.query("SELECT idempotency_key FROM bill_payments WHERE bill_id=$1", [billId])).rows as { idempotency_key: string }[];
    await expect(repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 2_000n, paidOn: "2027-01-08", idempotencyKey: receipt!.idempotency_key }))
      .rejects.toMatchObject({ code: "card_idempotency_conflict" });
    expect((await view(invoice.id)).paidCents).toBe(0n);
  });
  it("namespace compartilhado admite apenas um commit entre payBill e payCard concorrentes", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(), idempotencyKey = randomUUID();
    const results = await Promise.allSettled([
      new PgBillsRepository(database).payBill(ownerA, { billId, amountCents: 500n, paidOn: "2027-01-10", idempotencyKey }),
      repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 500n, paidOn: "2027-01-10", idempotencyKey }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await pool.query("SELECT (SELECT count(*) FROM bill_payments)+(SELECT count(*) FROM card_invoice_payments) AS count")).rows).toEqual([{ count: "1" }]);
  });
  it("recusa conciliação de estado antigo com a mesma operação nos dois ledgers", async () => {
    const { invoice } = await manual();
    const billId = await manualBill(10_000n, 2_000n);
    const [receipt] = (await pool.query("SELECT idempotency_key FROM bill_payments WHERE bill_id=$1", [billId])).rows as { idempotency_key: string }[];
    await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,2000,'2027-01-08')", [ownerA.ownerId, receipt!.idempotency_key, invoice.id]);
    await expect(repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true })).rejects.toMatchObject({ code: "card_idempotency_conflict" });
    expect((await repository.workspace(ownerA, month, today)).linkedBillIds).toEqual([]);
    expect((await view(invoice.id)).paidCents).toBe(2_000n);
  });
  it("bloqueia alterações de projeção durante lease Sheets mas permite registrar pagamento", async () => {
    const { invoice } = await manual();
    await sheet("synced", true);
    await expect(repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 20_000n, revision: 1 })).rejects.toMatchObject({ code: "sheet_sync_busy" });
    await expect(repository.confirmCoverage(ownerA, { month, confirmed: true, revision: 0 })).rejects.toMatchObject({ code: "sheet_sync_busy" });
    await expect(repository.createCard(ownerA, createInput())).rejects.toMatchObject({ code: "sheet_sync_busy" });
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 100n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    expect((await view(invoice.id)).amountCents).toBe(10_000n);
  });
  it.each(["pending", "conflict"] as const)("preserva projeção quando Cartão está %s", async state => {
    const { invoice } = await manual();
    await sheet(state);
    await expect(repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 20_000n, revision: 1 })).rejects.toMatchObject({ code: "sheet_adjustment_pending" });
    await expect(repository.confirmCoverage(ownerA, { month, confirmed: true, revision: 0 })).rejects.toMatchObject({ code: "sheet_adjustment_pending" });
    expect((await view(invoice.id)).revision).toBe(1);
  });
  it("confirma lista atual de cartões e invalida cobertura quando um novo é cadastrado", async () => {
    await manual();
    await repository.confirmCoverage(ownerA, { month, confirmed: true, revision: 0 });
    expect((await repository.workspace(ownerA, month, today)).coverage).toMatchObject({ confirmed: true, revision: 1 });
    await repository.createCard(ownerA, createInput());
    const changed = await repository.workspace(ownerA, month, today);
    expect(changed.coverage).toMatchObject({ confirmed: true, revision: 1 });
    expect(changed.coverage.cardIds).toHaveLength(1);
    expect(changed.cards).toHaveLength(2);
    await repository.confirmCoverage(ownerA, { month, confirmed: true, revision: 1 });
    expect((await repository.workspace(ownerA, month, today)).coverage).toMatchObject({ confirmed: true, revision: 2 });
    await expect(repository.confirmCoverage(ownerA, { month, confirmed: false, revision: 1 })).rejects.toMatchObject({ code: "card_coverage_stale" });
  });
  it("sincroniza observações locais uma vez sem mudar raw nem inferir pagamento", async () => {
    const sourceId = await source();
    await official(sourceId);
    const raw = (await pool.query("SELECT * FROM bank_statement_observations")).rows;
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const first = await repository.workspace(ownerA, month, today);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect(await repository.workspace(ownerA, month, today)).toEqual(first);
    expect(first.cards).toHaveLength(1);
    expect(first.invoices[0]).toMatchObject({ amountCents: 10_000n, paidCents: 0n, paymentStatus: "unconfirmed", overdue: false, current: true, needsReview: false });
    expect((await pool.query("SELECT * FROM bank_statement_observations")).rows).toEqual(raw);
  });
  it("fatura histórica sem situação confirmada não vira dívida atrasada em outro mês", async () => {
    const sourceId = await source();
    await official(sourceId, { dueDate: "2026-01-10" });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await repository.workspace(ownerA, month, today)).invoices).toEqual([]);
    await pool.query("UPDATE bank_sources SET last_error='bank_provider_unavailable'");
    expect((await repository.workspace(ownerA, month, today)).invoices).toEqual([]);
    expect((await repository.workspace(ownerA, "2026-01", today)).invoices[0]).toMatchObject({ paymentStatus: "review", overdue: false });
  });
  it("exibe o total oficial no mês original sem presumir ausência de pagamento", async () => {
    const sourceId = await source();
    await official(sourceId, { dueDate: "2026-01-10" });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await repository.workspace(ownerA, "2026-01", today)).invoices[0]).toMatchObject({
      amountCents: 10_000n, remainingCents: 10_000n, paidCents: 0n,
      paymentStatus: "unconfirmed", overdue: false, needsReview: false,
    });
  });
  it("primeiro pagamento explícito estabelece acompanhamento local parcial sem criar despesa", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 2_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    expect(await view(invoice.id)).toMatchObject({ paidCents: 2_000n, remainingCents: 8_000n, paymentStatus: "partial", overdue: true });
    expect((await repository.workspace(ownerA, "2027-02", today)).invoices[0]).toMatchObject({ id: invoice.id, paymentStatus: "partial" });
    expect((await pool.query("SELECT count(*) AS count FROM bills")).rows).toEqual([{ count: "0" }]);
  });
  it("override positivo altera valor sem confirmar pagamento; zero continua sem valor a pagar", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 20_000n, revision: 1 });
    expect(await view(invoice.id)).toMatchObject({ amountCents: 20_000n, paymentStatus: "unconfirmed", overdue: false, needsReview: false });
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 0n, revision: 2 });
    expect(await view(invoice.id)).toMatchObject({ amountCents: 0n, paymentStatus: "no-debt", overdue: false, needsReview: false });
  });
  it("vínculo explícito com conta manual mantém a obrigação local sem copiar pagamentos", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    const billId = await manualBill();
    await repository.reconcileBill(ownerA, { invoiceId: invoice.id, billId, confirmed: true });
    expect(await view(invoice.id)).toMatchObject({ paidCents: 0n, linkedBillId: billId, paymentStatus: "unpaid", overdue: true });
    expect((await repository.workspace(ownerA, "2027-02", today)).invoices[0]).toMatchObject({ id: invoice.id, linkedBillId: billId });
  });
  it("reimportação respeita lease Sheets antes de alterar fatura e volta após liberar", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await sheet("synced", true);
    await pool.query("UPDATE bank_statement_observations SET total_cents=11000");
    await expect(repository.synchronizeObserved(ownerA, [sourceId])).rejects.toMatchObject({ code: "sheet_sync_busy" });
    expect((await view(invoice.id)).apiAmountCents).toBe(10_000n);
    await pool.query("UPDATE sheet_sources SET lease_until=NULL");
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await view(invoice.id)).apiAmountCents).toBe(11_000n);
  });
  it.each(["pending", "conflict"] as const)("reimportação preserva fatura enquanto Cartão está %s", async state => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await sheet(state);
    await pool.query("UPDATE bank_statement_observations SET total_cents=11000");
    await expect(repository.synchronizeObserved(ownerA, [sourceId])).rejects.toMatchObject({ code: "sheet_adjustment_pending" });
    expect((await view(invoice.id)).apiAmountCents).toBe(10_000n);
    await pool.query("UPDATE sheet_plan_cells SET state='synced'");
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await view(invoice.id)).apiAmountCents).toBe(11_000n);
  });
  it("não associa manual automaticamente; vínculo exato preserva override e permite removê-lo", async () => {
    const sourceId = await source();
    const account = await official(sourceId, { dueDate: "2027-02-10" });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const card = (await repository.workspace(ownerA, month, today)).cards[0]!;
    const input = { cardId: card.id, month, amountCents: 12_000n, dueDate: "2027-01-09", idempotencyKey: randomUUID() };
    const invoice = await repository.createManualInvoice(ownerA, input);
    await pool.query("UPDATE bank_statement_observations SET due_date='2027-01-10' WHERE bill_id=$1", [account.billId]);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    // The already linked February invoice owns this official ID; a different manual record cannot steal it.
    await expect(repository.linkOfficial(ownerA, { invoiceId: invoice.id, billId: account.billId, revision: 1 })).rejects.toMatchObject({ code: "card_official_ambiguous" });
    expect((await view(invoice.id)).apiBillId).toBeNull();
  });
  it("associa observação posterior à fatura manual só por comando explícito", async () => {
    const sourceId = await source();
    const account = await official(sourceId, { dueDate: "2027-02-10" });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const card = (await repository.workspace(ownerA, month, today)).cards[0]!;
    const invoice = await repository.createManualInvoice(ownerA, { cardId: card.id, month, amountCents: 12_000n, dueDate: "2027-01-09", idempotencyKey: randomUUID() });
    const january = await official(sourceId, { accountId: account.accountId, amount: 11_000n });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await view(invoice.id)).apiBillId).toBeNull();
    await repository.linkOfficial(ownerA, { invoiceId: invoice.id, billId: january.billId, revision: 1 });
    expect(await view(invoice.id)).toMatchObject({ amountCents: 12_000n, apiAmountCents: 11_000n, dueDate: "2027-01-10", needsReview: false });
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: null, revision: 2 });
    expect((await view(invoice.id)).amountCents).toBe(11_000n);
  });
  it("dois BillIDs atuais no mesmo mês não são somados nem escolhidos automaticamente", async () => {
    const sourceId = await source();
    const first = await official(sourceId);
    await official(sourceId, { accountId: first.accountId });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const workspace = await repository.workspace(ownerA, month, today);
    expect(workspace.cards).toHaveLength(1);
    expect(workspace.invoices).toEqual([]);
    expect(workspace.coverage.confirmed).toBe(false);
  });
  it("corrige API preservando identidade e pagamentos, sinalizando valor abaixo do pago", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 9_000n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    await pool.query("UPDATE bank_sources SET last_completed_version=2,lease_version=2");
    await pool.query("UPDATE bank_statement_observations SET total_cents=8000,observed_version=2");
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect(await view(invoice.id)).toMatchObject({ id: invoice.id, amountCents: 8_000n, paidCents: 9_000n, overpaidCents: 1_000n, needsReview: true, paymentStatus: "review" });
  });
  it("mudança oficial de competência mantém invoiceId, pagamentos e mês livre", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 100n, paidOn: "2027-01-10", idempotencyKey: randomUUID() });
    await pool.query("UPDATE bank_statement_observations SET due_date='2027-02-10'");
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect(await view(invoice.id, "2027-02")).toMatchObject({ id: invoice.id, month: "2027-02", paidCents: 100n, needsReview: false });
  });
  it("colisão de competência preserva ambas as faturas e exige revisão", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const workspace = await repository.workspace(ownerA, month, today);
    const invoice = workspace.invoices[0]!, card = workspace.cards[0]!;
    const other = await repository.createManualInvoice(ownerA, { cardId: card.id, month: "2027-02", amountCents: 500n, dueDate: "2027-02-10", idempotencyKey: randomUUID() });
    await pool.query("UPDATE bank_statement_observations SET due_date='2027-02-10'");
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect(await view(invoice.id)).toMatchObject({ month, needsReview: true });
    expect(await view(other.id, "2027-02")).toMatchObject({ amountCents: 500n, apiBillId: null, needsReview: true });
  });
  it("prévia não resolvida impede cobertura oficial mas não substitui valor manual explícito", async () => {
    const sourceId = await source();
    const account = await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    await pool.query(`INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version)
      VALUES($1,$2,$3,'Prévia fictícia','2027-01',100,'1.00',false,$4::jsonb,0,clock_timestamp(),1)`, [ownerA.ownerId, sourceId, account.accountId, JSON.stringify([randomUUID()])]);
    expect((await view(invoice.id)).needsReview).toBe(true);
    await repository.setInvoiceOverride(ownerA, { invoiceId: invoice.id, amountCents: 0n, revision: 1 });
    expect(await view(invoice.id)).toMatchObject({ amountCents: 0n, needsReview: false, paymentStatus: "no-debt" });
  });
  it("fonte desativada ou de outro proprietário não fornece atualidade nem novos vínculos", async () => {
    const sourceId = await source();
    await official(sourceId);
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    const disabled = new PgCardsRepository(database, [], clock);
    expect((await disabled.workspace(ownerA, month, today)).invoices[0]).toMatchObject({ current: false, needsReview: true });
    await expect(repository.synchronizeObserved(ownerB, [sourceId])).rejects.toMatchObject({ code: "card_invalid_data" });
    expect((await repository.workspace(ownerB, month, today)).cards).toEqual([]);
    expect((await view(invoice.id)).current).toBe(true);
  });
  it("total oficial negativo não cria receita, pagamento nem quitação inferida", async () => {
    const sourceId = await source();
    await official(sourceId, { amount: -100n });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    const invoice = (await repository.workspace(ownerA, month, today)).invoices[0]!;
    expect(invoice).toMatchObject({ amountCents: -100n, paidCents: 0n, remainingCents: 0n, paymentStatus: "no-debt", needsReview: false });
    await expect(repository.pay(ownerA, { invoiceId: invoice.id, amountCents: 1n, paidOn: "2027-01-10", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "card_payment_exceeds_balance" });
    expect((await pool.query("SELECT count(*) AS count FROM budget_incomes")).rows).toEqual([{ count: "0" }]);
  });
  it("célula Cartão pendente ou em conflito em mês futuro não bloqueia faturas de meses sincronizados", async () => {
    const sheetSource = await sheet("synced");
    await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-08-01','cartao','Cartão','expense','cartao','D9',15000,12000,18000,true,'conflict')", [ownerA.ownerId, sheetSource]);
    const sourceId = await source();
    await official(sourceId, { dueDate: "2027-01-10", amount: 14_500n });
    await repository.synchronizeObserved(ownerA, [sourceId]);
    expect((await repository.workspace(ownerA, "2027-01", today)).invoices[0]).toMatchObject({ amountCents: 14_500n, month: "2027-01" });
    expect(await repository.createCard(ownerA, createInput())).toMatchObject({ name: "Cartão fictício" });
  });
});
