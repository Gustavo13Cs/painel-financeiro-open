import { test, expect, type BrowserContext, type Page, type Locator } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret, fixtureBankNubankItem } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const accountId = "00000000-0000-4000-8000-000000000622";
const transactionId = "00000000-0000-4000-8000-000000000633";
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks",
  "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards", "finance_sheet_extras", "finance_month_settings",
  "bank_open_previews", "bank_statement_observations", "bank_sources", "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants",
  "bill_payments", "bills", "bill_categories", "budget_incomes"];

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id=$1`, [fixtureOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) throw new Error("Local fixture origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function seed() {
  const sourceId = (await pool.query(`INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version)
    VALUES($1,'nubank',$2,clock_timestamp(),clock_timestamp(),1,1) RETURNING id`, [fixtureOwner, fixtureBankNubankItem])).rows[0].id as string;
  await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão de conferência fictício',$2,$3)", [fixtureOwner, sourceId, accountId]);
  await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version)
    VALUES($1,$2,$3,$4,'Compra parcial fictícia',20000,'200.00','BRL','PENDING','purchase','2026-12-06','2027-01',clock_timestamp(),1)`, [fixtureOwner, sourceId, accountId, transactionId]);
  await pool.query(`INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version)
    VALUES($1,$2,$3,'Cartão de conferência fictício','2027-01',20000,'200.00',false,$4::jsonb,0,clock_timestamp(),1)`,
  [fixtureOwner, sourceId, accountId, JSON.stringify([transactionId])]);
  return sourceId;
}
async function changePartial(sourceId: string, cents: string, reported: string) {
  await pool.query("UPDATE bank_open_previews SET total_cents=$2,reported_total=$3 WHERE owner_id=$1 AND source_id=$4", [fixtureOwner, cents, reported, sourceId]);
}
async function submit(page: Page, button: Locator) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/faturas");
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

test("a checked app total stays separate from the raw partial and stops replacing it when the API changes", async ({ page, context, baseURL }) => {
  const sourceId = await seed();
  await session(context, baseURL);
  await page.goto(`/faturas?mes=${month}`);
  const preview = page.getByRole("article", { name: "Cartão de conferência fictício", exact: true });
  await preview.getByText("Conferir total no aplicativo", { exact: true }).click();
  const form = preview.getByRole("form", { name: "Conferir total de Cartão de conferência fictício", exact: true });
  await form.getByLabel("Total no aplicativo (R$)", { exact: true }).fill("234,56");
  await form.getByRole("checkbox").check();
  await submit(page, form.getByRole("button", { name: "Salvar total conferido", exact: true }));
  await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s234,56/u);
  await expect(preview.getByText("Total conferido no aplicativo", { exact: true })).toBeVisible();
  await expect(preview).toContainText(/Parcial recebido da conexão: R\$\s200,00/u);
  await expect(preview).toContainText(/R\$\s34,56 a mais no aplicativo/u);
  await page.goto(`/painel?mes=${month}`);
  const monthlyCards = page.getByRole("region", { name: "Cartões no mês", exact: true });
  await expect(monthlyCards.getByText("Conferido no aplicativo", { exact: true })).toBeVisible();
  await expect(monthlyCards.locator(".bank-statement-total > strong")).toHaveText(/R\$\s234,56/u);
  await expect(monthlyCards).toContainText(/Parcial da conexão: R\$\s200,00/u);
  await page.goto(`/faturas?mes=${month}`);
  await page.reload();
  await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s234,56/u);
  expect((await pool.query("SELECT total_cents::text FROM bank_open_previews WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ total_cents: "20000" }]);
  await changePartial(sourceId, "23456", "234.56");
  await page.reload();
  await expect(preview).toContainText("A conexão já informa esse total");
  await expect(preview.getByText("Total conferido no aplicativo", { exact: true })).toHaveCount(0);
  await changePartial(sourceId, "25000", "250.00");
  await page.reload();
  await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s250,00/u);
  await expect(preview).toContainText("A prévia mudou");
  await preview.getByText("Conferir total no aplicativo", { exact: true }).click();
  await submit(page, form.getByRole("button", { name: "Remover conferência", exact: true }));
  expect((await pool.query("SELECT active,revision FROM bank_preview_checks WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ active: false, revision: 2 }]);
  await expect(preview).toContainText("Conferência removida; este total permanece somente no histórico");
  for (const table of ["manual_purchases", "bill_payments", "card_invoice_payments"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect((await pool.query("SELECT count(*) AS count FROM bank_purchase_observations WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
});

test("a changed partial rejects a stale open form and asks for a fresh confirmation", async ({ page, context, baseURL }) => {
  const sourceId = await seed();
  await session(context, baseURL);
  await page.goto(`/faturas?mes=${month}`);
  const preview = page.getByRole("article", { name: "Cartão de conferência fictício", exact: true });
  await preview.getByText("Conferir total no aplicativo", { exact: true }).click();
  const form = preview.getByRole("form", { name: "Conferir total de Cartão de conferência fictício", exact: true });
  await form.getByLabel("Total no aplicativo (R$)", { exact: true }).fill("234,56");
  await form.getByRole("checkbox").check();
  await changePartial(sourceId, "21000", "210.00");
  await submit(page, form.getByRole("button", { name: "Salvar total conferido", exact: true }));
  await expect(form.getByRole("alert")).toContainText("A prévia ou a conferência mudou");
  await expect(form.getByRole("checkbox")).not.toBeChecked();
  expect((await pool.query("SELECT count(*) AS count FROM bank_preview_checks WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});
