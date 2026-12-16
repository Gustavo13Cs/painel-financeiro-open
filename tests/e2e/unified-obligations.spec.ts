import { randomUUID } from "node:crypto";
import { test, expect, type BrowserContext, type Page, type Locator } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";
import { SHEET_COLUMNS } from "../../src/modules/sheets/domain/sheet-plan";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const otherOwner = "other-owner-unified-obligations-fixture";
const month = "2027-01";
const tables = ["card_payment_signals", "quick_payments", "payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks",
  "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards", "finance_sheet_extras", "finance_month_settings",
  "bank_open_previews", "bank_statement_observations", "bank_sources", "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants",
  "bill_payments", "bills", "bill_categories", "budget_incomes"];

test.use({ viewport: { width: 1440, height: 1000 } });

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1,$2)`, [fixtureOwner, otherOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) throw new Error("Local fixture origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function seedPlanning() {
  const sourceId = (await pool.query(`INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label)
    VALUES($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') RETURNING id`, [fixtureOwner])).rows[0].id as string;
  const amounts: Record<string, string> = { salario: "500000", luz: "12000", agua: "8000", internet: "6000" };
  for (const column of SHEET_COLUMNS) await pool.query(`INSERT INTO sheet_plan_cells
    (owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
    VALUES($1,$2,2027,'2027-01-01',$3,$4,$5,$3,$6,$7,$7,$7,true,'synced')`,
  [fixtureOwner, sourceId, column.key, column.label, column.kind, `${String.fromCharCode(64 + column.column)}2`, amounts[column.key] ?? "0"]);
  return sourceId;
}
async function seedBill(input: { description: string; amount: string; due?: string; planKey?: string; sourceId?: string; owner?: string; paid?: string }) {
  const owner = input.owner ?? fixtureOwner;
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia') ON CONFLICT DO NOTHING", [owner]);
  const id = (await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,$2,'moradia',$3,$4) RETURNING id",
    [owner, input.description, input.amount, input.due ?? "2027-01-12"])).rows[0].id as string;
  if (input.sourceId && input.planKey) {
    // The origin is explicit even when a consumption-detail record has not been created.
    await pool.query(`INSERT INTO planning_bill_origins(owner_id,bill_id,source_id,month_start,key,source_amount_cents)
      VALUES($1,$2,$3,'2027-01-01',$4,$5)`, [owner, id, input.sourceId, input.planKey, input.amount]);
  } else if (input.planKey) {
    await pool.query("INSERT INTO bill_expense_details(owner_id,bill_id,plan_key,category_id,confirmed) VALUES($1,$2,$3,'moradia',false)", [owner, id, input.planKey]);
  }
  if (input.paid) await pool.query("INSERT INTO bill_payments(owner_id,bill_id,amount_cents,paid_on,idempotency_key) VALUES($1,$2,$3,'2026-12-01',$4)",
    [owner, id, input.paid, randomUUID()]);
  return id;
}
async function submit(page: Page, button: Locator) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await button.click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("a planning-origin bill appears once with its payment and forecast actions in the same row", async ({ page, context, baseURL }) => {
  const sourceId = await seedPlanning();
  const billId = await seedBill({ description: "Luz", amount: "12000", planKey: "luz", sourceId });
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  const list = page.getByRole("region", { name: "Contas e previsões", exact: true });
  const light = list.getByRole("article", { name: "Luz", exact: true });
  await expect(page.getByRole("region", { name: /^Contas do planejamento/u })).toHaveCount(0);
  await expect(light).toHaveCount(1);
  await expect(light.locator('time[datetime="2027-01-12"]')).toBeVisible();
  await light.locator('summary[aria-label="Detalhes de Luz"]').click();
  await expect(light).toContainText("Previsão no orçamento de");
  await light.getByText("Registrar pagamento", { exact: true }).click();
  const payment = light.getByRole("form", { name: "Registrar pagamento", exact: true });
  await payment.getByLabel("Valor pago (R$)", { exact: true }).fill("40,00");
  await submit(page, payment.getByRole("button", { name: "Confirmar registro", exact: true }));
  await expect(light.getByText("Parcialmente paga", { exact: true })).toBeVisible();
  await expect(light.locator(".bill-value").nth(1)).toContainText(/R\$\s40,00/u);
  await expect(light.locator(".bill-value").nth(2)).toContainText(/R\$\s80,00/u);
  await light.getByText("Ajustar previsão", { exact: true }).click();
  const forecast = light.getByRole("form", { name: "Luz — valor do mês (R$)", exact: true });
  await forecast.getByLabel("Luz — valor do mês (R$)", { exact: true }).fill("140,00");
  await submit(page, forecast.getByRole("button", { name: "Salvar valor", exact: true }));
  const difference = list.getByRole("article", { name: "Luz", exact: true }).filter({ hasText: "Parte da previsão sem vencimento" });
  await expect(difference).toContainText(/Há R\$\s20,00 da previsão sem conta com vencimento confirmado/u);
  await expect(difference.getByRole("checkbox")).toHaveCount(1);
  await expect(light.filter({ hasText: "Vence em" }).locator(".bill-value").first()).toContainText(/R\$\s120,00/u);
  await page.reload();
  await expect(light.filter({ hasText: "Vence em" })).toHaveCount(1);
  await expect(light.getByText("Parcialmente paga", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT due_date::text,amount_cents::text FROM bills WHERE owner_id=$1 AND id=$2", [fixtureOwner, billId])).rows)
    .toEqual([{ due_date: "2027-01-12", amount_cents: "12000" }]);
  expect((await pool.query("SELECT count(*) AS count,sum(amount_cents)::text AS paid FROM bill_payments WHERE owner_id=$1 AND bill_id=$2", [fixtureOwner, billId])).rows)
    .toEqual([{ count: "1", paid: "4000" }]);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.screenshot({ path: "test-results/unified-obligations-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/unified-obligations-phone.png", fullPage: true, animations: "disabled" });
});

test("same-name bills stay separate and earlier unpaid records remain in actual accounts", async ({ page, context, baseURL }) => {
  await seedPlanning();
  await seedBill({ description: "Luz", amount: "3500" });
  await seedBill({ description: "Água de dezembro", amount: "5000", due: "2026-12-03", planKey: "agua" });
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  const list = page.getByRole("region", { name: "Contas e previsões", exact: true });
  await expect(list.getByRole("article", { name: "Luz", exact: true })).toHaveCount(2);
  const oldWater = list.getByRole("article", { name: "Água de dezembro", exact: true });
  await expect(oldWater).toHaveCount(0);
  const waterPlan = list.getByRole("article", { name: "Água", exact: true });
  await expect(waterPlan).toContainText("Sem vencimento informado · planejamento");
  await expect(waterPlan.locator(".monthly-amount")).toContainText(/R\$\s80,00/u);
  await expect(waterPlan.getByText("Registrar pagamento", { exact: true })).toHaveCount(0);
  await page.goto(`/contas?mes=${month}`);
  const actualWater = page.getByRole("article", { name: "Água de dezembro", exact: true });
  await expect(actualWater).toHaveCount(1);
  await expect(actualWater).toContainText("Vencida");
  await expect(actualWater.locator('time[datetime="2026-12-03"]')).toBeVisible();
});

test("two paid bills in an aggregate keep their dates and the unmatched forecast remains unconfirmed", async ({ page, context, baseURL }) => {
  await seedPlanning();
  await seedBill({ description: "Água da casa fictícia", amount: "3000", planKey: "agua", paid: "3000" });
  await seedBill({ description: "Água do anexo fictício", amount: "2000", planKey: "agua", paid: "2000", due: "2027-01-20" });
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  const list = page.getByRole("region", { name: "Contas e previsões", exact: true });
  const water = list.getByRole("article", { name: "Água", exact: true });
  await expect(water).toHaveCount(1);
  await expect(water).toContainText("Parte da previsão sem vencimento");
  await expect(water.locator(".monthly-amount")).toContainText(/R\$\s30,00/u);
  await expect(water).toContainText(/Há R\$\s30,00 da previsão sem conta com vencimento confirmado/u);
  const bills = list.getByRole("article", { name: /^Água da casa|^Água do anexo/u });
  await expect(bills).toHaveCount(2);
  await expect(bills.locator('time[datetime="2027-01-12"]')).toBeVisible();
  await expect(bills.locator('time[datetime="2027-01-20"]')).toBeVisible();
  await expect(bills.getByText("Paga", { exact: true })).toHaveCount(2);
  const internet = list.getByRole("article", { name: "Internet", exact: true });
  await expect(internet).toContainText("Sem vencimento informado · planejamento");
  await expect(internet.getByRole("checkbox")).toHaveCount(1);
  await expect(internet.getByText("Registrar pagamento", { exact: true })).toHaveCount(0);
});

test("payment controls keep owner authorization when a hidden bill identity is changed", async ({ page, context, baseURL }) => {
  await seedPlanning();
  await seedBill({ description: "Conta do proprietário fictício", amount: "5000" });
  const foreignId = await seedBill({ description: "Conta privada de outro proprietário", amount: "7000", owner: otherOwner });
  await page.goto(`/painel?mes=${month}`);
  await expect(page).toHaveURL(/\/entrar$/u);
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.getByText("Conta privada de outro proprietário", { exact: true })).toHaveCount(0);
  const own = page.getByRole("article", { name: "Conta do proprietário fictício", exact: true });
  await own.locator("summary").first().click();
  await own.getByText("Registrar pagamento", { exact: true }).click();
  const payment = own.getByRole("form", { name: "Registrar pagamento", exact: true });
  await payment.locator('input[name="billId"]').evaluate((element, id) => { (element as HTMLInputElement).value = id; }, foreignId);
  await submit(page, payment.getByRole("button", { name: "Confirmar registro", exact: true }));
  await expect(payment.getByRole("alert")).toContainText("Conta não encontrada");
  expect((await pool.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id IN ($1,$2)", [fixtureOwner, otherOwner])).rows[0].count).toBe("0");
});
