import { test, expect, type BrowserContext, type Page, type Locator } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret, fixtureBankNubankItem } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const month = "2027-01";
const tables = ["payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
  "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards", "finance_sheet_extras", "finance_month_settings",
  "bank_open_previews", "bank_statement_observations", "bank_sources", "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants", "bill_payments", "bills", "bill_categories", "budget_incomes"];
test.use({ viewport: { width: 1440, height: 1000 } });
async function cleanup() { for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE owner_id=$1`, [fixtureOwner]); }
async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL) throw new Error("Local browser origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function submit(page: Page, button: Locator, path: string) {
  const response = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === path);
  await button.click();
  const completed = await response;
  expect(completed.ok()).toBe(true);
  expect(await completed.finished()).toBeNull();
  await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);
}
async function seedSheet() {
  const source = (await pool.query("INSERT INTO sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') RETURNING id", [fixtureOwner])).rows[0].id;
  const cells = [
    ["salario", "Salário", "income", "B2", "500000"], ["ganhos-extras", "Ganhos Extras", "income", "C2", "0"],
    ["cartao", "Cartão", "expense", "D2", "100000"], ["agua", "Água", "expense", "E2", "5000"], ["luz", "Luz", "expense", "F2", "0"],
    ["internet", "Internet", "expense", "G2", "0"], ["doacoes", "Doações", "expense", "H2", "0"], ["tv", "TV", "expense", "I2", "0"],
    ["outros", "Outros", "expense", "J2", "0"], ["parcela-veiculo", "Parcela do veículo", "expense", "K2", "0"],
  ];
  for (const [key, label, kind, cell, amount] of cells) await pool.query(`INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
    VALUES($1,$2,2027,'2027-01-01',$3,$4,$5,$3,$6,$7,$7,$7,true,'synced')`, [fixtureOwner, source, key, label, kind, cell, amount]);
}
async function manualPurchase(cardId: string, description: string, cents: string, category: string, kind = "purchase", status = "POSTED") {
  return (await pool.query(`INSERT INTO manual_purchases(owner_id,card_id,description,amount_cents,category_id,purchase_date,month_start,status,kind,operation_key,creation_payload)
    VALUES($1,$2,$3,$4,$5,'2026-12-01','2027-01-01',$6,$7,gen_random_uuid(),'{}'::jsonb) RETURNING id`, [fixtureOwner, cardId, description, cents, category, status, kind])).rows[0].id as string;
}
test.beforeAll(async () => { if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required."); await migrate(drizzle(pool), { migrationsFolder: "drizzle" }); });
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("purchase and analysis pages require an owner session", async ({ page }) => {
  for (const path of ["/compras", "/analises"]) { await page.goto(path); await expect(page).toHaveURL(/\/entrar$/); }
});

test("refreshing purchases respects the selected bank and keeps pending rows and filters when busy", async ({ page, context, baseURL }) => {
  const source = (await pool.query(`INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version)
    VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id`, [fixtureOwner, fixtureBankNubankItem])).rows[0].id;
  const accountId = "00000000-0000-4000-8000-000000000954";
  const cardId = (await pool.query(`INSERT INTO payment_cards(owner_id,name,source_id,account_id)
    VALUES($1,'Nubank fictício',$2,$3) RETURNING id`, [fixtureOwner, source, accountId])).rows[0].id;
  const manualId = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão manual fictício') RETURNING id", [fixtureOwner])).rows[0].id;
  await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,
    reported_amount,currency,status,kind,purchase_date,forecast_month,provider_category,observed_at,observed_version)
    VALUES($1,$2,$3,gen_random_uuid(),'Posto fictício',7500,'75.00','BRL','PENDING','purchase','2026-12-12',$4,'Gas stations',clock_timestamp(),1)`,
    [fixtureOwner, source, accountId, month]);
  await session(context, baseURL);
  await page.goto(`/compras?mes=${month}`);
  const refresh = page.getByRole("button", { name: "Atualizar compras", exact: true });
  const alerts = page.getByRole("alert");
  await expect(refresh).toBeVisible();
  // Both configured sources must be locked before clicking so the server never contacts Pluggy.
  const locked = await pool.query("UPDATE bank_sources SET lease_until=clock_timestamp()+interval '3 minutes' WHERE owner_id=$1", [fixtureOwner]);
  expect(locked.rowCount).toBe(2);
  await submit(page, refresh, "/compras");
  await expect(alerts.filter({ hasText: "Nubank" })).toBeVisible();
  await expect(alerts.filter({ hasText: "Mercado Pago" })).toBeVisible();

  const filtered = `/compras?mes=${month}&cartao=${cardId}&categoria=transporte&status=PENDING`;
  await page.goto(filtered);
  const ledger = page.locator(".purchases-ledger");
  const rows = ledger.locator(".purchase-table tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Posto fictício");
  await submit(page, refresh, "/compras");
  await expect(alerts.filter({ hasText: "Nubank" })).toBeVisible();
  await expect(alerts.filter({ hasText: "Mercado Pago" })).toHaveCount(0);
  await expect(page).toHaveURL(filtered);
  await expect(ledger.getByLabel("Filtrar cartão", { exact: true })).toHaveValue(cardId);
  await expect(ledger.getByLabel("Filtrar categoria", { exact: true })).toHaveValue("transporte");
  await expect(ledger.getByLabel("Filtrar status", { exact: true })).toHaveValue("PENDING");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Posto fictício");
  await expect(rows.locator(".status-badge")).toHaveText("Pendente");
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: width < 400 ? 844 : 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `Compras não deve transbordar na largura ${width}px`).toBe(true);
    if (width !== 320) await ledger.screenshot({ path: `test-results/purchases-refresh-${width === 390 ? "phone" : "desktop"}.png`, animations: "disabled" });
  }
  await page.goto(`/compras?mes=${month}&cartao=${manualId}`);
  await expect(ledger.getByLabel("Filtrar cartão", { exact: true })).toHaveValue(manualId);
  await expect(refresh).toHaveCount(0);
});

test("historical analysis is readable but does not offer budget and coverage editors before 2027", async ({ page, context, baseURL }) => {
  await session(context, baseURL); await page.goto("/analises?mes=2026-12");
  await expect(page.getByRole("heading", { name: "Previsto × realizado", exact: true })).toBeVisible();
  await expect(page.getByText("Referência histórica.", { exact: false })).toBeVisible();
  await expect(page.getByText("Ajustar orçamento", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Conferir este grupo", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Salvar orçamento", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Confirmar conferência", exact: true })).toHaveCount(0);
  await expect(page.getByText("Conferência disponível a partir de 2027.", { exact: true })).toHaveCount(9);
});

test("a manual purchase remains pending until the owner explicitly confirms it", async ({ page, context, baseURL }) => {
  await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão manual para compras')", [fixtureOwner]);
  await session(context, baseURL); await page.goto(`/compras?mes=${month}`);
  const create = page.getByRole("form", { name: "Registrar compra manual", exact: true });
  await create.getByLabel("Descrição da compra", { exact: true }).fill("Compra manual com confirmação");
  await create.getByLabel("Valor (R$)", { exact: true }).fill("120,00");
  await create.getByLabel("Categoria de consumo", { exact: true }).selectOption("alimentacao");
  await create.getByLabel("Data da compra", { exact: true }).fill("2026-12-01");
  await create.getByLabel("Confirmação do gasto", { exact: true }).selectOption("PENDING");
  await submit(page, create.getByRole("button", { name: "Registrar compra", exact: true }), "/compras");
  await expect(create.getByRole("status")).toContainText("Compra registrada.");
  const row = page.locator(".purchase-table tbody tr").filter({ hasText: "Compra manual com confirmação" });
  await expect(row.getByText("Pendente", { exact: true })).toBeVisible();
  await row.getByText("Editar compra", { exact: true }).click();
  const edit = row.getByRole("form", { name: "Editar compra Compra manual com confirmação", exact: true });
  await edit.getByLabel("Confirmação do gasto", { exact: true }).selectOption("POSTED");
  await submit(page, edit.getByRole("button", { name: "Salvar compra", exact: true }), "/compras");
  await expect(edit.getByRole("status")).toContainText("Compra manual atualizada.");
  await expect(row.getByText("Confirmado por você", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT count(*) AS count FROM manual_purchases WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("1");
  await page.goto(`/analises?mes=${month}`);
  await expect(page.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s120,00/u);
});

test("a purchase without a card records one open bill for the payee and a later payment only settles it", async ({ page, context, baseURL }) => {
  await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão fictício')", [fixtureOwner]);
  await session(context, baseURL);
  await page.goto("/compras?mes=2026-09#new-purchase");
  const panel = page.locator("#new-purchase");
  const create = page.getByRole("form", { name: "Registrar compra manual", exact: true });
  await expect(panel.getByRole("radio", { name: "No cartão", exact: true })).toBeChecked();
  const withoutCard = panel.getByRole("radio", { name: "Sem cartão", exact: true });
  await withoutCard.check();
  for (const label of ["Cartão", "Mês da fatura", "Tipo de lançamento", "Confirmação do gasto"]) {
    await expect(create.getByLabel(label, { exact: true })).toBeHidden();
  }

  const description = "Mercado compartilhado fictício";
  const amount = create.getByLabel("Valor (R$)", { exact: true });
  const register = create.getByRole("button", { name: "Registrar compra", exact: true });
  await create.getByLabel("Descrição da compra", { exact: true }).fill(description);
  await create.getByLabel("A quem pagar (opcional)", { exact: true }).fill("Ana");
  await create.getByLabel("Categoria de consumo", { exact: true }).selectOption("alimentacao");
  await create.getByLabel("Data da compra", { exact: true }).fill("2026-09-30");
  await create.getByLabel("Vencimento", { exact: true }).fill("2026-10-05");
  await amount.fill("87,90");
  await panel.screenshot({ path: "test-results/purchase-without-card-desktop.png", animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await panel.screenshot({ path: "test-results/purchase-without-card-phone.png", animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await amount.fill("87,901");
  await submit(page, register, "/compras");
  await expect(create.getByRole("alert")).toBeVisible();
  await expect(withoutCard).toBeChecked();
  await expect(amount).toHaveValue("87,901");
  await expect(create.getByLabel("Descrição da compra", { exact: true })).toHaveValue(description);
  await expect(create.getByLabel("A quem pagar (opcional)", { exact: true })).toHaveValue("Ana");
  await expect(create.getByLabel("Categoria de consumo", { exact: true })).toHaveValue("alimentacao");
  await expect(create.getByLabel("Data da compra", { exact: true })).toHaveValue("2026-09-30");
  await expect(create.getByLabel("Vencimento", { exact: true })).toHaveValue("2026-10-05");
  await amount.fill("87,90");
  await submit(page, register, "/compras");
  await expect(create.getByRole("status")).toContainText("Conta em aberto");
  const link = panel.getByRole("link", { name: "Ver em Contas", exact: true });
  await expect(link).toHaveAttribute("href", "/contas?mes=2026-10#registered-bills");
  expect((await pool.query("SELECT count(*) FROM manual_purchases WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  await link.click();
  await page.locator("#registered-bills").waitFor();
  const bill = page.getByRole("article", { name: description, exact: true });
  await expect(bill).toContainText("Ana");
  await expect(bill).toContainText("30/09/2026");
  await expect(bill).toContainText("05/10/2026");
  await expect(bill.locator(".status")).toContainText("Em aberto");
  await expect(bill.locator(".bill-value strong")).toHaveText([/R\$\s87,90/u, /R\$\s0,00/u, /R\$\s87,90/u]);

  await bill.getByText("Registrar pagamento", { exact: true }).click();
  const payment = bill.getByRole("form", { name: "Registrar pagamento", exact: true });
  await payment.getByLabel("Data do pagamento", { exact: true }).fill("2026-11-02");
  await submit(page, payment.getByRole("button", { name: "Confirmar registro", exact: true }), "/contas");
  await expect(bill.getByText("Paga", { exact: true })).toBeVisible();
  await expect(bill.locator(".bill-value strong")).toHaveText([/R\$\s87,90/u, /R\$\s87,90/u, /R\$\s0,00/u]);
  await page.goto("/analises?mes=2026-10");
  await expect(page.locator(".spending-direct-row").filter({ hasText: description })).toContainText("Gasto confirmado");
  await expect(page.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s87,90/u);
  await page.goto("/analises?mes=2026-11");
  await expect(page.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s0,00/u);
});

test("a purchase can be recorded without a registered card or a named payee", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/compras?mes=2027-01#new-purchase");
  const create = page.getByRole("form", { name: "Registrar compra manual", exact: true });
  await expect(create.getByLabel("Cartão", { exact: true })).toBeHidden();
  await create.getByLabel("Descrição da compra", { exact: true }).fill("Compra na feira fictícia");
  await create.getByLabel("Valor (R$)", { exact: true }).fill("24,50");
  await create.getByLabel("Categoria de consumo", { exact: true }).selectOption("alimentacao");
  await create.getByLabel("Data da compra", { exact: true }).fill("2026-12-01");
  await create.getByLabel("Vencimento", { exact: true }).fill("2027-01-05");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await submit(page, create.getByRole("button", { name: "Registrar compra", exact: true }), "/compras");
  await expect(create.getByRole("status")).toContainText("Conta em aberto");
  const purchases = page.getByRole("region", { name: /Compras sem cartão/ });
  const bill = purchases.getByRole("article", { name: "Compra na feira fictícia" });
  await expect(bill.locator(".status")).toContainText("Em aberto");
  await expect(bill.getByText("Registrar pagamento", { exact: true })).toBeVisible();
  await expect(page.locator(".purchase-table tbody tr")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.goto("/analises?mes=2027-01");
  await expect(page.locator(".spending-direct-row").filter({ hasText: "Compra na feira fictícia" })).toContainText("Gasto confirmado");
  await expect(page.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s24,50/u);
  expect((await pool.query("SELECT payee FROM bills WHERE owner_id=$1", [fixtureOwner])).rows).toEqual([{ payee: null }]);
  expect((await pool.query("SELECT count(*) FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("confirmed debits form an accessible category pie while refunds and pending purchases stay separate", async ({ page, context, baseURL }) => {
  const pageErrors: string[] = [];
  const hydrationErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error" && /hydration|<title>|did not match/iu.test(message.text())) hydrationErrors.push(message.text()); });
  await seedSheet();
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão de consumo fictício') RETURNING id", [fixtureOwner])).rows[0].id;
  await pool.query("INSERT INTO card_invoices(owner_id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,'2027-01-01','2027-01-15',7000)", [fixtureOwner, cardId]);
  await manualPurchase(cardId, "Mercado fictício", "5000", "alimentacao");
  await manualPurchase(cardId, "Transporte fictício", "3000", "transporte");
  await manualPurchase(cardId, "Estorno fictício", "1000", "alimentacao", "refund");
  await manualPurchase(cardId, "Compra pendente fictícia", "9000", "outros", "purchase", "PENDING");
  await session(context, baseURL); await page.goto(`/analises?mes=${month}`);
  const summary = page.getByRole("region", { name: "Previsto e confirmado", exact: true });
  await expect(summary.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s80,00/u);
  await expect(summary.locator(".spending-summary-values dd").nth(2)).toHaveText(/R\$\s10,00/u);
  await expect(summary.locator(".spending-summary-values dd").nth(3)).toHaveText(/R\$\s70,00/u);
  const distribution = page.getByRole("region", { name: "Onde o mês foi consumido", exact: true });
  await expect(distribution.getByText("Composição parcial", { exact: true })).toBeVisible();
  const food = distribution.locator(".spending-pie-legend button").filter({ hasText: "Alimentação" });
  await expect(food).toContainText("62,50%");
  await food.focus(); await page.keyboard.press("Enter");
  await expect(food).toHaveAttribute("aria-pressed", "true");
  await expect(distribution.getByRole("heading", { name: "Lançamentos de Alimentação", exact: true })).toBeVisible();
  await expect(distribution.locator(".spending-detail-row")).toHaveCount(1);
  await expect(distribution.locator(".spending-detail-row")).toContainText("Mercado fictício");
  await distribution.getByRole("button", { name: "Mostrar todas as categorias", exact: true }).click();
  await expect(distribution.locator(".spending-detail-row")).toHaveCount(2);
  expect(pageErrors).toEqual([]);
  expect(hydrationErrors).toEqual([]);
  for (const width of [320, 390, 768, 1280]) { await page.setViewportSize({ width, height: 1000 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); }
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: "test-results/spending-analysis-desktop.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 }); await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: "test-results/spending-analysis-phone.png", fullPage: true, animations: "disabled" });
  await page.goto(`/compras?mes=${month}&status=PENDING`); await expect(page.locator(".purchase-table tbody tr")).toHaveCount(1);
  await expect(page.locator(".purchase-table tbody tr")).toContainText("Compra pendente fictícia");
  expect(pageErrors).toEqual([]);
  expect(hydrationErrors).toEqual([]);
});

test("category-only API edits leave monetary fields following the API and explicit reconciliation counts one purchase", async ({ page, context, baseURL }) => {
  const source = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id;
  const accountId = "00000000-0000-4000-8000-000000000951";
  const billId = "00000000-0000-4000-8000-000000000952";
  const transactionId = "00000000-0000-4000-8000-000000000953";
  const cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão API fictício',$2,$3) RETURNING id", [fixtureOwner, source, accountId])).rows[0].id;
  await pool.query(`INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,observed_at,observed_version)
    VALUES($1,$2,$3,$4,'Cartão API fictício',5000,'50.00',false,'BRL','2027-01-15',clock_timestamp(),1)`, [fixtureOwner, source, accountId, billId]);
  await pool.query(`INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,rounded_to_cents,currency,status,kind,purchase_date,transaction_date,bill_id,observed_at,observed_version)
    VALUES($1,$2,$3,$4,'Mercado API fictício',5000,'50.00',false,'BRL','POSTED','purchase','2026-12-01','2026-12-01',$5,clock_timestamp(),1)`, [fixtureOwner, source, accountId, transactionId, billId]);
  const manualId = await manualPurchase(cardId, "Mercado manual fictício", "5000", "alimentacao");
  await session(context, baseURL); await page.goto(`/compras?mes=${month}`);
  const row = page.locator(".purchase-table tbody tr").filter({ hasText: "Mercado API fictício" });
  await row.getByText("Ajustar lançamento", { exact: true }).click();
  const adjustment = row.getByRole("form", { name: "Ajustar lançamento Mercado API fictício", exact: true });
  await adjustment.getByLabel("Categoria de consumo", { exact: true }).selectOption("alimentacao");
  await submit(page, adjustment.getByRole("button", { name: "Salvar ajustes locais", exact: true }), "/compras");
  await expect(adjustment.getByRole("status")).toContainText("Ajustes salvos.");
  await expect(adjustment.locator('input[name="revision"]')).toHaveValue("1");
  const saved = (await pool.query("SELECT category_id,amount_cents,month_start,status,kind FROM purchase_adjustments WHERE owner_id=$1 AND transaction_id=$2", [fixtureOwner, transactionId])).rows[0];
  expect(saved).toEqual({ category_id: "alimentacao", amount_cents: null, month_start: null, status: null, kind: null });
  await row.getByText("Já registrei esta compra", { exact: true }).click();
  const link = row.getByRole("form", { name: "Conciliar compra Mercado API fictício", exact: true });
  await expect(link.locator('input[name="revision"]')).toHaveValue("1");
  await link.getByLabel("Compra manual correspondente", { exact: true }).selectOption(manualId); await link.getByRole("checkbox").check();
  await submit(page, link.getByRole("button", { name: "Vincular à compra manual", exact: true }), "/compras");
  const reconciled = page.locator(".purchase-table tbody tr");
  await expect(reconciled).toHaveCount(1);
  await expect(reconciled).toContainText("Mercado manual fictício");
  await expect(reconciled).toContainText("Conciliado com o registro manual; contado uma vez.");
  await expect(reconciled.getByRole("alert")).toHaveCount(0);
  await page.goto(`/analises?mes=${month}`);
  await expect(page.locator(".spending-summary-values dd").nth(1)).toHaveText(/R\$\s50,00/u);
});

test("a direct expense requires confirmation and a complete group before showing a final budget difference", async ({ page, context, baseURL }) => {
  await seedSheet(); await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia')", [fixtureOwner]);
  await pool.query("INSERT INTO bills(owner_id,description,category_id,amount_cents,due_date) VALUES($1,'Conta de água fictícia','moradia',7000,'2027-01-10')", [fixtureOwner]);
  await session(context, baseURL); await page.goto(`/analises?mes=${month}`);
  const water = page.getByRole("article", { name: "Grupo Água", exact: true });
  await expect(water).toContainText("Sem confirmação de consumo");
  const bill = page.locator(".spending-direct-row").filter({ hasText: "Conta de água fictícia" });
  await bill.getByText("Classificar e confirmar", { exact: true }).click();
  const confirmBill = bill.getByRole("form", { name: "Classificar conta Conta de água fictícia", exact: true });
  await confirmBill.getByLabel("Grupo do planejamento", { exact: true }).selectOption("agua"); await confirmBill.getByRole("checkbox").check();
  await submit(page, confirmBill.getByRole("button", { name: "Salvar classificação da conta", exact: true }), "/analises");
  await expect(bill.getByText("Gasto confirmado", { exact: true })).toBeVisible();
  await expect(confirmBill.locator('input[name="revision"]')).toHaveValue("1");
  await water.getByText("Ajustar orçamento", { exact: true }).click();
  const budget = water.getByRole("form", { name: "Definir orçamento de Água", exact: true });
  await budget.getByLabel("Orçamento de Água (R$)", { exact: true }).fill("60,00");
  await submit(page, budget.getByRole("button", { name: "Salvar orçamento", exact: true }), "/analises");
  await expect(budget.locator('input[name="revision"]')).toHaveValue("1");
  await expect(budget.getByRole("alert")).toHaveCount(0);
  await water.getByText("Conferir este grupo", { exact: true }).click();
  const coverage = water.getByRole("form", { name: "Conferir gastos de Água", exact: true });
  await coverage.getByRole("checkbox").check(); await submit(page, coverage.getByRole("button", { name: "Confirmar conferência", exact: true }), "/analises");
  await expect(water.getByText("Conferido", { exact: true })).toBeVisible();
  await expect(coverage.getByRole("alert")).toHaveCount(0);
  await expect(water.locator(":scope > div > strong")).toHaveText([/R\$\s60,00/u, /R\$\s70,00/u, /-R\$\s10,00/u]);
  expect((await pool.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});
