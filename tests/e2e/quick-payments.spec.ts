import { expect, test, type Locator, type Page } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { encode } from "next-auth/jwt";
import { Pool } from "pg";
import { fixtureBankNubankItem, fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";
import { SHEET_COLUMNS } from "../../src/modules/sheets/domain/sheet-plan";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";

if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const tables = [
  "card_payment_signals", "quick_payments", "card_subscription_terms", "card_subscriptions", "payment_projection_settlements",
  "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans",
  "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments",
  "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
  "finance_sheet_extras", "finance_month_settings", "bank_open_previews", "bank_statement_observations",
  "bank_sources", "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants",
  "bill_payments", "bills", "bill_categories", "budget_incomes",
];

async function cleanup() {
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id=$1`, [fixtureOwner]);
}

test.use({ hasTouch: true, viewport: { width: 1440, height: 1000 } });
test.beforeAll(async () => { await migrate(drizzle(pool), { migrationsFolder: "drizzle" }); });
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });
test.beforeEach(async ({ context, baseURL }) => {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Local fixture required.");
  await cleanup();
  const { origin, hostname } = new URL(baseURL);
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({
    token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 },
    secret: fixtureSecret, maxAge: 3600,
  });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: hostname, path: "/", httpOnly: true, sameSite: "Lax" }]);
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia'),($1,'outros')", [fixtureOwner]);
});

async function seedInvoice() {
  const card = (await pool.query(`INSERT INTO payment_cards(owner_id,name,closing_day,due_day)
    VALUES($1,'Cartão Horizonte',8,15) RETURNING id`, [fixtureOwner])).rows[0].id as string;
  const invoice = (await pool.query(`INSERT INTO card_invoices(owner_id,card_id,month_start,due_date,closing_date,manual_total_cents)
    VALUES($1,$2,'2027-01-01','2027-01-15','2027-01-08',28000) RETURNING id`, [fixtureOwner, card])).rows[0].id as string;
  await pool.query(`INSERT INTO manual_purchases(owner_id,card_id,description,amount_cents,category_id,purchase_date,month_start,status,kind,operation_key,creation_payload)
    VALUES($1,$2,'Livraria do Parque',12500,'educacao','2026-12-03','2027-01-01','POSTED','purchase',gen_random_uuid(),'{}'),
          ($1,$2,'Mercado Central',15500,'alimentacao','2026-12-04','2027-01-01','POSTED','purchase',gen_random_uuid(),'{}'),
          ($1,$2,'Compra de fevereiro',9900,'outros','2026-12-05','2027-02-01','POSTED','purchase',gen_random_uuid(),'{}')`,
  [fixtureOwner, card]);
  return invoice;
}

async function seedDirectPurchase() {
  const result = await pool.query(`INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date,purchase_date,payee)
    VALUES($1,'Feira de sábado','outros',3875,'2027-01-12','2026-12-05','Marina') RETURNING id`, [fixtureOwner]);
  const id = result.rows[0].id as string;
  await pool.query(`INSERT INTO bill_expense_details(owner_id,bill_id,category_id,confirmed)
    VALUES($1,$2,'alimentacao',true)`, [fixtureOwner, id]);
  return id;
}

async function seedMonth() {
  const source = (await pool.query(`INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label)
    VALUES($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') RETURNING id`,
  [fixtureOwner])).rows[0].id;
  const amounts: Record<string, string> = { salario: "520000", cartao: "28000", agua: "7850" };
  for (const column of SHEET_COLUMNS) {
    await pool.query(`INSERT INTO sheet_plan_cells
      (owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
      VALUES($1,$2,2027,'2027-01-01',$3,$4,$5,$3,$6,$7,$7,$7,true,'synced')`,
    [fixtureOwner, source, column.key, column.label, column.kind, `${String.fromCharCode(64 + column.column)}2`, amounts[column.key] ?? "0"]);
  }
  await seedInvoice();
  await seedDirectPurchase();
  await pool.query(`INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES
    ($1,'Aluguel','moradia',120000,'2027-01-05'), ($1,'Internet residencial','moradia',10490,'2027-01-08'),
    ($1,'Energia elétrica','moradia',17435,'2027-01-10'), ($1,'Curso de desenho · parcela 2/6','outros',7250,'2027-01-20')`, [fixtureOwner]);
  await pool.query(`INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on)
    SELECT owner_id,id,'initial-' || id,CASE WHEN description='Aluguel' THEN 120000 ELSE 5000 END,'2026-12-05'
    FROM bills WHERE owner_id=$1 AND description IN ('Aluguel','Energia elétrica')`, [fixtureOwner]);
}

const mark = (row: Locator) => row.getByRole("checkbox", { name: /^Marcar como pago/u, disabled: false });
const undo = (row: Locator) => row.getByRole("checkbox", { name: /^Desfazer pagamento/u, disabled: false });
const article = (parent: Page | Locator, name: string) => parent.getByRole("article", { name, exact: true });

async function toggle(page: Page, control: Locator, keyboard = false) {
  const pathname = new URL(page.url()).pathname;
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === pathname);
  if (keyboard) await control.press("Space");
  else await control.tap();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
}

test("a lista do mês quita só o saldo e desfaz a marcação preservando o pagamento parcial", async ({ page }, testInfo) => {
  await seedMonth();
  await page.goto(`/painel?mes=${month}`);
  const list = page.getByRole("region", { name: "Contas e previsões", exact: true });
  const bill = article(list, "Energia elétrica");
  await expect(mark(bill)).toBeVisible();
  for (const name of ["Aluguel", "Internet residencial", "Feira de sábado", "Curso de desenho · parcela 2/6", "Água", "Fatura de Cartão Horizonte · 2027-01"]) {
    await expect(article(list, name)).toBeVisible();
  }
  await expect(undo(article(list, "Aluguel"))).toHaveCount(0);
  await expect(mark(article(list, "Água"))).toHaveCount(1);
  const totals = page.locator(".summary-ledger dd");
  await expect(totals).toHaveText([/5\.200,00/u, /1\.949,00/u, /3\.251,00/u]);
  for (const width of [1440, 320, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (width !== 320) await list.screenshot({ path: testInfo.outputPath(`checklist-${width}.png`),
      animations: "disabled", style: "nextjs-portal { display: none; }" });
  }
  const receipts = async () => (await pool.query(`SELECT p.amount_cents::text AS amount,p.paid_on::text AS day
    FROM bill_payments p JOIN bills b ON p.owner_id=b.owner_id AND p.bill_id=b.id
    WHERE p.owner_id=$1 AND b.description='Energia elétrica' ORDER BY p.amount_cents`, [fixtureOwner])).rows;
  const partial = { amount: "5000", day: "2026-12-05" };
  await toggle(page, mark(bill));
  await expect(undo(bill)).toBeChecked();
  expect(await receipts()).toEqual([partial, { amount: "12435", day: todayInSaoPaulo() }]);
  await page.reload();
  await expect(undo(bill)).toBeChecked();
  await expect(totals).toHaveText([/5\.200,00/u, /1\.949,00/u, /3\.251,00/u]);
  await toggle(page, undo(bill));
  await expect(mark(bill)).toBeVisible();
  expect(await receipts()).toEqual([partial]);
  expect((await pool.query("SELECT count(*) FROM payment_projection_settlements WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("a fatura vinculada aparece uma vez, abre as compras do mês e aceita marcar e desfazer pelo teclado", async ({ page }, testInfo) => {
  const invoiceId = await seedInvoice();
  await pool.query(`WITH linked AS (
    INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date)
    VALUES($1,'Cópia vinculada à fatura','outros',28000,'2027-01-15') RETURNING owner_id,id)
    INSERT INTO card_invoice_bill_links(owner_id,bill_id,invoice_id) SELECT owner_id,id,$2 FROM linked`, [fixtureOwner, invoiceId]);
  await page.goto(`/painel?mes=${month}`);
  const invoice = article(page, "Fatura de Cartão Horizonte · 2027-01");
  await expect(invoice).toHaveCount(1);
  await expect(article(page, "Cópia vinculada à fatura")).toHaveCount(0);
  const bookstore = invoice.getByRole("listitem").filter({ hasText: "Livraria do Parque" });
  await expect(bookstore).toBeHidden();
  await invoice.locator('summary[aria-label="Detalhes de Cartão Horizonte"]').click();
  await expect(bookstore).toBeVisible();
  await expect(bookstore).toContainText(/R\$\s125,00/u);
  await expect(invoice.getByRole("listitem").filter({ hasText: "Mercado Central" })).toBeVisible();
  await expect(invoice.getByText("Compra de fevereiro")).toHaveCount(0);
  await expect(mark(invoice)).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await invoice.screenshot({ path: testInfo.outputPath("checklist-fatura.png"), animations: "disabled",
    style: "nextjs-portal { display: none; }" });
  await toggle(page, mark(invoice), true);
  await expect(undo(invoice)).toBeChecked();
  const payments = async () => (await pool.query(`SELECT invoice_id,amount_cents::text AS amount,paid_on::text AS day
    FROM card_invoice_payments WHERE owner_id=$1`, [fixtureOwner])).rows;
  expect(await payments()).toEqual([{ invoice_id: invoiceId, amount: "28000", day: todayInSaoPaulo() }]);
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  await page.reload();
  await toggle(page, undo(invoice), true);
  await expect(mark(invoice)).toBeVisible();
  expect(await payments()).toEqual([]);
});

test("a compra sem cartão compartilha o pagamento com Compras e a fatura sem conferência não permite quitação rápida", async ({ page }) => {
  const billId = await seedDirectPurchase();
  await pool.query(`WITH source AS (
    INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version)
    VALUES($1,'nubank',$2,clock_timestamp(),clock_timestamp(),1,1) RETURNING owner_id,id)
    INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,
      rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
    SELECT owner_id,id,gen_random_uuid(),gen_random_uuid(),'Crédito Aurora',90000,'900.00',false,'BRL',
      '2027-01-15','2027-01-08',clock_timestamp(),1 FROM source`, [fixtureOwner, fixtureBankNubankItem]);
  await page.goto(`/painel?mes=${month}`);
  const invoice = article(page, "Fatura de Crédito Aurora · 2027-01");
  await expect(invoice).toBeVisible();
  await expect(mark(invoice)).toHaveCount(1);
  await toggle(page, mark(invoice));
  await expect(invoice.getByText("Aguardando API", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT count(*) FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  await toggle(page, invoice.getByRole("checkbox", { name: /^Remover marcação visual/u, disabled: false }));
  await expect(invoice.getByText("Aguardando API", { exact: true })).toHaveCount(0);
  const purchase = article(page, "Feira de sábado");
  await purchase.locator('summary[aria-label="Detalhes de Feira de sábado"]').click();
  await expect(purchase.getByText(/Compra em 05\/12\/2026 · Para Marina/u)).toBeVisible();
  await toggle(page, mark(purchase));
  await expect(undo(purchase)).toBeChecked();
  await page.goto(`/compras?mes=${month}`);
  await expect(undo(purchase)).toBeChecked();
  expect((await pool.query("SELECT bill_id,amount_cents::text AS amount FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows)
    .toEqual([{ bill_id: billId, amount: "3875" }]);
  await toggle(page, undo(purchase));
  await page.goto(`/painel?mes=${month}`);
  await expect(mark(purchase)).toBeVisible();
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("um saldo alterado exige atualização e a pendência antiga pode ser desfeita mesmo depois de sair da lista", async ({ page }) => {
  const billId = (await pool.query(`INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date)
    VALUES($1,'Mensalidade atrasada','outros',7000,'2026-01-05') RETURNING id`, [fixtureOwner])).rows[0].id;
  await page.goto(`/painel?mes=${month}`);
  const bill = article(page, "Mensalidade atrasada");
  await expect(mark(bill)).toBeVisible();
  await pool.query("UPDATE bills SET amount_cents=8200 WHERE owner_id=$1 AND id=$2", [fixtureOwner, billId]);
  await toggle(page, mark(bill));
  await expect(page.getByRole("alert").filter({ hasText: /saldo mudou/u })).toBeVisible();
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  await page.reload();
  await toggle(page, mark(bill));
  await expect(bill).toHaveCount(0);
  await toggle(page, page.getByRole("button", { name: "Desfazer", exact: true }));
  await expect(mark(bill)).toBeVisible();
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});
