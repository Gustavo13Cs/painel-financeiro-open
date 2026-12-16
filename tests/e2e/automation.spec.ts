import { randomUUID } from "node:crypto";
import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureBankNubankItem, fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const desktop = { width: 1440, height: 1000 };
const otherOwner = "automation-other-owner-fixture";
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks",
  "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards", "finance_sheet_extras", "finance_month_settings",
  "bank_open_previews", "bank_statement_observations", "bank_sources", "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants",
  "bill_payments", "bills", "bill_categories", "budget_incomes"];
test.use({ viewport: desktop });

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1,$2)`, [fixtureOwner, otherOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined, subject = fixtureOwner) {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Explicit local fixture origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: subject, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function submit(page: Page, button: Locator) {
  const path = new URL(page.url()).pathname;
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === path);
  await button.click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
  await expect(page.locator('form button[aria-busy="true"]')).toHaveCount(0);
}
async function purchaseCounts() {
  return Promise.all(["manual_purchases", "bank_purchase_observations", "card_invoice_payments"].map(async table =>
    (await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count as string));
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Automation scenarios require a dedicated *_e2e database.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("installment plans require the allowed owner and do not disclose private cards", async ({ page, context, baseURL }) => {
  await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão privado do proprietário fictício')", [fixtureOwner]);
  await page.goto(`/parcelas?mes=${month}`);
  await expect(page).toHaveURL(/\/entrar$/u);
  await expect(page.getByText("Cartão privado do proprietário fictício", { exact: true })).toHaveCount(0);
  await session(context, baseURL, otherOwner);
  await page.goto(`/parcelas?mes=${month}`);
  await expect(page).toHaveURL(/\/entrar$/u);
  await expect(page.getByRole("heading", { name: "Parcelas futuras", exact: true })).toHaveCount(0);
  expect((await pool.query("SELECT count(*) AS count FROM installment_plans WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("a manual installment plan groups its months by purchase and can leave the forecast without creating purchases", async ({ page, context, baseURL }) => {
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,closing_day,due_day) VALUES($1,'Cartão de parcelas fictício',3,11) RETURNING id", [fixtureOwner])).rows[0].id as string;
  const before = await purchaseCounts();
  await session(context, baseURL);
  await page.goto(`/parcelas?mes=${month}`);
  await page.getByRole("link", { name: "Projetar compra manual", exact: true }).click();
  const form = page.getByRole("form", { name: "Criar plano de parcelas", exact: true });
  await expect(form).toBeVisible();
  await form.getByRole("combobox", { name: /^Cartão do parcelamento/u }).selectOption(cardId);
  await form.getByLabel("Descrição da compra parcelada", { exact: true }).fill("Compra parcelada fictícia");
  await form.getByLabel("Valor de cada parcela (R$)", { exact: true }).fill("100,05");
  await form.getByLabel("Mês da fatura da parcela de referência", { exact: true }).fill("2026-12");
  await form.getByLabel("Número da parcela de referência", { exact: true }).fill("1");
  await form.getByLabel("Quantidade total de parcelas", { exact: true }).fill("3");
  await form.getByRole("checkbox").check();
  await submit(page, form.getByRole("button", { name: "Projetar parcelas", exact: true }));
  const plan = page.getByRole("article", { name: "Parcelamento Compra parcelada fictícia", exact: true });
  await expect(plan).toBeVisible();
  const schedule = page.getByRole("region", { name: "Programação por mês e cartão", exact: true });
  await schedule.getByText("Ver programação completa", { exact: true }).click();
  await expect(schedule.getByRole("row")).toHaveCount(3);
  await expect(schedule.getByRole("row").nth(1)).toContainText("01/2027");
  await expect(schedule.getByRole("row").nth(2)).toContainText("02/2027");
  await expect(schedule.getByText(/R\$\s100,05/u)).toHaveCount(2);
  expect(await purchaseCounts()).toEqual(before);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize(desktop);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: "test-results/automation-installments-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/automation-installments-mobile.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize(desktop);
  await plan.getByText("Ver parcelas e gerenciar", { exact: true }).click();
  await plan.getByText("Editar plano", { exact: true }).click();
  const edit = plan.getByRole("form", { name: "Editar parcelamento Compra parcelada fictícia", exact: true });
  await edit.getByLabel("Valor de cada parcela (R$)", { exact: true }).fill("90,01");
  await submit(page, edit.getByRole("button", { name: "Salvar plano", exact: true }));
  await expect(schedule.getByText(/R\$\s90,01/u)).toHaveCount(2);
  await plan.getByText("Compra cancelada ou estornada", { exact: true }).click();
  const cancel = plan.getByRole("form", { name: "Retirar parcelamento Compra parcelada fictícia", exact: true });
  await cancel.getByRole("checkbox").check();
  await submit(page, cancel.getByRole("button", { name: "Retirar da previsão", exact: true }));
  await page.locator(".installment-history > summary").click();
  await expect(plan.getByText("Fora da previsão", { exact: true })).toBeVisible();
  await expect(schedule.getByRole("table")).toHaveCount(0);
  expect(await purchaseCounts()).toEqual(before);
});

test("card purchases stay separated and a cancelled integration reference stays out after reload", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const accountId = randomUUID();
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão A fictício',$2,$3) RETURNING id", [fixtureOwner, sourceId, accountId])).rows[0].id as string;
  const otherCard = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão B fictício') RETURNING id", [fixtureOwner])).rows[0].id as string;
  for (const [card, description, amount] of [[cardId, "Compra A fictícia", 11100], [otherCard, "Compra B fictícia", 22200]]) {
    await pool.query("INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,manual_override) VALUES($1,$2,$3,'{}',$4,'outros','2026-12-01',1,3,$5,true)", [fixtureOwner, card, randomUUID(), description, amount]);
  }
  for (const [description, forecast, number, total] of [["Compra cancelada fictícia", "2026-12", 1, 6], ["Referência futura fictícia", "2027-08", 4, 6], ["Compra à vista fictícia", "2026-12", 1, 1]]) {
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) VALUES($1,$2,$3,$4,$5,4500,'45.00','BRL','POSTED','purchase','2026-11-20',$6,$7,$8,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, randomUUID(), description, forecast, number, total]);
  }
  const before = await purchaseCounts();
  await session(context, baseURL);
  await page.goto(`/parcelas?mes=${month}`);
  const cardA = page.getByRole("region", { name: "Compras parceladas de Cartão A fictício", exact: true });
  const cardB = page.getByRole("region", { name: "Compras parceladas de Cartão B fictício", exact: true });
  await expect(cardA.getByRole("article", { name: "Parcelamento Compra A fictícia", exact: true })).toBeVisible();
  await expect(cardA.getByText("Compra B fictícia", { exact: true })).toHaveCount(0);
  await expect(cardB.getByText("Compra B fictícia", { exact: true })).toBeVisible();
  const candidates = page.getByRole("group", { name: "Referências de Cartão A fictício", exact: true });
  await candidates.locator("summary").first().click();
  const picker = candidates.getByRole("combobox", { name: "Compra parcelada recebida", exact: true });
  await expect(picker.getByRole("option")).toHaveCount(1);
  await expect(picker.getByRole("option")).toContainText("Compra cancelada fictícia");
  await candidates.getByText("Compra cancelada ou estornada", { exact: true }).click();
  const dismiss = candidates.getByRole("form", { name: "Dispensar referência Compra cancelada fictícia", exact: true });
  await dismiss.getByRole("checkbox").check();
  await page.screenshot({ path: "test-results/installments-by-card-desktop.png", fullPage: true, animations: "disabled" });
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/installments-by-card-phone.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize(desktop);
  await submit(page, dismiss.getByRole("button", { name: "Retirar referência da previsão", exact: true }));
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Compra parcelada recebida", exact: true })).toHaveCount(0);
  await page.locator(".installment-history > summary").click();
  await expect(page.getByRole("article", { name: "Parcelamento Compra cancelada fictícia", exact: true }).getByText("Fora da previsão", { exact: true })).toBeVisible();
  expect(await purchaseCounts()).toEqual(before);
  expect((await pool.query("SELECT count(*) AS count FROM installment_plans WHERE owner_id=$1 AND active", [fixtureOwner])).rows[0].count).toBe("2");
});

test("a final observed installment follows its actual month when delayed or brought forward", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const accountId = randomUUID(), anchor = randomUUID(), final = randomUUID();
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão remarcado fictício',$2,$3) RETURNING id", [fixtureOwner, sourceId, accountId])).rows[0].id as string;
  for (const [transactionId, forecast, number] of [[anchor, "2026-12", 1], [final, "2027-03", 3]]) {
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) VALUES($1,$2,$3,$4,'Compra remarcada fictícia',4500,'45.00','BRL','POSTED','purchase','2026-11-20',$5,$6,3,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, transactionId, forecast, number]);
  }
  const planId = (await pool.query("INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,manual_override) VALUES($1,$2,$3,'{}','Compra remarcada fictícia','outros','2026-12-01',1,3,4500,$4,$5,$6,false) RETURNING id", [fixtureOwner, cardId, randomUUID(), sourceId, accountId, anchor])).rows[0].id as string;
  await pool.query("INSERT INTO installment_observation_links(owner_id,plan_id,installment_number,source_id,account_id,transaction_id) VALUES($1,$2,3,$3,$4,$5)", [fixtureOwner, planId, sourceId, accountId, final]);
  await session(context, baseURL);
  await page.goto("/parcelas?mes=2027-03");
  const card = page.getByRole("region", { name: "Compras parceladas de Cartão remarcado fictício", exact: true });
  const plan = card.getByRole("article", { name: "Parcelamento Compra remarcada fictícia", exact: true });
  await expect(plan).toBeVisible();
  await expect(plan.getByText(/até 03\/2027/u)).toBeVisible();
  await expect(plan.getByText("Acompanhando", { exact: true })).toBeVisible();
  await expect(card.locator(".installment-card-total")).toContainText(/R\$\s45,00/u);
  await pool.query("UPDATE bank_purchase_observations SET forecast_month='2027-01' WHERE owner_id=$1 AND transaction_id=$2", [fixtureOwner, final]);
  await page.goto("/parcelas?mes=2027-02");
  await expect(card).toHaveCount(0);
  await page.locator(".installment-history > summary").click();
  const completed = page.getByRole("article", { name: "Parcelamento Compra remarcada fictícia", exact: true });
  await expect(completed.getByText("Concluída", { exact: true })).toBeVisible();
  await expect(completed.getByText(/até 01\/2027/u)).toBeVisible();
});

test("a pending future installment can be dismissed without becoming a purchase plan and leaves the bank preview", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const accountId = randomUUID(), cancelled = randomUUID(), retained = randomUUID();
  await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão de cancelamento fictício',$2,$3)", [fixtureOwner, sourceId, accountId]);
  for (const [transactionId, description, amount, reported, number, total] of [[cancelled, "Compra cancelada futura fictícia", 10000, "100.00", 2, 3], [retained, "Compra mantida fictícia", 6400, "64.00", 1, 1]]) {
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) VALUES($1,$2,$3,$4,$5,$6,$7,'BRL','PENDING','purchase','2027-02-01','2027-02',$8,$9,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, transactionId, description, amount, reported, number, total]);
  }
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Cartão de cancelamento fictício','2027-02',16400,'164.00',false,$4::jsonb,0,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, JSON.stringify([cancelled, retained])]);
  await session(context, baseURL);
  await page.goto(`/parcelas?mes=${month}`);
  await expect(page.getByText("Referências pendentes e futuras", { exact: true })).toBeVisible();
  await page.getByText("Referências pendentes e futuras", { exact: true }).click();
  const group = page.getByRole("group", { name: "Referências pendentes e futuras de Cartão de cancelamento fictício", exact: true });
  await group.locator("summary").first().click();
  await expect(group.getByText("Conferir e acompanhar esta compra", { exact: true })).toHaveCount(0);
  await group.getByText("Compra cancelada ou estornada", { exact: true }).click();
  const form = group.getByRole("form", { name: "Dispensar referência Compra cancelada futura fictícia", exact: true });
  await form.getByRole("checkbox").check();
  await submit(page, form.getByRole("button", { name: "Retirar referência da previsão", exact: true }));
  await page.goto("/faturas?mes=2027-02");
  const preview = page.getByRole("article", { name: "Cartão de cancelamento fictício", exact: true });
  await expect(preview.locator(".bank-preview-amount > strong")).toContainText(/R\$\s164,00/u);
  await expect(preview.getByText("Parcial recebido da conexão", { exact: true })).toBeVisible();
  await expect(preview).toContainText(/Após retiradas por cancelamento: R\$\s64,00 \(ajuste local\)\./u);
  await expect(preview).toContainText("2 lançamentos recebidos da conexão");
  await expect(preview).toContainText("referência retirada por cancelamento");
  expect((await pool.query("SELECT total_cents::text,transaction_ids FROM bank_open_previews WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ total_cents: "16400", transaction_ids: [cancelled, retained] }]);
  expect((await pool.query("SELECT active FROM installment_plans WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ active: false }]);
  expect((await pool.query("SELECT count(*) AS count FROM manual_purchases WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("a legacy paused future reference can be cancelled without reactivating it", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const accountId = randomUUID(), cancelled = randomUUID(), retained = randomUUID();
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão pausado fictício',$2,$3) RETURNING id", [fixtureOwner, sourceId, accountId])).rows[0].id as string;
  for (const [id, amount, reported] of [[cancelled, 5000, "50.00"], [retained, 2500, "25.00"]]) {
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) VALUES($1,$2,$3,$4,'Compra pausada fictícia',$5,$6,'BRL','PENDING','purchase','2027-02-01','2027-02',2,3,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, id, amount, reported]);
  }
  await pool.query("INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,active) VALUES($1,$2,$3,'{}','Compra pausada fictícia','outros','2027-02-01',2,3,5000,$4,$5,$6,false)", [fixtureOwner, cardId, randomUUID(), sourceId, accountId, cancelled]);
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Cartão pausado fictício','2027-02',7500,'75.00',false,$4::jsonb,0,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, JSON.stringify([cancelled, retained])]);
  await session(context, baseURL);
  await page.goto(`/parcelas?mes=${month}`);
  await page.locator(".installment-history > summary").filter({ hasText: "Histórico e compras fora da previsão" }).click();
  const plan = page.getByRole("article", { name: "Parcelamento Compra pausada fictícia", exact: true });
  await expect(plan.getByText("Pausado", { exact: true })).toBeVisible();
  await plan.getByText("Ver parcelas e gerenciar", { exact: true }).click();
  await plan.getByText("Confirmar cancelamento e ajustar prévia", { exact: true }).click();
  const form = plan.getByRole("form", { name: "Retirar parcelamento Compra pausada fictícia", exact: true });
  await form.getByRole("checkbox").check();
  await submit(page, form.getByRole("button", { name: "Retirar da previsão", exact: true }));
  await expect(plan.getByText("Fora da previsão", { exact: true })).toBeVisible();
  await page.goto("/faturas?mes=2027-02");
  const preview = page.getByRole("article", { name: "Cartão pausado fictício", exact: true });
  await expect(preview.locator(".bank-preview-amount > strong")).toContainText(/R\$\s75,00/u);
  await expect(preview).toContainText(/Após retiradas por cancelamento: R\$\s25,00 \(ajuste local\)\./u);
  expect((await pool.query("SELECT active,creation_payload FROM installment_plans WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ active: false, creation_payload: { previewWithdrawal: true } }]);
});

test("a confirmed manual installment contributes once to the month overview without creating expenses", async ({ page, context, baseURL }) => {
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,closing_day,due_day) VALUES($1,'Cartão da projeção fictício',3,11) RETURNING id", [fixtureOwner])).rows[0].id as string;
  await pool.query("INSERT INTO installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,manual_override) VALUES($1,$2,$3,'{}'::jsonb,'Compra parcelada fictícia','outros','2026-12-01',1,3,10005,true)", [fixtureOwner, cardId, randomUUID()]);
  const before = await purchaseCounts();
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.locator(".summary-ledger dd").nth(1)).toHaveText(/R\$\s100,05/u);
  expect(await purchaseCounts()).toEqual(before);
  expect((await pool.query("SELECT count(*) AS count FROM bills WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("official payments of the next cycle settle the previous invoice once and match a manual receipt", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const accountId = "00000000-0000-4000-8000-000000007001";
  const previousBill = "00000000-0000-4000-8000-000000007002";
  const reportingBill = "00000000-0000-4000-8000-000000007003";
  const payments = JSON.stringify([{ id: "official-payment-automation-fixture", amountCents: "12345", paidOn: "2026-11-04" }]);
  for (const [billId, dueDate, closingDate, paid] of [[previousBill, "2026-11-09", "2026-11-02", "[]"], [reportingBill, "2026-12-09", "2026-12-02", payments]]) {
    await pool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,payments,observed_at,observed_version) VALUES($1,$2,$3,$4,'Cartão oficial fictício',12345,'123.45',false,'BRL',$5,$6,$7::jsonb,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, billId, dueDate, closingDate, paid]);
  }
  await session(context, baseURL);
  await page.goto("/cartoes?mes=2026-11");
  const invoice = page.getByRole("article", { name: "Fatura de Cartão oficial fictício · 2026-11", exact: true });
  await expect(invoice.getByText("Paga", { exact: true })).toBeVisible();
  await expect(invoice.getByText("Reconhecido pela integração", { exact: true })).toBeVisible();
  await expect(invoice.locator(".source-details dd").nth(1)).toHaveText(/R\$\s123,45/u);
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  const invoiceId = (await pool.query("SELECT id FROM card_invoices WHERE owner_id=$1 AND api_bill_id=$2", [fixtureOwner, previousBill])).rows[0].id as string;
  await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,12345,'2026-11-04')", [fixtureOwner, randomUUID(), invoiceId]);
  await page.reload();
  await expect(invoice.getByText("Paga", { exact: true })).toBeVisible();
  await expect(invoice.locator(".source-details dd").nth(1)).toHaveText(/R\$\s123,45/u);
  await expect(invoice.locator(".source-details dd").nth(2)).toHaveText(/R\$\s0,00/u);
  await expect(page.getByText("Mesmo pagamento já registrado", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT state FROM card_bank_payments WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ state: "matched_manual" }]);
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
  await page.screenshot({ path: "test-results/automation-payments-desktop.png", fullPage: true, animations: "disabled" });
});

test("planning adjustment descriptions can be edited and survive reload without changing the numeric sheet cell", async ({ page, context, baseURL }) => {
  const sourceId = (await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') RETURNING id", [fixtureOwner])).rows[0].id as string;
  await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01','agua','Água','expense','agua','E2',8000,8000,8000,true,'synced')", [fixtureOwner, sourceId]);
  await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,description) VALUES($1,'2027-01-01','agua',9000,'Nota inicial fictícia')", [fixtureOwner]);
  await session(context, baseURL);
  await page.goto(`/contas?mes=${month}`);
  const planning = page.getByRole("region", { name: /^Contas do planejamento/u });
  const row = planning.locator(".plan-value-row").filter({ has: page.getByRole("heading", { name: "Água", exact: true }) });
  await expect(row.locator("p").filter({ hasText: "Nota inicial fictícia" })).toBeVisible();
  await row.getByText("Ajustar previsão", { exact: true }).click();
  const form = row.getByRole("form", { name: "Água — valor do mês (R$)", exact: true });
  const description = form.getByLabel(/Descrição do ajuste/u);
  await expect(description).toHaveValue("Nota inicial fictícia");
  await description.fill("Inclui uma despesa extra\nConferido no painel");
  await submit(page, form.getByRole("button", { name: "Salvar valor", exact: true }));
  await page.reload();
  await expect(row.locator("p").filter({ hasText: "Inclui uma despesa extra" })).toContainText("Conferido no painel");
  expect((await pool.query("SELECT description,revision FROM finance_month_settings WHERE owner_id=$1 AND key='agua'", [fixtureOwner])).rows).toEqual([{ description: "Inclui uma despesa extra\nConferido no painel", revision: 2 }]);
  expect((await pool.query("SELECT amount_cents FROM sheet_plan_cells WHERE owner_id=$1 AND key='agua'", [fixtureOwner])).rows).toEqual([{ amount_cents: "8000" }]);
  await row.getByText("Ajustar previsão", { exact: true }).click();
  await expect(description).toHaveValue("Inclui uma despesa extra\nConferido no painel");
  await page.screenshot({ path: "test-results/automation-description-desktop.png", fullPage: true, animations: "disabled" });
});
