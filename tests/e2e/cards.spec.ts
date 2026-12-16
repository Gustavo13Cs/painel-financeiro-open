import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret, fixtureBankNubankItem } from "../../playwright.config";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const otherOwner = "other-owner-e2e-cards-fixture";
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
  "finance_sheet_extras", "finance_month_settings", "bank_open_previews", "bank_statement_observations", "bank_sources",
  "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants", "bill_payments", "bills", "bill_categories", "budget_incomes"];
test.use({ viewport: { width: 1440, height: 1000 } });

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1,$2)`, [fixtureOwner, otherOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined, subject = fixtureOwner) {
  if (!baseURL) throw new Error("Local browser origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: subject, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function submit(page: Page, button: ReturnType<Page["getByRole"]>) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/cartoes");
  await button.click();
  expect((await saved).ok()).toBe(true);
}
async function seedManual() {
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,closing_day,due_day) VALUES($1,'Cartão manual fictício',8,15) RETURNING id", [fixtureOwner])).rows[0].id as string;
  const invoiceId = (await pool.query(`INSERT INTO card_invoices(owner_id,card_id,month_start,due_date,closing_date,manual_total_cents)
    VALUES($1,$2,'2027-01-01','2027-01-15','2027-01-08',70000) RETURNING id`, [fixtureOwner, cardId])).rows[0].id as string;
  return { cardId, invoiceId };
}
async function seedOfficial() {
  const sourceId = (await pool.query(`INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version)
    VALUES($1,'nubank',$2,clock_timestamp(),clock_timestamp(),1,1) RETURNING id`, [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  const billId = "00000000-0000-4000-8000-000000000931";
  const accountId = "00000000-0000-4000-8000-000000000932";
  await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
    VALUES($1,$2,$3,$4,'Crédito fictício',90000,'900.00',false,'BRL','2027-01-15','2027-01-08',clock_timestamp(),1)`, [fixtureOwner, sourceId, accountId, billId]);
  return { sourceId, accountId, billId };
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("cards require the owner session and do not reveal other owners", async ({ page, context, baseURL }) => {
  await page.goto(`/cartoes?mes=${month}`);
  await expect(page).toHaveURL(/\/entrar$/);
  await session(context, baseURL, otherOwner);
  await page.goto(`/cartoes?mes=${month}`);
  await expect(page).toHaveURL(/\/entrar$/);
  expect((await pool.query("SELECT count(*) AS count FROM payment_cards WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("owner registers an individual card and a monthly invoice with explicit dates", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.goto(`/cartoes?mes=${month}`);
  const card = page.getByRole("form", { name: "Cadastrar cartão", exact: true });
  await card.getByLabel("Nome do cartão", { exact: true }).fill("Cartão da loja fictício");
  await card.getByLabel("Dia previsto de fechamento", { exact: true }).fill("8");
  await card.getByLabel("Dia previsto de vencimento", { exact: true }).fill("15");
  await submit(page, card.getByRole("button", { name: "Cadastrar cartão", exact: true }));
  const invoice = page.getByRole("form", { name: "Registrar fatura manual", exact: true });
  await invoice.getByLabel("Cartão da fatura", { exact: true }).selectOption({ label: "Cartão da loja fictício" });
  await invoice.getByLabel("Total da fatura (R$)", { exact: true }).fill("700,00");
  await invoice.getByLabel("Vencimento da fatura", { exact: true }).fill("2027-01-15");
  await invoice.getByLabel("Fechamento da fatura", { exact: true }).fill("2027-01-08");
  await submit(page, invoice.getByRole("button", { name: "Registrar fatura", exact: true }));
  const row = page.getByRole("article", { name: "Fatura de Cartão da loja fictício · 2027-01", exact: true });
  await expect(row).toContainText("Informado por você · prioridade manual");
  await expect(row.getByText("Em aberto", { exact: true })).toHaveCount(2);
  expect((await pool.query("SELECT count(*) AS count FROM card_invoices WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
  await page.getByText("Confirmar se todos os cartões estão cadastrados", { exact: true }).click();
  const coverage = page.getByRole("form", { name: "Conferir cobertura de cartões", exact: true });
  await coverage.getByRole("checkbox").check();
  await submit(page, coverage.getByRole("button", { name: "Confirmar todos os cartões", exact: true }));
  await expect(page.getByText("Cobertura confirmada — revisar cartões deste mês", { exact: true })).toBeVisible();
  await card.getByLabel("Nome do cartão", { exact: true }).fill("Outro cartão fictício ainda sem fatura");
  await submit(page, card.getByRole("button", { name: "Cadastrar cartão", exact: true }));
  await expect(page.getByText("Confirmar se todos os cartões estão cadastrados", { exact: true })).toBeVisible();
  await expect(page.getByText("Cobertura confirmada — revisar cartões deste mês", { exact: true })).toHaveCount(0);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await page.screenshot({ path: "test-results/cards-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await page.screenshot({ path: "test-results/cards-phone.png", fullPage: true, animations: "disabled" });
});

test("payment and explicit full-invoice reconciliation preserve payments and avoid a second obligation", async ({ page, context, baseURL }) => {
  const { invoiceId } = await seedManual();
  const today = todayInSaoPaulo();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [fixtureOwner]);
  const billId = (await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Fatura já registrada fictícia','outros',70000,'2027-01-15') RETURNING id", [fixtureOwner])).rows[0].id;
  await pool.query("INSERT INTO bill_payments(owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES($1,'previous-payment-fixture',$2,10000,$3)", [fixtureOwner, billId, today]);
  await session(context, baseURL);
  await page.goto(`/cartoes?mes=${month}`);
  const row = page.getByRole("article", { name: "Fatura de Cartão manual fictício · 2027-01", exact: true });
  await row.getByText("Registrar pagamento já feito", { exact: true }).click();
  const payment = row.getByRole("form", { name: "Registrar pagamento de Cartão manual fictício · 2027-01", exact: true });
  await payment.getByLabel("Valor do pagamento (R$)", { exact: true }).fill("200,00");
  await submit(page, payment.getByRole("button", { name: "Registrar pagamento", exact: true }));
  await expect(row.getByText("Parcialmente paga", { exact: true })).toBeVisible();
  await row.getByText("Esta fatura já está nas contas registradas?", { exact: true }).click();
  const reconcile = row.getByRole("form", { name: "Vincular conta à fatura de Cartão manual fictício · 2027-01", exact: true });
  await reconcile.getByLabel("Conta que representa a fatura inteira", { exact: true }).selectOption(billId);
  await reconcile.getByRole("checkbox").check();
  await submit(page, reconcile.getByRole("button", { name: "Vincular conta existente", exact: true }));
  await expect(row).toContainText("Conta existente vinculada.");
  await expect(row.locator(".source-details dd")).toHaveText([/R\$\s700,00/u, /R\$\s300,00/u, /R\$\s400,00/u,
    "Informado por você · prioridade manual", "Informado por você", today.split("-").reverse().join("/")]);
  const linked = (await pool.query("SELECT invoice_id FROM card_invoice_bill_links WHERE owner_id=$1 AND bill_id=$2", [fixtureOwner, billId])).rows[0];
  expect(linked.invoice_id).toBe(invoiceId);
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
  await page.goto(`/contas?mes=${month}`);
  await expect(page.getByRole("article", { name: "Fatura já registrada fictícia", exact: true })).toHaveCount(0);
});

test("an API invoice keeps a zero manual override distinct from removal and does not infer payment", async ({ page, context, baseURL }) => {
  await seedOfficial();
  await session(context, baseURL);
  await page.goto(`/cartoes?mes=${month}`);
  const row = page.getByRole("article");
  await expect(row).toHaveCount(1);
  await expect(row.getByText("Pagamentos a conferir", { exact: true })).toBeVisible();
  await expect(row.getByText("Saldo a conferir", { exact: true })).toBeVisible();
  await expect(row.getByText("Em aberto", { exact: true })).toHaveCount(0);
  await expect(row).toContainText("Isso não comprova quitação nem dívida em aberto na instituição");
  await row.getByText("Ajustar o total desta fatura", { exact: true }).click();
  const override = row.getByRole("form", { name: /^Ajustar fatura de/u });
  await override.getByLabel("Total manual da fatura (R$)", { exact: true }).fill("0,00");
  await submit(page, override.getByRole("button", { name: "Salvar total manual", exact: true }));
  await expect(row.getByText("Sem valor a pagar", { exact: true })).toBeVisible();
  await expect(row.getByText("Paga", { exact: true })).toHaveCount(0);
  await expect(row).toContainText("Total recebido da API");
  expect((await pool.query("SELECT manual_total_cents FROM card_invoices WHERE owner_id=$1", [fixtureOwner])).rows[0].manual_total_cents).toBe("0");
  await submit(page, override.getByRole("button", { name: "Usar valor da API", exact: true }));
  await expect(row.getByText("API da instituição", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT manual_total_cents FROM card_invoices WHERE owner_id=$1", [fixtureOwner])).rows[0].manual_total_cents).toBeNull();
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("owner can confirm an API invoice remains unpaid without creating payments or freezing its amount", async ({ page, context, baseURL }) => {
  const { sourceId, accountId } = await seedOfficial();
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Crédito fictício','2027-01',123,'1.23',false,$4::jsonb,0,clock_timestamp(),1)", [fixtureOwner, sourceId, accountId, JSON.stringify(["00000000-0000-4000-8000-000000000933"])]);
  await session(context, baseURL); await page.goto(`/cartoes?mes=${month}`);
  const row = page.getByRole("article");
  await row.getByText("Conferi e ainda não paguei", { exact: true }).click();
  const check = row.getByRole("form", { name: /^Conferir pagamento de/u });
  await check.getByRole("checkbox").check();
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/cartoes");
  await check.getByRole("button", { name: "Confirmar que ainda não paguei", exact: true }).click();
  const result = await saved; expect(result.ok()).toBe(true); expect(await result.finished()).toBeNull();
  await expect(row.getByText("Em aberto", { exact: true })).toHaveCount(2);
  await expect(row).toContainText("que ainda não havia pagamento");
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  expect((await pool.query("SELECT manual_total_cents FROM card_invoices WHERE owner_id=$1", [fixtureOwner])).rows[0].manual_total_cents).toBeNull();
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_checks WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
});
