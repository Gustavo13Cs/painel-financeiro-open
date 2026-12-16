import { randomUUID } from "node:crypto";
import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const description = "Compra de responsabilidade fictícia";
async function cleanup() {
  await pool.query("delete from installment_plans where owner_id=$1 and description=$2", [fixtureOwner, description]);
  await pool.query("delete from payment_cards where owner_id=$1 and name='Cartão de responsabilidade fictício'", [fixtureOwner]);
}
async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Explicit local fixture origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
async function submit(page: Page, button: Locator) {
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/parcelas");
  await button.click();
  const response = await saved;
  expect(response.ok()).toBe(true); expect(await response.finished()).toBeNull();
  await expect(page.locator('form button[aria-busy="true"]')).toHaveCount(0);
}
test.beforeAll(async () => {
  if (new URL(fixtureDatabase).pathname !== "/painel_e2e") throw new Error("Dedicated painel_e2e required");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("responsibility includes the reference, persists locally and never reduces the card obligation", async ({ page, context, baseURL }) => {
  const card = (await pool.query("insert into payment_cards(owner_id,name) values($1,'Cartão de responsabilidade fictício') returning id", [fixtureOwner])).rows[0].id;
  const operation = randomUUID(), receipt = { fixture: "immutable-responsibility-receipt" };
  const plan = (await pool.query("insert into installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,anchor_month,anchor_number,total_installments,installment_cents,manual_override) values($1,$2,$3,$4::jsonb,$5,'outros','2027-01-01',6,12,50000,true) returning id", [fixtureOwner, card, operation, JSON.stringify(receipt), description])).rows[0].id;
  const unrelated = async () => (await pool.query(`select
    (select count(*) from card_invoice_payments where owner_id=$1)::text as payments,
    (select count(*) from budget_incomes where owner_id=$1)::text as incomes,
    (select coalesce(sum(amount_cents),0) from sheet_plan_cells where owner_id=$1)::text as planning`, [fixtureOwner])).rows[0];
  const before = await unrelated();
  await session(context, baseURL);
  await page.goto("/parcelas?mes=2027-01");
  const article = page.getByRole("article", { name: `Parcelamento ${description}`, exact: true });
  await article.getByText("Ver parcelas e gerenciar", { exact: true }).click();
  await article.getByText("Atribuir parte a outra pessoa", { exact: true }).click();
  let form = article.getByRole("form", { name: `Responsabilidade de ${description}`, exact: true });
  await form.getByLabel("Pessoa responsável", { exact: true }).fill("Pessoa fictícia");
  await form.getByLabel("Parte de terceiro por parcela (R$)", { exact: true }).fill("350,00");
  await submit(page, form.getByRole("button", { name: "Salvar responsável", exact: true }));
  await expect(article.getByText(/Pessoa fictícia:.*350,00 por parcela/u)).toBeVisible();
  await page.reload();
  await article.getByText("Ver parcelas e gerenciar", { exact: true }).click();
  const reference = article.getByRole("row").filter({ hasText: "Referência conhecida" });
  await expect(reference).toContainText("01/2027"); await expect(reference).toContainText("6 de 12");
  await expect(reference.getByRole("cell").nth(2)).toHaveText(/500,00/u);
  await expect(reference.getByRole("cell").nth(3)).toHaveText(/150,00/u);
  await expect(reference.getByRole("cell").nth(4)).toContainText("350,00");
  const final = article.getByRole("row").filter({ hasText: "12 de 12" });
  await expect(final).toContainText("07/2027");
  await expect(article.getByRole("row")).toHaveCount(8);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: "test-results/installment-responsibility-desktop.png", fullPage: true, animations: "disabled" });
  await article.getByText("Editar responsável", { exact: true }).click();
  form = article.getByRole("form", { name: `Responsabilidade de ${description}`, exact: true });
  await form.getByLabel("Parte de terceiro por parcela (R$)", { exact: true }).fill("600,00");
  await submit(page, form.getByRole("button", { name: "Salvar responsável", exact: true }));
  await expect(form.getByRole("alert")).toContainText("até o valor de cada parcela");
  await expect(form.getByLabel("Parte de terceiro por parcela (R$)", { exact: true })).toHaveValue("600,00");
  await submit(page, form.getByRole("button", { name: "Remover responsável", exact: true }));
  await expect(article.getByText(/Pessoa fictícia:.*por parcela/u)).toHaveCount(0);
  await expect(reference.getByRole("cell").nth(2)).toHaveText(/500,00/u);
  await expect(reference.getByRole("cell").nth(3)).toHaveText(/500,00/u);
  await expect(reference.getByRole("cell").nth(4)).toHaveText(/0,00/u);
  expect(await unrelated()).toEqual(before);
  expect((await pool.query("select creation_payload,installment_cents::text,third_party_label,third_party_cents::text from installment_plans where owner_id=$1 and id=$2", [fixtureOwner, plan])).rows[0]).toEqual({ creation_payload: receipt, installment_cents: "50000", third_party_label: null, third_party_cents: "0" });
});
