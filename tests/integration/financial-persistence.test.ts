import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { BillsService } from "@/modules/bills/application/bills-service";
import { PgBillsRepository } from "@/modules/bills/infrastructure/pg-bills-repository";
import { BudgetService } from "@/modules/budget/application/budget-service";
import { PgBudgetRepository } from "@/modules/budget/infrastructure/pg-budget-repository";
import { calculateSpendingReport } from "@/modules/purchases/domain/spending-report";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";
import { createDatabase } from "@/server/db/client";

const ownerA = { ownerId: "proprietario-ficticio-a" };
const ownerB = { ownerId: "proprietario-ficticio-b" };
const month = "2027-02";
const today = "2027-02-20";
const fixedNow = () => new Date("2027-03-06T12:00:00.000Z");
const billInput = {
  description: "Aluguel fictício",
  categoryId: "moradia",
  amountCents: 10_000n,
  dueDate: "2027-02-10",
};
const purchaseInput = {
  ...billInput,
  description: "Livro fictício",
  categoryId: "educacao",
  purchase: { purchaseDate: "2027-01-31", payee: "Pessoa fictícia" },
};

const schema = `persistence_test_${randomUUID().replaceAll("-", "")}`;
const migrationOptions = { migrationsFolder: "drizzle", migrationsSchema: schema };
let controlPool: Pool | undefined;
let pool: Pool | undefined;
let database: ReturnType<typeof createDatabase>;
let bills: BillsService;
let budget: BudgetService;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) {
    throw new Error("Defina TEST_DATABASE_URL para um PostgreSQL descartável com dados fictícios.");
  }

  controlPool = new Pool({ connectionString });
  await controlPool.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  database = createDatabase(pool);
  await migrate(database, migrationOptions);
  bills = new BillsService(new PgBillsRepository(database), fixedNow);
  budget = new BudgetService(new PgBudgetRepository(database));
});

beforeEach(async () => {
  await pool!.query("TRUNCATE card_payment_signals,card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,expense_month_coverage,expense_budget_targets,bill_expense_details,manual_purchases,purchase_adjustments,bank_purchase_observations,card_invoice_bill_links, card_invoice_payments, card_invoices, card_month_coverage, payment_cards, bill_payments, bills, bill_categories, budget_incomes");
});

afterAll(async () => {
  await pool?.end();
  if (controlPool) {
    try {
      await controlPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await controlPool.end();
    }
  }
});

async function createBill() {
  await bills.create(ownerA, billInput);
  const [bill] = await bills.list(ownerA, month, today);
  return bill!;
}

describe("persistência financeira no PostgreSQL", () => {
  it("registra a compra sem cartão uma vez, com consumo no vencimento e pagamentos independentes", async () => {
    const input = { ...purchaseInput, idempotencyKey: randomUUID() };
    await Promise.all([bills.create(ownerA, input), bills.create(ownerA, input)]);
    await bills.create(ownerA, { ...input, purchase: { ...input.purchase, payee: " Pessoa fictícia " } });
    expect(await bills.list(ownerB, month, today)).toEqual([]);
    const registered = await bills.list(ownerA, month, today);
    expect(registered).toMatchObject([{
      ...purchaseInput, budgetMonth: month, paymentStatus: "unpaid", remainingCents: 10_000n, paidCents: 0n,
    }]);
    const billId = registered[0]!.id;
    const purchases = new PgPurchasesRepository(database);
    const workspace = await purchases.workspace(ownerA, month);
    expect(workspace.purchases).toEqual([]);
    expect(workspace.invoiceTotals).toEqual([]);
    expect(workspace.directExpenses).toMatchObject([{
      billId, planKey: null, confirmed: true, linkedToInvoice: false, amountCents: 10_000n, categoryId: "educacao",
    }]);
    expect(calculateSpendingReport({ month, cells: [], workspace }).confirmedDebitCents).toBe(10_000n);

    const firstPayment = { billId, amountCents: 4_000n, paidOn: "2027-03-01", idempotencyKey: randomUUID() };
    await Promise.all([bills.pay(ownerA, firstPayment), bills.pay(ownerA, firstPayment)]);
    expect(await bills.list(ownerA, "2027-03", "2027-03-02")).toMatchObject([{
      id: billId, budgetMonth: month, paymentStatus: "partial", remainingCents: 6_000n, purchase: input.purchase,
    }]);
    await bills.pay(ownerA, { billId, amountCents: 6_000n, paidOn: "2027-03-02", idempotencyKey: randomUUID() });
    expect(await bills.list(ownerA, month, "2027-03-02")).toMatchObject([{
      id: billId, budgetMonth: month, paymentStatus: "paid", paidCents: 10_000n, remainingCents: 0n,
    }]);
    const afterPayment = await purchases.workspace(ownerA, month);
    expect(calculateSpendingReport({ month, cells: [], workspace: afterPayment }).confirmedDebitCents).toBe(10_000n);
    expect((await budget.getMonth(ownerA, month)).committedCents).toBe(10_000n);
    for (const otherMonth of ["2027-01", "2027-03"]) {
      expect((await budget.getMonth(ownerA, otherMonth)).committedCents).toBe(0n);
      expect((await purchases.workspace(ownerA, otherMonth)).directExpenses).toEqual([]);
    }
  });

  it("compara data e destinatário no reenvio e distingue contas comuns sem compra", async () => {
    const input = { ...purchaseInput, idempotencyKey: randomUUID() };
    await bills.create(ownerA, input);
    for (const purchase of [
      { ...input.purchase, purchaseDate: "2027-01-30" },
      { ...input.purchase, payee: "Outra pessoa fictícia" },
      { ...input.purchase, payee: null },
      undefined,
    ]) {
      await expect(bills.create(ownerA, { ...input, purchase }))
        .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    }
    expect(await bills.list(ownerA, month, today)).toMatchObject([purchaseInput]);
    await bills.create(ownerB, { ...input, purchase: undefined });
    const [ordinary] = await bills.list(ownerB, month, today);
    await expect(bills.update(ownerB, { ...purchaseInput, billId: ordinary!.id }))
      .rejects.toMatchObject({ code: "bill_not_purchase" });
    expect(ordinary).not.toHaveProperty("purchase");
  });

  it("preserva os dados omitidos na edição e exige nova confirmação após ajuste de valor", async () => {
    await bills.create(ownerA, purchaseInput);
    const [created] = await bills.list(ownerA, month, today);
    const update = { ...purchaseInput, billId: created!.id, purchase: undefined, description: "Livro revisado" };
    await bills.update(ownerA, update);
    expect(await bills.list(ownerA, month, today)).toMatchObject([{
      description: update.description, purchase: purchaseInput.purchase,
    }]);
    await expect(bills.update(ownerA, { ...update, dueDate: "2027-01-30" }))
      .rejects.toMatchObject({ code: "purchase_after_due_date" });
    await expect(bills.update(ownerA, { ...update, applyToFutureSeries: true }))
      .rejects.toMatchObject({ code: "invalid_bill_repetition" });
    const purchase = { purchaseDate: "2027-02-01", payee: null };
    await bills.update(ownerA, { ...update, purchase });
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ purchase }]);
    const purchases = new PgPurchasesRepository(database);
    expect((await purchases.workspace(ownerA, month)).directExpenses).toMatchObject([{ confirmed: true }]);
    await bills.update(ownerA, { ...update, amountCents: 11_000n });
    expect((await purchases.workspace(ownerA, month)).directExpenses).toMatchObject([{ confirmed: false, amountCents: 11_000n }]);
  });

  it("preserva a categoria de Análises ao corrigir destinatário e data até a categoria da compra ser alterada", async () => {
    await bills.create(ownerA, purchaseInput);
    const purchases = new PgPurchasesRepository(database);
    const [detail] = (await purchases.workspace(ownerA, month)).directExpenses;
    const billId = detail!.billId;
    await purchases.setBillDetail(ownerA, {
      billId, planKey: null, categoryId: "lazer", confirmed: true, revision: detail!.revision,
    });
    const edit = { ...purchaseInput, billId, purchase: { purchaseDate: "2027-02-01", payee: "Outra pessoa fictícia" } };
    await bills.update(ownerA, edit);
    expect((await purchases.workspace(ownerA, month)).directExpenses).toMatchObject([{ categoryId: "lazer", confirmed: true }]);
    await bills.update(ownerA, { ...edit, categoryId: "outros" });
    expect((await purchases.workspace(ownerA, month)).directExpenses).toMatchObject([{ categoryId: "outros", confirmed: true }]);
  });

  it("reverte a conta sem cartão se a confirmação do consumo falhar", async () => {
    await pool!.query("ALTER TABLE bill_expense_details ADD CONSTRAINT fictitious_reject_confirmation CHECK (NOT confirmed)");
    try {
      await expect(bills.create(ownerA, { ...purchaseInput, idempotencyKey: randomUUID() })).rejects.toBeDefined();
      expect(await bills.list(ownerA, month, today)).toEqual([]);
      expect((await pool!.query("SELECT count(*) AS count FROM bill_categories")).rows[0].count).toBe("0");
    } finally {
      await pool!.query("ALTER TABLE bill_expense_details DROP CONSTRAINT fictitious_reject_confirmation");
    }
  });

  it("cadastra a série mensal uma vez sob reenvio e concorrência, com pagamentos independentes", async () => {
    const input = { ...billInput, description: "Compromisso mensal fictício", dueDate: "2027-01-31",
      idempotencyKey: randomUUID(), repetition: { mode: "count" as const, count: 3 } };
    await Promise.all([bills.create(ownerA, input), bills.create(ownerA, input)]);
    await bills.create(ownerA, { ...input, repetition: { mode: "until", untilMonth: "2027-03" } });
    expect((await pool!.query("SELECT description,due_date::text,amount_cents::text FROM bills WHERE owner_id=$1 ORDER BY due_date", [ownerA.ownerId])).rows).toEqual([
      { description: "Compromisso mensal fictício · parcela 1/3", due_date: "2027-01-31", amount_cents: "10000" },
      { description: "Compromisso mensal fictício · parcela 2/3", due_date: "2027-02-28", amount_cents: "10000" },
      { description: "Compromisso mensal fictício · parcela 3/3", due_date: "2027-03-31", amount_cents: "10000" },
    ]);
    const [first] = await bills.list(ownerA, "2027-01", "2027-01-10");
    await bills.pay(ownerA, { billId: first!.id, amountCents: 10_000n, paidOn: "2027-01-31", idempotencyKey: randomUUID() });
    expect(await bills.list(ownerA, "2027-02", "2027-02-10")).toEqual([
      expect.objectContaining({ description: "Compromisso mensal fictício · parcela 2/3", paidCents: 0n, amountCents: 10_000n }),
    ]);
    expect((await budget.getMonth(ownerA, "2027-02")).committedCents).toBe(10_000n);
    expect((await pool!.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [ownerA.ownerId])).rows[0].count).toBe("1");
  });

  it("não altera uma série quando o reenvio muda sua quantidade ou valor", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID(), repetition: { mode: "count" as const, count: 3 } };
    await bills.create(ownerA, input);
    await expect(bills.create(ownerA, { ...input, repetition: { mode: "count", count: 4 } }))
      .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    await expect(bills.create(ownerA, { ...input, amountCents: 999n }))
      .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    expect((await pool!.query("SELECT count(*) AS count,sum(amount_cents)::text AS total FROM bills WHERE owner_id=$1", [ownerA.ownerId])).rows[0])
      .toEqual({ count: "3", total: "30000" });
  });

  it("mantém o recibo de uma repetição de uma conta e recusa mudar sua quantidade ou torná-la avulsa", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID(), repetition: { mode: "count" as const, count: 1 } };
    await bills.create(ownerA, input);
    await bills.create(ownerA, input);
    await expect(bills.create(ownerA, { ...input, repetition: { mode: "count", count: 2 } }))
      .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    await expect(bills.create(ownerA, { ...input, repetition: undefined }))
      .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    expect((await pool!.query("SELECT description FROM bills WHERE owner_id=$1", [ownerA.ownerId])).rows)
      .toEqual([{ description: "Aluguel fictício · parcela 1/1" }]);
  });

  it("reverte toda a série quando uma ocorrência posterior não pode ser gravada", async () => {
    await pool!.query("ALTER TABLE bills ADD CONSTRAINT fictitious_reject_second_due CHECK (due_date <> '2027-02-28'::date)");
    try {
      await expect(bills.create(ownerA, { ...billInput, dueDate: "2027-01-31", idempotencyKey: randomUUID(),
        repetition: { mode: "count", count: 3 } })).rejects.toBeDefined();
      expect((await pool!.query("SELECT count(*) AS count FROM bills")).rows[0].count).toBe("0");
      expect((await pool!.query("SELECT count(*) AS count FROM bill_categories")).rows[0].count).toBe("0");
    } finally {
      await pool!.query("ALTER TABLE bills DROP CONSTRAINT fictitious_reject_second_due");
    }
  });

  it("isola séries por proprietário mesmo com a mesma chave de operação", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID(), repetition: { mode: "count" as const, count: 2 } };
    await bills.create(ownerA, input);
    expect(await bills.list(ownerB, month, today)).toEqual([]);
    await bills.create(ownerB, input);
    expect((await pool!.query("SELECT owner_id,count(*) AS count FROM bills GROUP BY owner_id ORDER BY owner_id")).rows).toEqual([
      { owner_id: ownerA.ownerId, count: "2" }, { owner_id: ownerB.ownerId, count: "2" },
    ]);
  });

  it("uma chave UUID de pagamento com outra caixa não cria outra liquidação", async () => {
    const bill = await createBill();
    const key = randomUUID();
    const repository = new PgBillsRepository(database);
    const input = { billId: bill.id, amountCents: 1_000n, paidOn: today };
    await repository.payBill(ownerA, { ...input, idempotencyKey: key.toUpperCase() });
    await repository.payBill(ownerA, { ...input, idempotencyKey: key.toLowerCase() });
    expect((await pool!.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [ownerA.ownerId])).rows[0].count).toBe("1");
    expect((await bills.list(ownerA, month, today))[0]?.paidCents).toBe(1_000n);
  });

  it("relê uma conta e seu pagamento por outro serviço sem perder centavos acima de 2^53", async () => {
    await bills.create(ownerA, { ...billInput, amountCents: 9_007_199_254_740_995n });
    const [bill] = await bills.list(ownerA, month, today);
    await bills.pay(ownerA, {
      billId: bill!.id,
      amountCents: 9_007_199_254_740_993n,
      paidOn: today,
      idempotencyKey: "pagamento-grande",
    });
    const reloaded = new BillsService(new PgBillsRepository(database), fixedNow);

    expect(await reloaded.list(ownerA, month, today)).toEqual([{
      id: expect.any(String),
      description: "Aluguel fictício",
      categoryId: "moradia",
      amountCents: 9_007_199_254_740_995n,
      paidCents: 9_007_199_254_740_993n,
      remainingCents: 2n,
      dueDate: "2027-02-10",
      budgetMonth: "2027-02",
      paymentStatus: "partial",
      overdue: true,
    }]);
  });

  it("aplica novamente a migração preservando dados já gravados", async () => {
    const bill = await createBill();
    await migrate(database, migrationOptions);

    expect(await bills.list(ownerA, month, today)).toEqual([bill]);
    expect((await pool!.query("SELECT count(*) AS total FROM __drizzle_migrations")).rows)
      .toEqual([{ total: currentMigrationCount }]);
  });

  it("mantém o resumo vazio sem criar categorias em uma leitura", async () => {
    expect(await bills.list(ownerA, month, today)).toEqual([]);
    expect(await budget.getMonth(ownerA, month)).toEqual({
      incomeCents: 0n,
      committedCents: 0n,
      reserveCents: 0n,
      projectedExpenseCents: 0n,
      projectedSurplusCents: 0n,
      coverage: "complete",
    });
    expect((await pool!.query("SELECT count(*) AS total FROM bill_categories")).rows)
      .toEqual([{ total: "0" }]);
  });

  it("soma receitas explícitas além do limite de uma linha BIGINT", async () => {
    const income = { description: "Receita fictícia", amountCents: 5_000_000_000_000_000_000n, month };
    await budget.addIncome(ownerA, income);
    await budget.addIncome(ownerA, income);

    expect(await budget.getMonth(ownerA, month)).toMatchObject({
      incomeCents: 10_000_000_000_000_000_000n,
      projectedSurplusCents: 10_000_000_000_000_000_000n,
    });
  });

  it("mantém a mesma conta quando o cadastro idêntico é reenviado", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID() };
    await bills.create(ownerA, input);
    const [first] = await bills.list(ownerA, month, today);

    await bills.create(ownerA, { ...input, description: ` ${input.description} ` });

    expect(await bills.list(ownerA, month, today)).toEqual([first]);
  });

  it("registra uma única conta quando o mesmo cadastro chega em paralelo", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID() };
    await pool!.query("INSERT INTO bill_categories(owner_id, code) VALUES ($1, $2)", [ownerA.ownerId, input.categoryId]);

    await Promise.all([bills.create(ownerA, input), bills.create(ownerA, input)]);

    expect(await bills.list(ownerA, month, today)).toHaveLength(1);
  });

  it("rejeita dados distintos para a mesma chave de conta e reverte a nova categoria", async () => {
    const input = { ...billInput, idempotencyKey: randomUUID() };
    await bills.create(ownerA, input);

    for (const change of [
      { description: "Outra conta" },
      { categoryId: "transporte" },
      { amountCents: 10_001n },
      { dueDate: "2027-03-10" },
    ]) {
      await expect(bills.create(ownerA, { ...input, ...change }))
        .rejects.toMatchObject({ code: "bill_idempotency_conflict" });
    }
    expect((await pool!.query("SELECT code FROM bill_categories")).rows).toEqual([{ code: "moradia" }]);
    expect((await pool!.query("SELECT count(*) AS total FROM bills")).rows).toEqual([{ total: "1" }]);
  });

  it("soma uma única receita quando seu cadastro é reenviado em paralelo e depois confirmado", async () => {
    const input = { description: "Receita fictícia", amountCents: 30_000n, month, idempotencyKey: randomUUID() };

    await Promise.all([budget.addIncome(ownerA, input), budget.addIncome(ownerA, input)]);
    await budget.addIncome(ownerA, { ...input, description: ` ${input.description} ` });

    expect(await budget.getMonth(ownerA, month)).toMatchObject({ incomeCents: 30_000n });
  });

  it("rejeita dados distintos para a mesma chave de receita", async () => {
    const input = { description: "Receita fictícia", amountCents: 30_000n, month, idempotencyKey: randomUUID() };
    await budget.addIncome(ownerA, input);

    for (const change of [
      { description: "Outra receita" },
      { amountCents: 30_001n },
      { month: "2027-03" },
    ]) {
      await expect(budget.addIncome(ownerA, { ...input, ...change }))
        .rejects.toMatchObject({ code: "income_idempotency_conflict" });
    }
    expect(await budget.getMonth(ownerA, month)).toMatchObject({ incomeCents: 30_000n });
    expect(await budget.getMonth(ownerA, "2027-03")).toMatchObject({ incomeCents: 0n });
  });

  it("permite que proprietários distintos usem a mesma chave de cadastro", async () => {
    const idempotencyKey = randomUUID();
    await bills.create(ownerA, { ...billInput, idempotencyKey });
    await bills.create(ownerB, { ...billInput, description: "Conta B", idempotencyKey });
    await budget.addIncome(ownerA, { description: "Receita A", amountCents: 30_000n, month, idempotencyKey });
    await budget.addIncome(ownerB, { description: "Receita B", amountCents: 50_000n, month, idempotencyKey });

    expect(await bills.list(ownerA, month, today)).toMatchObject([{ description: billInput.description }]);
    expect(await bills.list(ownerB, month, today)).toMatchObject([{ description: "Conta B" }]);
    expect(await budget.getMonth(ownerA, month)).toMatchObject({ incomeCents: 30_000n });
    expect(await budget.getMonth(ownerB, month)).toMatchObject({ incomeCents: 50_000n });
  });

  it("exibe no mês escolhido só suas contas e as anteriores vencidas em aberto", async () => {
    const overdue = await createBill();
    await bills.create(ownerA, { ...billInput, description: "Conta paga" });
    await bills.create(ownerA, { ...billInput, description: "Vence hoje", dueDate: today });
    await bills.create(ownerA, { ...billInput, description: "Próximo mês", dueDate: "2027-03-10" });
    await bills.create(ownerA, { ...billInput, description: "Futura", dueDate: "2027-04-10" });
    const current = await bills.list(ownerA, month, today);
    const settled = current.find((bill) => bill.description === "Conta paga")!;
    await bills.pay(ownerA, {
      billId: settled.id,
      amountCents: settled.amountCents,
      paidOn: today,
      idempotencyKey: "conta-paga-listagem",
    });

    expect(current).toHaveLength(3);
    const next = await bills.list(ownerA, "2027-03", today);
    expect(next.map((bill) => bill.description)).toEqual([overdue.description, "Próximo mês"]);
    expect(new Set(next.map((bill) => bill.id)).size).toBe(next.length);
  });

  it("preserva a competência no mês do vencimento após pagamento parcial posterior", async () => {
    const bill = await createBill();
    await budget.addIncome(ownerA, { description: "Receita fictícia", amountCents: 30_000n, month });
    await bills.pay(ownerA, {
      billId: bill.id,
      amountCents: 3_000n,
      paidOn: "2027-03-05",
      idempotencyKey: "pagamento-posterior",
    });

    expect(await bills.list(ownerA, "2027-03", "2027-03-06")).toEqual([{
      ...bill,
      paidCents: 3_000n,
      remainingCents: 7_000n,
      paymentStatus: "partial",
      overdue: true,
    }]);
    expect(await budget.getMonth(ownerA, month)).toEqual({
      incomeCents: 30_000n,
      committedCents: 10_000n,
      reserveCents: 0n,
      projectedExpenseCents: 10_000n,
      projectedSurplusCents: 20_000n,
      coverage: "complete",
    });
    expect(await budget.getMonth(ownerA, "2027-03")).toMatchObject({ incomeCents: 0n, committedCents: 0n });
  });

  it("reverte pagamento excedente e permite usar sua chave em uma tentativa válida", async () => {
    const bill = await createBill();
    const payment = { billId: bill.id, amountCents: 10_001n, paidOn: today, idempotencyKey: "tentativa" };

    await expect(bills.pay(ownerA, payment)).rejects.toMatchObject({ code: "payment_exceeds_balance" });
    expect((await pool!.query("SELECT count(*) AS total FROM bill_payments")).rows)
      .toEqual([{ total: "0" }]);
    await bills.pay(ownerA, { ...payment, amountCents: 3_000n });
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 3_000n }]);
  });

  it("registra uma única liquidação quando o mesmo pagamento é reenviado durante e após quitação", async () => {
    const bill = await createBill();
    const payment = { billId: bill.id, amountCents: 10_000n, paidOn: today, idempotencyKey: "envio-repetido" };

    await Promise.all([bills.pay(ownerA, payment), bills.pay(ownerA, payment)]);
    await bills.pay(ownerA, payment);

    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 10_000n, paymentStatus: "paid" }]);
    expect((await pool!.query("SELECT paid_on::text AS paid_on FROM bill_payments")).rows)
      .toEqual([{ paid_on: "2027-02-20" }]);
  });

  it("recusa o dia seguinte em São Paulo antes de registrar o pagamento", async () => {
    const bill = await createBill();
    const service = new BillsService(
      new PgBillsRepository(database),
      () => new Date("2027-02-21T01:30:00.000Z"),
    );
    const payment = { billId: bill.id, amountCents: bill.amountCents, idempotencyKey: randomUUID() };

    await expect(service.pay(ownerA, { ...payment, paidOn: "2027-02-21" }))
      .rejects.toMatchObject({ code: "payment_date_in_future" });
    expect((await pool!.query("SELECT count(*) AS total FROM bill_payments")).rows)
      .toEqual([{ total: "0" }]);
    expect(await service.list(ownerA, month, today)).toMatchObject([{ paidCents: 0n, paymentStatus: "unpaid" }]);

    await service.pay(ownerA, { ...payment, paidOn: today });
    expect(await service.list(ownerA, month, today)).toMatchObject([{ paymentStatus: "paid" }]);
  });

  it("registra uma única liquidação ao reenviar o UUID em caixa diferente", async () => {
    const bill = await createBill();
    const idempotencyKey = "aaaa0000-0000-4000-8000-000000000001";
    const payment = { billId: bill.id, amountCents: 3_000n, paidOn: today };

    await bills.pay(ownerA, { ...payment, idempotencyKey: idempotencyKey.toUpperCase() });
    await bills.pay(ownerA, { ...payment, idempotencyKey });

    expect((await pool!.query("SELECT idempotency_key FROM bill_payments")).rows)
      .toEqual([{ idempotency_key: idempotencyKey }]);
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 3_000n }]);
  });

  it("preserva a caixa de chaves textuais de pagamento que não são UUIDs", async () => {
    const bill = await createBill();
    const payment = { billId: bill.id, amountCents: 3_000n, paidOn: today };

    await bills.pay(ownerA, { ...payment, idempotencyKey: "chave-ficticia" });
    await bills.pay(ownerA, { ...payment, idempotencyKey: "CHAVE-FICTICIA" });

    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 6_000n }]);
  });

  it("rejeita reutilizar a chave do pagamento com outro valor, data ou conta", async () => {
    const bill = await createBill();
    await bills.create(ownerA, { ...billInput, description: "Outra conta" });
    const otherBill = (await bills.list(ownerA, month, today)).find((listed) => listed.id !== bill.id)!;
    const payment = { billId: bill.id, amountCents: 3_000n, paidOn: today, idempotencyKey: "conflito" };
    await bills.pay(ownerA, payment);

    await expect(bills.pay(ownerA, { ...payment, amountCents: 3_001n }))
      .rejects.toMatchObject({ code: "payment_idempotency_conflict" });
    await expect(bills.pay(ownerA, { ...payment, paidOn: "2027-02-21" }))
      .rejects.toMatchObject({ code: "payment_idempotency_conflict" });
    await expect(bills.pay(ownerA, { ...payment, billId: otherBill.id }))
      .rejects.toMatchObject({ code: "payment_idempotency_conflict" });
    expect(await bills.list(ownerA, month, today)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: bill.id, paidCents: 3_000n }),
      expect.objectContaining({ id: otherBill.id, paidCents: 0n }),
    ]));
  });

  it("permite só um pagamento quando pagamentos concorrentes somam mais que o saldo", async () => {
    const bill = await createBill();
    const payment = { billId: bill.id, amountCents: 7_000n, paidOn: today };

    const results = await Promise.allSettled([
      bills.pay(ownerA, { ...payment, idempotencyKey: "simultaneo-1" }),
      bills.pay(ownerA, { ...payment, idempotencyKey: "simultaneo-2" }),
    ]);

    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "payment_exceeds_balance" }) }),
    ]));
    expect(await bills.list(ownerA, month, today)).toMatchObject([{ paidCents: 7_000n, remainingCents: 3_000n }]);
  });

  it("resolve pela restrição única a mesma chave em contas diferentes sob concorrência", async () => {
    const bill = await createBill();
    await bills.create(ownerA, { ...billInput, description: "Outra conta" });
    const otherBill = (await bills.list(ownerA, month, today)).find((listed) => listed.id !== bill.id)!;
    const payment = { amountCents: 7_000n, paidOn: today, idempotencyKey: "chave-concorrente" };

    const results = await Promise.allSettled([
      bills.pay(ownerA, { ...payment, billId: bill.id }),
      bills.pay(ownerA, { ...payment, billId: otherBill.id }),
    ]);

    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "payment_idempotency_conflict" }) }),
    ]));
    expect(await bills.list(ownerA, month, today)).toEqual(expect.arrayContaining([
      expect.objectContaining({ paidCents: 7_000n }),
      expect.objectContaining({ paidCents: 0n }),
    ]));
  });

  it("separa leituras, pagamentos e chaves entre dois proprietários", async () => {
    const bill = await createBill();
    await bills.create(ownerB, { ...billInput, description: "Conta B", amountCents: 800n });
    await budget.addIncome(ownerA, { description: "Receita A", amountCents: 25_000n, month });
    await budget.addIncome(ownerB, { description: "Receita B", amountCents: 900n, month });
    const [billB] = await bills.list(ownerB, month, today);
    const payment = { billId: bill.id, amountCents: 100n, paidOn: today, idempotencyKey: "por-proprietario" };

    await expect(bills.pay(ownerB, payment)).rejects.toMatchObject({ code: "bill_not_found" });
    await bills.pay(ownerA, payment);
    await bills.pay(ownerB, { ...payment, billId: billB!.id });

    expect(await bills.list(ownerA, month, today)).toMatchObject([{ id: bill.id, paidCents: 100n }]);
    expect(await bills.list(ownerB, month, today)).toMatchObject([{ description: "Conta B", paidCents: 100n }]);
    expect(await budget.getMonth(ownerA, month)).toMatchObject({ incomeCents: 25_000n, committedCents: 10_000n });
    expect(await budget.getMonth(ownerB, month)).toMatchObject({ incomeCents: 900n, committedCents: 800n });
  });

  it("rejeita uma categoria pertencente somente a outro proprietário no banco", async () => {
    await createBill();

    await expect(pool!.query(
      `INSERT INTO bills (owner_id, description, category_id, amount_cents, due_date)
       VALUES ($1, 'Vínculo inválido', 'moradia', 100, '2027-02-10')`,
      [ownerB.ownerId],
    )).rejects.toMatchObject({ code: "23503" });
  });

  it("rejeita uma liquidação apontando para uma conta de outro proprietário no banco", async () => {
    const bill = await createBill();

    await expect(pool!.query(
      `INSERT INTO bill_payments (owner_id, bill_id, amount_cents, paid_on, idempotency_key)
       VALUES ($1, $2, 100, '2027-02-20', 'vinculo-invalido')`,
      [ownerB.ownerId, bill.id],
    )).rejects.toMatchObject({ code: "23503" });
  });

  it("impõe unicidade da chave de pagamento por proprietário no banco", async () => {
    const bill = await createBill();
    const payment = { billId: bill.id, amountCents: 100n, paidOn: today, idempotencyKey: "unica" };
    await bills.pay(ownerA, payment);

    await expect(pool!.query(
      `INSERT INTO bill_payments (owner_id, bill_id, amount_cents, paid_on, idempotency_key)
       VALUES ($1, $2, 100, '2027-02-20', 'unica')`,
      [ownerA.ownerId, bill.id],
    )).rejects.toMatchObject({ code: "23505" });
  });

  it("rejeita dados inválidos de conta e de receita antes de escrever", async () => {
    await expect(bills.create(ownerA, { ...billInput, dueDate: "2027-02-29" }))
      .rejects.toMatchObject({ code: "invalid_date" });
    await expect(bills.create(ownerA, { ...billInput, categoryId: "categoria-inexistente" }))
      .rejects.toMatchObject({ code: "invalid_category" });
    await expect(budget.addIncome(ownerA, { description: "Receita", amountCents: 0n, month }))
      .rejects.toMatchObject({ code: "invalid_money" });
    expect(await bills.list(ownerA, month, today)).toEqual([]);
    expect(await budget.getMonth(ownerA, month)).toMatchObject({ incomeCents: 0n });
    expect((await pool!.query("SELECT count(*) AS total FROM bill_categories")).rows)
      .toEqual([{ total: "0" }]);
  });

  it("preserva a raiz enquanto outra ocorrência da repetição permanecer", async () => {
    await bills.create(ownerA, {
      ...billInput, dueDate: "2027-01-15", idempotencyKey: randomUUID(),
      repetition: { mode: "count", count: 3 },
    });
    const [root] = await bills.list(ownerA, "2027-01", "2027-01-10");
    await expect(bills.delete(ownerA, { billId: root!.id }))
      .rejects.toMatchObject({ code: "bill_series_root_required" });
    expect((await pool!.query("SELECT count(*)::int AS total FROM bills")).rows[0].total).toBe(3);

    const last = (await bills.list(ownerA, "2027-03", "2027-01-10"))
      .find(row => row.budgetMonth === "2027-03");
    await bills.pay(ownerA, {
      billId: last!.id, amountCents: billInput.amountCents, paidOn: "2027-03-05", idempotencyKey: randomUUID(),
    });
    await expect(bills.delete(ownerA, { billId: root!.id, applyToFutureSeries: true }))
      .rejects.toMatchObject({ code: "bill_series_root_required" });
    expect((await pool!.query("SELECT count(*)::int AS total FROM bills")).rows[0].total).toBe(3);
    expect((await bills.list(ownerA, "2027-03", "2027-03-10")).find(row => row.id === last!.id))
      .toMatchObject({ paidCents: billInput.amountCents });
  });

  it("permite excluir a raiz junto de todas as próximas ocorrências sem pagamento", async () => {
    await bills.create(ownerA, {
      ...billInput, dueDate: "2027-01-15", idempotencyKey: randomUUID(),
      repetition: { mode: "count", count: 3 },
    });
    const [root] = await bills.list(ownerA, "2027-01", "2027-01-10");
    await bills.delete(ownerA, { billId: root!.id, applyToFutureSeries: true });
    expect((await pool!.query("SELECT count(*)::int AS total FROM bills")).rows[0].total).toBe(0);
  });

  it("edita e exclui ocorrências futuras em aberto da mesma série criptográfica preservando contas já pagas", async () => {
    const key = randomUUID();
    await bills.create(ownerA, {
      description: "Internet fibra",
      categoryId: "moradia",
      amountCents: 10_000n,
      dueDate: "2027-01-15",
      idempotencyKey: key,
      planKey: "internet",
      repetition: { mode: "count", count: 3 },
    });
    const [jan] = await bills.list(ownerA, "2027-01", "2027-01-10");
    await bills.pay(ownerA, { billId: jan!.id, amountCents: 10_000n, paidOn: "2027-01-15", idempotencyKey: randomUUID() });
    const [feb] = await bills.list(ownerA, "2027-02", "2027-02-10");
    await expect(bills.delete(ownerA, { billId: jan!.id })).rejects.toMatchObject({ code: "bill_has_payments" });

    await bills.update(ownerA, {
      billId: feb!.id,
      description: "Internet fibra reajustada · parcela 2/3",
      categoryId: "moradia",
      amountCents: 11_900n,
      dueDate: "2027-02-15",
      applyToFutureSeries: true,
    });
    expect((await bills.list(ownerA, "2027-02", "2027-02-10"))[0]).toMatchObject({
      description: "Internet fibra reajustada · parcela 2/3",
      amountCents: 11_900n,
    });
    const marchList = await bills.list(ownerA, "2027-03", "2027-03-10");
    expect(marchList).toHaveLength(2);
    expect(marchList.find(row => row.budgetMonth === "2027-03")).toMatchObject({
      description: "Internet fibra reajustada · parcela 3/3",
      amountCents: 11_900n,
    });

    await bills.delete(ownerA, { billId: feb!.id, applyToFutureSeries: true });
    expect(await bills.list(ownerA, "2027-02", "2027-02-10")).toEqual([]);
    expect(await bills.list(ownerA, "2027-03", "2027-03-10")).toEqual([]);
    expect((await bills.list(ownerA, "2027-01", "2027-01-10"))[0]).toMatchObject({ id: jan!.id, paidCents: 10_000n });
  });
});
