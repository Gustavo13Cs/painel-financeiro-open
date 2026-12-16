import { test, expect, type BrowserContext } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret, fixtureBankNubankItem, fixtureBankMercadoPagoItem } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const desktop = { width: 1440, height: 1000 };
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
  "finance_sheet_extras", "finance_month_settings", "bank_open_previews", "bank_statement_observations", "bank_sources",
  "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants", "bill_payments", "bills", "bill_categories", "budget_incomes"];

test.use({ viewport: desktop });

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

async function seed(partial: boolean) {
  const source = (await pool.query(`INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label)
    VALUES($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') RETURNING id`, [fixtureOwner])).rows[0].id;
  const cells = [
    { key: "salario", label: "Salário", kind: "income", cell: "B2", amount: "500000" },
    { key: "ganhos-extras", label: "Ganhos Extras", kind: "income", cell: "C2", amount: "10000" },
    { key: "cartao", label: "Cartão", kind: "expense", cell: "D2", amount: "200000" },
    { key: "agua", label: "Água", kind: "expense", cell: "E2", amount: "8000" },
    { key: "luz", label: "Luz", kind: "expense", cell: "F2", amount: "12000" },
  ];
  for (const cell of cells) await pool.query(`INSERT INTO sheet_plan_cells
    (owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
    VALUES($1,$2,2027,'2027-01-01',$3,$4,$5,$3,$6,$7,$7,$7,true,'synced')`,
  [fixtureOwner, source, cell.key, cell.label, cell.kind, cell.cell, cell.amount]);
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros')", [fixtureOwner]);
  await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Conta adicional fictícia','outros',3000,'2027-01-15')", [fixtureOwner]);
  await pool.query("INSERT INTO budget_incomes(owner_id,description,amount_cents,month_start) VALUES($1,'Receita independente fictícia',7000,'2027-01-01')", [fixtureOwner]);
  for (const institution of ["nubank", "mercado-pago"] as const) {
    const item = institution === "nubank" ? fixtureBankNubankItem : fixtureBankMercadoPagoItem;
    const bank = (await pool.query(`INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version)
      VALUES($1,$2,$3,clock_timestamp(),clock_timestamp(),1,1) RETURNING id`, [fixtureOwner, institution, item])).rows[0].id;
    const accountId = institution === "nubank" ? "00000000-0000-4000-8000-000000000801" : "00000000-0000-4000-8000-000000000802";
    const billId = institution === "nubank" ? "00000000-0000-4000-8000-000000000811" : "00000000-0000-4000-8000-000000000812";
    const label = institution === "nubank" ? "Cartão Nubank fictício" : "Cartão Mercado Pago fictício";
    const cents = institution === "nubank" ? "60000" : "50000";
    if (partial && institution === "mercado-pago") {
      await pool.query(`INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version)
        VALUES($1,$2,$3,$4,'2027-01',50000,'500.00',false,'["00000000-0000-4000-8000-000000000821"]',0,clock_timestamp(),1)`, [fixtureOwner, bank, accountId, label]);
    } else {
      await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,false,'BRL','2027-01-15','2027-01-08',clock_timestamp(),1)`, [fixtureOwner, bank, accountId, billId, label, cents, institution === "nubank" ? "600.00" : "500.00"]);
    }
  }
  await pool.query(`INSERT INTO finance_month_settings(owner_id,month_start,key,amount_cents,revision,active)
    VALUES($1,'2027-01-01','other-cards',10000,1,true)`, [fixtureOwner]);
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("2027 planning appears in accounts and month view while partial card data preserves one aggregate", async ({ page, context, baseURL }) => {
  await seed(true);
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.170,00$/u, /^R\$\s2\.230,00$/u, /^R\$\s2\.940,00$/u]);
  const planning = page.getByRole("region", { name: "Contas e previsões", exact: true });
  await expect(planning.getByRole("heading", { name: "Água", exact: true })).toBeVisible();
  await expect(planning.getByText("Sem vencimento informado · planejamento", { exact: true })).toHaveCount(2);
  await expect(planning.getByRole("article", { name: "Água", exact: true }).getByText("Registrar pagamento", { exact: true })).toHaveCount(0);
  const cards = page.getByRole("region", { name: "Cartões no mês", exact: true });
  await expect(cards.getByText("Provisão da planilha", { exact: false })).toBeVisible();
  await expect(cards.getByText("Parcial · prévia", { exact: true })).toBeVisible();
  await expect(cards.getByRole("heading", { name: "Outros cartões", exact: true })).toBeVisible();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.screenshot({ path: "test-results/overview-unified-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/overview-unified-phone.png", fullPage: true, animations: "disabled" });
  await page.goto(`/contas?mes=${month}`);
  await expect(page.getByRole("region", { name: /^Contas do planejamento/u }).getByRole("heading", { name: "Luz", exact: true })).toBeVisible();
  await expect(page.getByRole("article", { name: "Conta adicional fictícia", exact: true })).toBeVisible();
  expect((await pool.query("SELECT count(*) AS count FROM bills WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
});

test("official APIs and other cards replace the aggregate and an explicit manual total can be saved and removed", async ({ page, context, baseURL }) => {
  await seed(false);
  await session(context, baseURL);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.170,00$/u, /^R\$\s1\.430,00$/u, /^R\$\s3\.740,00$/u]);
  const cards = page.getByRole("region", { name: "Cartões no mês", exact: true });
  await expect(cards.getByText("Faturas oficiais das APIs + outros cartões informados", { exact: true })).toBeVisible();
  const others = page.getByRole("region", { name: "Contas e previsões" }).getByText(/Outros cartões ·/u);
  await expect(others).toContainText(/R\$\s100,00/u);
  await expect(others.getByRole("checkbox")).toHaveCount(0);
  await cards.getByText("Configurar outros cartões e ajustes", { exact: true }).click();
  await cards.getByText("Definir um total manual para todos os cartões", { exact: true }).click();
  const form = cards.getByRole("form", { name: "Total de todos os cartões (R$)", exact: true });
  await form.getByLabel("Total de todos os cartões (R$)", { exact: true }).fill("1800,00");
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await form.getByRole("button", { name: "Salvar valor", exact: true }).click();
  const saveResponse = await saved;
  expect(saveResponse.ok()).toBe(true);
  expect(await saveResponse.finished()).toBeNull();
  await expect(form.locator('button[aria-busy="true"]')).toHaveCount(0);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.170,00$/u, /^R\$\s2\.030,00$/u, /^R\$\s3\.140,00$/u]);
  await expect(cards.getByText("Total ajustado por você · prioridade manual", { exact: true })).toBeVisible();
  await expect(others).toHaveCount(0);
  const removed = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await form.getByRole("button", { name: "Remover ajuste", exact: true }).click();
  const removeResponse = await removed;
  expect(removeResponse.ok()).toBe(true);
  expect(await removeResponse.finished()).toBeNull();
  await expect(form.locator('button[aria-busy="true"]')).toHaveCount(0);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.170,00$/u, /^R\$\s1\.430,00$/u, /^R\$\s3\.740,00$/u]);
  const setting = (await pool.query("SELECT active,revision FROM finance_month_settings WHERE owner_id=$1 AND key='cartao'", [fixtureOwner])).rows[0];
  expect(setting).toEqual({ active: false, revision: 2 });
  await expect(others).toContainText(/R\$\s100,00/u);
  expect((await pool.query("SELECT count(*) AS count FROM bills WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
});
