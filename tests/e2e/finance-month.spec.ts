import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";
import { SHEET_COLUMNS } from "../../src/modules/sheets/domain/sheet-plan";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const today = todayInSaoPaulo(), month = today.slice(0, 7);
const nextDate = new Date(`${month}-01T12:00:00Z`);
nextDate.setUTCMonth(nextDate.getUTCMonth() + 1);
const next = nextDate.toISOString().slice(0, 7);
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
  "finance_sheet_extras", "finance_month_settings", "bank_open_previews", "bank_statement_observations", "bank_sources",
  "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants", "bill_payments", "bills", "bill_categories", "budget_incomes"];

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id=$1`, [fixtureOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL) throw new Error("Local base URL required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function seedPlanning(selected: string, salary: string, extra: string) {
  const year = Number(selected.slice(0, 4));
  const source = (await pool.query(`INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label)
    VALUES($1,$2,$3,10,'Gastos Mensais',$4) ON CONFLICT(owner_id,year) DO UPDATE SET label=excluded.label RETURNING id`,
  [fixtureOwner, `fictitious-sheet-${year}-browser-tests`, year, `Planejamento fictício ${year}`])).rows[0].id;
  for (const column of SHEET_COLUMNS) {
    const cents = column.key === "salario" ? salary : column.key === "ganhos-extras" ? extra : "0";
    await pool.query(`INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$5,$8,$9,$9,$9,true,'synced')`,
    [fixtureOwner, source, year, `${selected}-01`, column.key, column.label, column.kind,
      `${String.fromCharCode(64 + column.column)}${Number(selected.slice(5)) + 1}`, cents]);
  }
  // No registered cards in this fixture: an explicit zero total closes the
  // aggregate's coverage without inventing an impossible empty-card registry.
  if (selected >= "2027-01") await pool.query("INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents) VALUES($1,$2,'cartao',0)", [fixtureOwner, `${selected}-01`]);
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("paying the final registered bill advances the default month with the next salary and extras while explicit history remains", async ({ page, context, baseURL }) => {
  test.skip(!["2026", "2027"].includes(month.slice(0, 4)) || !["2026", "2027"].includes(next.slice(0, 4)), "The connected fictional Sheets fixtures cover 2026 and 2027.");
  await seedPlanning(month, "100000", "0");
  await seedPlanning(next, "500000", "25000");
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [fixtureOwner]);
  const bill = (await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Última conta fictícia','outros',10000,$2) RETURNING id", [fixtureOwner, today])).rows[0].id;
  await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Compromisso fictício do próximo mês','outros',10000,$2)", [fixtureOwner, `${next}-10`]);
  await session(context, baseURL);
  await page.goto("/painel");
  await expect(page.locator('input[name="mes"]')).toHaveValue(month);
  const unpaid = page.getByRole("article", { name: "Última conta fictícia", exact: true });
  await unpaid.locator('summary[aria-label="Detalhes de Última conta fictícia"]').click();
  await unpaid.getByText("Registrar pagamento", { exact: true }).click();
  const paid = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await unpaid.getByRole("button", { name: "Confirmar registro", exact: true }).click();
  expect((await paid).ok()).toBe(true);
  expect((await pool.query("SELECT sum(amount_cents)::text AS amount FROM bill_payments WHERE owner_id=$1 AND bill_id=$2", [fixtureOwner, bill])).rows[0].amount).toBe("10000");
  await page.goto("/painel");
  await expect(page.locator('input[name="mes"]')).toHaveValue(next);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.250,00$/u, /^R\$\s100,00$/u, /^R\$\s5\.150,00$/u]);
  await expect(page.getByText("As obrigações registradas do mês anterior estão quitadas.", { exact: false })).toBeVisible();
  await expect(page.getByRole("article", { name: "Compromisso fictício do próximo mês", exact: true })).toBeVisible();
  await page.goto(`/painel?mes=${month}`);
  await expect(page.locator('input[name="mes"]')).toHaveValue(month);
  const navigation = page.getByRole("navigation", { name: "Navegação principal" });
  await expect(navigation.getByRole("link", { name: "Contas", exact: true })).toHaveAttribute("href", `/contas?mes=${month}`);
  await navigation.getByRole("link", { name: "Contas", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/contas\\?mes=${month}$`, "u"));
  await expect(page.locator('input[name="mes"]')).toHaveValue(month);
});

test("an empty month stays on the calendar month instead of being treated as paid", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.goto("/painel");
  await expect(page.locator('input[name="mes"]')).toHaveValue(month);
  await expect(page.getByText("As obrigações registradas do mês anterior estão quitadas.", { exact: false })).toHaveCount(0);
});

async function saveSalary(page: Page) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await page.getByRole("button", { name: "Salvar salário", exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
}

test("editing the salary replaces only this month's amount and a pending edit can be revised", async ({ page, context, baseURL }, testInfo) => {
  await seedPlanning("2027-01", "500000", "25000");
  await seedPlanning("2027-02", "600000", "12000");
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [fixtureOwner]);
  await pool.query(`INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date)
    VALUES($1,'Conta fictícia de janeiro','outros',10000,'2027-01-10')`, [fixtureOwner]);
  await session(context, baseURL);
  await page.goto("/painel?mes=2027-01");

  const summary = page.getByRole("region", { name: "Seu orçamento" });
  const totals = summary.locator(".summary-ledger dd");
  const edit = summary.getByRole("button", { name: "Editar salário", exact: true });
  const salary = page.getByLabel("Salário do mês (R$)");
  const updated = page.getByRole("status").filter({ hasText: "Salário atualizado" });
  await expect(totals).toHaveText([/^R\$\s5\.250,00$/u, /^R\$\s100,00$/u, /^R\$\s5\.150,00$/u]);
  await edit.click();
  await expect(salary).toHaveValue("5000,00");
  await expect(summary.getByRole("radio", { name: "Só este mês" })).toBeChecked();
  await expect(summary.getByRole("radio", { name: "Este mês e os seguintes" })).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("salary-editor.png"), animations: "disabled" });
  await salary.fill("5.123,45");
  await saveSalary(page);
  await expect(updated).toBeVisible();
  const revised = [/^R\$\s5\.373,45$/u, /^R\$\s100,00$/u, /^R\$\s5\.273,45$/u];
  await expect(totals).toHaveText(revised);
  await page.reload();
  await expect(totals).toHaveText(revised);

  const incomes = async () => (await pool.query(`SELECT cell,amount_cents,base_cents,remote_cents,state
    FROM sheet_plan_cells WHERE owner_id=$1 AND kind='income' ORDER BY month_start,cell`, [fixtureOwner])).rows;
  const expected = [
    { cell: "B2", amount_cents: "512345", base_cents: "500000", remote_cents: "500000", state: "pending" },
    { cell: "C2", amount_cents: "25000", base_cents: "25000", remote_cents: "25000", state: "synced" },
    { cell: "B3", amount_cents: "600000", base_cents: "600000", remote_cents: "600000", state: "synced" },
    { cell: "C3", amount_cents: "12000", base_cents: "12000", remote_cents: "12000", state: "synced" },
  ];
  expect(await incomes()).toEqual(expected);
  await edit.click();
  await expect(salary).toHaveValue("5123,45");
  await salary.fill("5100,01");
  await saveSalary(page);
  await expect(updated).toBeVisible();
  await expect(totals).toHaveText([/^R\$\s5\.350,01$/u, /^R\$\s100,00$/u, /^R\$\s5\.250,01$/u]);
  expect(await incomes()).toEqual([{ ...expected[0], amount_cents: "510001" }, ...expected.slice(1)]);
  for (const table of ["budget_incomes", "finance_sheet_extras"]) {
    expect((await pool.query(`SELECT count(*) AS n FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].n).toBe("0");
  }
});

test("the mobile salary editor rejects fractional cents and cancel restores the saved value", async ({ page, context, baseURL }, testInfo) => {
  await seedPlanning("2027-01", "500000", "25000");
  await seedPlanning("2027-02", "480000", "0");
  await session(context, baseURL);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/painel?mes=2027-01");
  const summary = page.getByRole("region", { name: "Seu orçamento" });
  const edit = summary.getByRole("button", { name: "Editar salário", exact: true });
  const salary = page.getByLabel("Salário do mês (R$)");
  await edit.click();
  await expect(salary).toHaveValue("5000,00");
  await expect(salary).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("salary-editor-mobile.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const following = summary.getByRole("radio", { name: "Este mês e os seguintes" });
  await following.check();
  await expect(summary.getByText(/2 meses do planejamento, até fevereiro de 2027/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("salary-following-mobile.png"), animations: "disabled" });
  await salary.fill("5.123,456");
  await saveSalary(page);
  await expect(summary.getByRole("alert")).toBeVisible();
  await expect(salary).toHaveValue("5.123,456");
  await expect(following).toBeChecked();
  await expect(summary.locator(".summary-ledger dd").first()).toHaveText(/^R\$\s5\.250,00$/u);
  await salary.fill("7000,00");
  await page.getByRole("button", { name: "Cancelar", exact: true }).click();
  await expect(salary).toBeHidden();
  await edit.click();
  await expect(salary).toHaveValue("5000,00");
  await expect(summary.getByRole("radio", { name: "Só este mês" })).toBeChecked();
  expect((await pool.query("SELECT amount_cents,state FROM sheet_plan_cells WHERE owner_id=$1 AND key='salario' ORDER BY month_start", [fixtureOwner])).rows)
    .toEqual([{ amount_cents: "500000", state: "synced" }, { amount_cents: "480000", state: "synced" }]);
});

test("a raise applies from the selected month to existing editable salaries even if this month's value already matches", async ({ page, context, baseURL }, testInfo) => {
  await seedPlanning("2027-01", "450000", "1000");
  await seedPlanning("2027-02", "530015", "2000");
  await seedPlanning("2027-03", "490000", "3000");
  await seedPlanning("2027-04", "500000", "4000");
  await seedPlanning("2027-05", "510000", "5000");
  await seedPlanning("2027-12", "480000", "12000");
  await pool.query("UPDATE sheet_plan_cells SET writable=false WHERE owner_id=$1 AND cell='B5'", [fixtureOwner]);
  await pool.query(`UPDATE sheet_plan_cells SET state='conflict',amount_cents=520000,remote_cents=540000
    WHERE owner_id=$1 AND cell='B6'`, [fixtureOwner]);
  const cells = async () => (await pool.query(`SELECT cell,amount_cents,base_cents,remote_cents,state,writable
    FROM sheet_plan_cells WHERE owner_id=$1 ORDER BY month_start,cell`, [fixtureOwner])).rows;
  const before = await cells();
  await session(context, baseURL);
  await page.goto("/painel?mes=2027-02");
  const summary = page.getByRole("region", { name: "Seu orçamento" });
  const edit = summary.getByRole("button", { name: "Editar salário", exact: true });
  const salary = summary.getByLabel("Salário do mês (R$)");
  const following = summary.getByRole("radio", { name: "Este mês e os seguintes" });
  await edit.click();
  await expect(salary).toHaveValue("5300,15");
  await following.check();
  await expect(summary.getByText(/3 meses do planejamento, até dezembro de 2027/)).toContainText("2 meses protegidos ou em conflito");
  await page.screenshot({ path: testInfo.outputPath("salary-following.png"), animations: "disabled" });
  await saveSalary(page);
  await expect(salary).toBeHidden();
  await expect(summary.getByRole("status")).toContainText("Salário atualizado em 2 meses");
  expect(await cells()).toEqual(before.map(row => ["B4", "B13"].includes(row.cell)
    ? { ...row, amount_cents: "530015", state: "pending" } : row));

  await edit.click();
  await salary.fill("5.800,03");
  await following.check();
  await saveSalary(page);
  await expect(summary.locator(".summary-ledger dd").first()).toHaveText(/^R\$\s5\.820,03$/u);
  expect(await cells()).toEqual(before.map(row => ["B3", "B4", "B13"].includes(row.cell)
    ? { ...row, amount_cents: "580003", state: "pending" } : row));
  await page.goto("/painel?mes=2027-12");
  await expect(summary.locator(".summary-ledger dd").first()).toHaveText(/^R\$\s5\.920,03$/u);
});

test("salary conflicts and read-only formulas lead to planning for the selected month", async ({ page, context, baseURL }) => {
  await seedPlanning("2027-01", "500000", "0");
  await seedPlanning("2027-02", "600000", "0");
  await pool.query(`UPDATE sheet_plan_cells SET state='conflict', amount_cents=510000, remote_cents=520000
    WHERE owner_id=$1 AND month_start='2027-01-01' AND key='salario'`, [fixtureOwner]);
  await pool.query(`UPDATE sheet_plan_cells SET writable=false
    WHERE owner_id=$1 AND month_start='2027-02-01' AND key='salario'`, [fixtureOwner]);
  await session(context, baseURL);
  const summary = page.getByRole("region", { name: "Seu orçamento" });
  for (const selected of ["2027-01", "2027-02"]) {
    await page.goto(`/painel?mes=${selected}`);
    await expect(summary.locator(`a[href^="/planejamento?mes=${selected}"]`)).toBeVisible();
    await expect(summary.getByRole("button", { name: "Editar salário", exact: true })).toHaveCount(0);
  }
});
