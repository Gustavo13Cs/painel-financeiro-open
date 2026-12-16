import { test, expect, type BrowserContext, type Page, type Locator } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const date = "2026-12-01";
test.use({ viewport: { width: 1440, height: 1000 } });
async function cleanup() {
  for (const table of ["investment_movements", "investment_positions", "market_watchlist"])
    await pool.query(`DELETE FROM ${table} WHERE owner_id=ANY($1::text[])`, [[fixtureOwner, "other-owner-investment-fixture"]]);
}
async function session(context: BrowserContext, baseURL?: string) {
  if (!baseURL) throw new Error("Local browser origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function submit(page: Page, button: Locator, path: string) {
  const response = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === path);
  await button.click(); const completed = await response;
  expect(completed.ok()).toBe(true); expect(await completed.finished()).toBeNull();
  await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);
}
async function fillPosition(form: Locator, name: string, kind = "stock", symbol = "TEST4") {
  await form.getByLabel("Nome do ativo", { exact: true }).fill(name);
  await form.getByLabel("Tipo de investimento", { exact: true }).selectOption(kind);
  await form.getByLabel("Código do ativo", { exact: true }).fill(symbol);
  await form.getByLabel("Instituição ou corretora", { exact: true }).fill("Instituição fictícia");
  await form.getByLabel("Quantidade", { exact: true }).fill("12,12345678");
  await form.getByLabel("Valor aplicado da posição (R$)", { exact: true }).fill("100,01");
  await form.getByLabel("Data de referência da posição", { exact: true }).fill(date);
}
test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e database required.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("portfolio and market require the owner session", async ({ page }) => {
  for (const path of ["/investimentos", "/mercado"]) { await page.goto(path); await expect(page).toHaveURL(/\/entrar$/); }
});

test("position edits preserve exact quantities and movement history never changes budget or snapshots", async ({ page, context, baseURL }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await session(context, baseURL); await page.goto("/investimentos?mes=2026-12");
  const create = page.getByRole("form", { name: "Cadastrar posição", exact: true });
  await fillPosition(create, "Reserva fictícia", "fixed-income", "");
  await submit(page, create.getByRole("button", { name: "Cadastrar posição", exact: true }), "/investimentos");
  await expect(create.getByRole("status")).toContainText("Posição cadastrada");
  const row = page.locator(".portfolio-table tbody").filter({ hasText: "Reserva fictícia" });
  await expect(row).toContainText("Não informado");
  await row.getByText("Atualizar posição de Reserva fictícia", { exact: true }).click();
  const edit = row.getByRole("form", { name: "Atualizar posição Reserva fictícia", exact: true });
  await edit.getByLabel("Saldo informado no extrato (R$)", { exact: true }).fill("105,03");
  await submit(page, edit.getByRole("button", { name: "Salvar posição", exact: true }), "/investimentos");
  await expect(edit.locator('input[name="revision"]')).toHaveValue("2");
  await expect(row).toContainText(/R\$\s105,03/u);
  const budgetBefore = (await pool.query("SELECT (SELECT count(*) FROM bills WHERE owner_id=$1) bills,(SELECT count(*) FROM budget_incomes WHERE owner_id=$1) incomes", [fixtureOwner])).rows[0];
  await page.getByText("Registrar movimentação já realizada", { exact: true }).click();
  const movement = page.getByRole("form", { name: "Registrar movimentação de investimento", exact: true });
  await movement.getByLabel("Valor da movimentação (R$)", { exact: true }).fill("10,07");
  await movement.getByLabel("Data da movimentação", { exact: true }).fill(date);
  await submit(page, movement.getByRole("button", { name: "Registrar movimentação", exact: true }), "/investimentos");
  await expect(page.locator(".portfolio-flow-totals")).toContainText(/R\$\s10,07/u);
  const stored = (await pool.query("SELECT cost_cents,market_value_cents,quantity_atoms FROM investment_positions WHERE owner_id=$1", [fixtureOwner])).rows[0];
  expect(stored).toEqual({ cost_cents: "10001", market_value_cents: "10503", quantity_atoms: "1212345678" });
  expect((await pool.query("SELECT (SELECT count(*) FROM bills WHERE owner_id=$1) bills,(SELECT count(*) FROM budget_incomes WHERE owner_id=$1) incomes", [fixtureOwner])).rows[0]).toEqual(budgetBefore);
  await page.getByText("Corrigir registro", { exact: true }).click();
  const cancel = page.getByRole("form", { name: /Cancelar registro Reserva fictícia/u }); await cancel.getByRole("checkbox").check();
  await submit(page, cancel.getByRole("button", { name: "Cancelar registro no painel", exact: true }), "/investimentos");
  await expect(page.getByText("Registro cancelado", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT cancelled FROM investment_movements WHERE owner_id=$1", [fixtureOwner])).rows[0].cancelled).toBe(true);
  expect(errors).toEqual([]);
});

test("watchlist keeps unknown prices explicit and accepts dated sourced references", async ({ page, context, baseURL }) => {
  await session(context, baseURL); await page.goto("/mercado");
  const create = page.getByRole("form", { name: "Acompanhar ativo", exact: true });
  await create.getByLabel("Nome do ativo", { exact: true }).fill("ETF fictício");
  await create.getByLabel("Tipo de investimento", { exact: true }).selectOption("etf");
  await create.getByLabel("Código do ativo", { exact: true }).fill("TEST11");
  await submit(page, create.getByRole("button", { name: "Adicionar à lista", exact: true }), "/mercado");
  const item = page.getByRole("article", { name: "Acompanhamento ETF fictício", exact: true });
  await expect(item).toContainText("Sem preço informado"); await item.getByText("Atualizar referência", { exact: true }).click();
  const edit = item.getByRole("form", { name: "Atualizar referência ETF fictício", exact: true });
  await edit.getByLabel("Último preço informado (R$)", { exact: true }).fill("25,01");
  await edit.getByLabel("Preço para acompanhar (R$)", { exact: true }).fill("24,00");
  await edit.getByLabel("Data do preço", { exact: true }).fill(date);
  await edit.getByLabel("Fonte da referência", { exact: true }).fill("Extrato fictício de teste");
  await submit(page, edit.getByRole("button", { name: "Salvar referência", exact: true }), "/mercado");
  await expect(edit.locator('input[name="revision"]')).toHaveValue("2");
  await expect(item).toContainText("Fonte: Extrato fictício de teste"); await expect(item).toContainText(/R\$\s1,01 acima/u);
  await page.getByLabel("Filtrar por tipo", { exact: true }).selectOption("fii"); await page.getByRole("button", { name: "Filtrar", exact: true }).click();
  await expect(page.locator(".market-watch-row")).toHaveCount(0);
});

test("all four asset types remain usable at phone and desktop widths without exposing another owner", async ({ page, context, baseURL }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  for (const [index, kind] of (["stock", "fii", "etf", "fixed-income"] as const).entries()) {
    const name = ["Ação fictícia", "Fundo imobiliário fictício", "ETF fictício", "Renda fixa fictícia"][index];
    const symbol = kind === "fixed-income" ? null : `TEST${index + 1}`;
    await pool.query("INSERT INTO investment_positions(owner_id,operation_key,creation_payload,identity_key,name,symbol,kind,institution,quantity_atoms,cost_cents,market_value_cents,as_of) VALUES($1,gen_random_uuid(),'{}',repeat(md5(gen_random_uuid()::text),2),$2,$3,$4,'Instituição fictícia',1000000000,10000,10500,$5)", [fixtureOwner, name, symbol, kind, date]);
    await pool.query("INSERT INTO market_watchlist(owner_id,operation_key,creation_payload,identity_key,name,symbol,kind,target_cents,quote_cents,quoted_on,quote_source) VALUES($1,gen_random_uuid(),'{}',repeat(md5(gen_random_uuid()::text),2),$2,$3,$4,1000,1050,$5,'Referência fictícia')", [fixtureOwner, name, symbol, kind, date]);
  }
  await pool.query("INSERT INTO investment_positions(owner_id,operation_key,creation_payload,identity_key,name,symbol,kind,institution,cost_cents,as_of) VALUES('other-owner-investment-fixture',gen_random_uuid(),'{}',repeat(md5(gen_random_uuid()::text),2),'Posição de outro proprietário','HIDE4','stock','Instituição fictícia',999,$1)", [date]);
  await session(context, baseURL);
  for (const path of ["/investimentos", "/mercado"]) {
    await page.goto(path); await expect(page.getByText("Posição de outro proprietário", { exact: true })).toHaveCount(0);
    if (path === "/investimentos") await page.getByText("Atualizar posição de Ação fictícia", { exact: true }).click();
    else await page.locator(".market-watch-row").first().getByText("Atualizar referência", { exact: true }).click();
    for (const width of [320, 390, 768, 1280]) { await page.setViewportSize({ width, height: 1000 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); }
    for (const [name, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]] as const) {
      await page.setViewportSize({ width, height }); await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `.impeccable/review/${path.slice(1)}-${name}.png`, fullPage: true, animations: "disabled" });
    }
  }
  expect(errors).toEqual([]);
});
