import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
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
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [fixtureOwner]);
  const ids: string[] = [];
  for (const [index, month] of ["2027-01", "2027-02", "2027-03"].entries()) {
    await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES($1,'Receita fictícia',100000,$2)", [fixtureOwner, `${month}-01`]);
    await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,revision,active) VALUES($1,$2,'cartao',5000,1,true)", [fixtureOwner, `${month}-01`]);
    for (const [label, cents, day] of [["Curso fictício", "12000", "08"], ["Livros fictícios", "7000", "10"]]) {
      const row = await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,$2,'outros',$3,$4) RETURNING id",
        [fixtureOwner, `${label} · parcela ${index + 1}/3`, cents, `${month}-${day}`]);
      ids.push(row.rows[0].id as string);
    }
  }
  return ids;
}

async function submit(page: Page, form: Locator) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await form.getByRole("button", { name: "Salvar projeção", exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
}

function summary(page: Page, expense: string, surplus: string) {
  return expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s1\.000,00$/u, new RegExp(`^R\\$\\s${expense}$`, "u"), new RegExp(`^R\\$\\s${surplus}$`, "u")]);
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("future consultation assumes prior payments and explicit deferrals carry only the outstanding installment", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const billIds = await seed();
  await session(context, baseURL);
  await page.goto("/painel?mes=2027-02");
  await summary(page, "240,00", "760,00");
  const obligations = page.getByRole("region", { name: "Contas e previsões", exact: true });
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 2/3", exact: true })).toHaveCount(1);
  await expect(obligations.getByRole("article", { name: "Livros fictícios · parcela 2/3", exact: true })).toHaveCount(1);
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 1/3", exact: true })).toHaveCount(0);

  await page.goto("/painel?mes=2027-01");
  const course = page.getByRole("article", { name: "Curso fictício · parcela 1/3", exact: true });
  await course.locator("summary").first().click();
  const courseForm = course.getByRole("form", { name: "Projeção de Curso fictício · parcela 1/3 · 01/2027", exact: true });
  await expect(courseForm.getByRole("checkbox")).toBeChecked();
  await courseForm.locator('input[name="fingerprint"]').evaluate(element => { (element as HTMLInputElement).value = "stale-fixture"; });
  await courseForm.getByRole("checkbox").uncheck();
  await submit(page, courseForm);
  await expect(courseForm.getByRole("alert")).toBeVisible();
  await summary(page, "240,00", "760,00");
  await page.reload();
  await course.locator("summary").first().click();
  await courseForm.getByRole("checkbox").uncheck();
  await submit(page, courseForm);
  await expect(courseForm.getByRole("status")).toContainText("nenhum pagamento real foi registrado");
  await expect(course).toContainText("Pagamento previsto para 02/2027");
  await summary(page, "120,00", "880,00");
  const cards = page.getByRole("region", { name: "Simulação de pagamentos", exact: true });
  const cardForm = cards.getByRole("form");
  await cardForm.getByRole("checkbox").uncheck();
  await submit(page, cardForm);
  await summary(page, "70,00", "930,00");

  await page.goto("/painel?mes=2027-02");
  await summary(page, "410,00", "590,00");
  const carriedCourse = obligations.getByRole("article", { name: "Curso fictício · parcela 1/3", exact: true });
  await expect(carriedCourse).toHaveCount(1);
  await expect(carriedCourse).toContainText("trazido de mês anterior");
  await expect(carriedCourse.locator('time[datetime="2027-01-08"]')).toBeVisible();
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 2/3", exact: true })).toHaveCount(1);
  const carryForm = carriedCourse.getByRole("form", { name: "Projeção de Curso fictício · parcela 1/3 · 01/2027", exact: true });
  await carriedCourse.locator("summary").first().click();
  await expect(carryForm.getByRole("checkbox")).toBeChecked();
  await carryForm.getByRole("checkbox").uncheck();
  await submit(page, carryForm);
  await summary(page, "290,00", "710,00");
  await expect(carriedCourse).toHaveCount(0);

  await page.goto("/painel?mes=2027-03");
  await summary(page, "360,00", "640,00");
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 1/3", exact: true })).toHaveCount(1);
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 3/3", exact: true })).toHaveCount(1);
  await expect(obligations.getByRole("article", { name: "Curso fictício · parcela 2/3", exact: true })).toHaveCount(0);
  for (const table of ["bill_payments", "card_invoice_payments", "card_bank_payments"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect((await pool.query("SELECT due_date::text,amount_cents::text FROM bills WHERE owner_id=$1 AND id=$2", [fixtureOwner, billIds[0]])).rows)
    .toEqual([{ due_date: "2027-01-08", amount_cents: "12000" }]);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.screenshot({ path: "test-results/payment-projection-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/payment-projection-phone.png", fullPage: true, animations: "disabled" });
});
