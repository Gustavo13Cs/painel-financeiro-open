import { randomUUID } from "node:crypto";
import { test, expect, type BrowserContext } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { fixtureDatabase, fixtureOwner, fixtureSecret, fixtureBankNubankItem } from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const owner = "subscription-e2e-owner";
async function cleanup() {
  // This scenario runs serially in the dedicated browser fixture database.
  await pool.query("TRUNCATE card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,manual_purchases,purchase_adjustments,bank_purchase_observations,bill_expense_details,expense_budget_targets,expense_month_coverage,card_invoice_bill_links,card_invoice_payments,card_invoices,card_month_coverage,payment_cards,finance_sheet_extras,finance_month_settings,bank_open_previews,bank_statement_observations,bank_sources,sheet_plan_cells,sheet_sources,google_sheet_oauth_intents,google_sheet_grants,bill_payments,bills,bill_categories,budget_incomes CASCADE");
}
async function session(context: BrowserContext, baseURL: string | undefined, subject = fixtureOwner) {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Local fixture required");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const token = await encode({ token: { sub: subject, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value: token, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}
test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("Dedicated *_e2e required");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(cleanup);
test.afterAll(async () => { try { await cleanup(); } finally { await pool.end(); } });

test("assinaturas exigem proprietário autorizado", async ({ page, context, baseURL }) => {
  await page.goto("/cartoes/assinaturas?mes=2027-01"); await expect(page).toHaveURL(/\/entrar$/u);
  await session(context, baseURL, owner); await page.goto("/cartoes/assinaturas?mes=2027-01"); await expect(page).toHaveURL(/\/entrar$/u);
  expect((await pool.query("SELECT count(*)::int AS count FROM card_subscriptions")).rows[0].count).toBe(0);
});

test("previsão mensal compartilhada vira cobrança real uma vez e preserva troca futura de cartão", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const source = (await pool.query("INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,'nubank',$2,clock_timestamp(),1,1) RETURNING id", [fixtureOwner, fixtureBankNubankItem])).rows[0].id;
  const account = randomUUID(), unrelated = randomUUID(), historic = randomUUID();
  const card = (await pool.query("INSERT INTO payment_cards(owner_id,name,source_id,account_id) VALUES($1,'Cartão recorrente fictício',$2,$3) RETURNING id", [fixtureOwner, source, account])).rows[0].id;
  const newCard = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Novo cartão fictício') RETURNING id", [fixtureOwner])).rows[0].id;
  async function observation(id: string, description: string, month: string, amount: number, date: string) {
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version) VALUES($1,$2,$3,$4,$5,$6,$7,'BRL','PENDING','purchase',$8,$9,clock_timestamp(),1)", [fixtureOwner, source, account, id, description, amount, (amount / 100).toFixed(2), date, month]);
  }
  await observation(historic, "Ebn*Spotify", "2026-12", 4000, "2026-11-09");
  await observation(unrelated, "Compra avulsa fictícia", "2027-01", 6000, "2026-12-03");
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Cartão recorrente fictício','2027-01',6000,'60.00',false,$4::jsonb,0,clock_timestamp(),1)", [fixtureOwner, source, account, JSON.stringify([unrelated])]);
  await session(context, baseURL);
  await page.goto("/cartoes/assinaturas?mes=2027-01");
  await page.getByText("Adicionar Spotify · R$ 40,00", { exact: true }).click();
  const create = page.getByRole("form", { name: "Cadastrar Spotify", exact: true });
  await create.getByLabel("Pessoa responsável", { exact: true }).fill("Amigo fictício");
  await create.getByLabel("Valor mensal da outra pessoa (R$)", { exact: true }).fill("13,00");
  await create.getByRole("button", { name: "Cadastrar assinatura", exact: true }).click();
  const article = page.getByRole("article", { name: "Assinatura Spotify", exact: true });
  await expect(article).toBeVisible(); await expect(article.getByText("Prevista", { exact: true })).toBeVisible();
  await expect(article.getByText("R$ 27,00", { exact: true })).toBeVisible();
  await page.goto("/painel?mes=2027-01");
  await expect(page.getByRole("region", { name: "Seu orçamento", exact: true }).getByText("R$ 87,00", { exact: true })).toBeVisible();
  const actual = randomUUID(); await observation(actual, "EBN*SPOTIFY", "2027-01", 4000, "2026-12-09");
  await pool.query("UPDATE bank_open_previews SET total_cents=10000,reported_total='100.00',transaction_ids=$1::jsonb WHERE owner_id=$2 AND period_key='2027-01'", [JSON.stringify([unrelated, actual]), fixtureOwner]);
  await page.reload();
  await expect(page.getByRole("region", { name: "Seu orçamento", exact: true }).getByText("R$ 87,00", { exact: true })).toBeVisible();
  await page.goto("/cartoes/assinaturas?mes=2027-01");
  await expect(article.getByText("Cobrança identificada", { exact: true })).toBeVisible();
  await article.getByText("Editar assinatura", { exact: true }).click();
  const edit = article.getByRole("form", { name: "Editar assinatura Spotify", exact: true });
  await edit.getByLabel("Cartão da assinatura", { exact: true }).selectOption(newCard);
  await edit.getByLabel("A partir da fatura de", { exact: true }).fill("2027-02");
  await edit.getByLabel("Valor mensal previsto (R$)", { exact: true }).fill("45,00");
  await edit.getByLabel("Nome como aparece na fatura", { exact: true }).fill("EBN*SPOTIFY\nSPOTIFY\nDM*SPOTIFY");
  await edit.getByRole("button", { name: "Salvar alterações", exact: true }).click();
  await expect(edit.getByRole("status")).toContainText("Assinatura salva");
  await page.goto("/cartoes/assinaturas?mes=2027-02");
  await expect(article.getByText("R$ 32,00", { exact: true })).toBeVisible();
  await expect(article.getByText("Novo cartão fictício · mensal", { exact: true })).toBeVisible();
  await page.goto("/cartoes/assinaturas?mes=2027-01");
  await expect(article.getByText("R$ 27,00", { exact: true })).toBeVisible();
  expect((await pool.query("SELECT merchant_keys FROM card_subscriptions WHERE name='Spotify'")).rows[0].merchant_keys).toEqual(["EBN*SPOTIFY", "SPOTIFY", "DM*SPOTIFY"]);
  expect((await pool.query("SELECT card_id FROM card_subscription_terms WHERE from_month='2027-01-01'")).rows[0].card_id).toBe(card);
  expect((await pool.query("SELECT count(*)::int AS count FROM manual_purchases")).rows[0].count).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/subscriptions-mobile.png", fullPage: true });
});

test("cards de assinaturas mantêm espaçamento e altura independente ao abrir editor ou histórico", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const card = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão layout fictício') RETURNING id", [fixtureOwner])).rows[0].id;
  const subId = randomUUID();
  await pool.query("INSERT INTO card_subscriptions(id,owner_id,operation_key,name,merchant_keys,creation_payload,revision) VALUES($1,$2,$3,'Spotify','[\"EBN*SPOTIFY\"]'::jsonb,'{}'::jsonb,1)", [subId, fixtureOwner, randomUUID()]);
  await pool.query("INSERT INTO card_subscription_terms(subscription_id,owner_id,from_month,card_id,amount_cents,third_party_cents,active) VALUES($1,$2,'2027-01-01',$3,4090,0,true)", [subId, fixtureOwner, card]);
  await session(context, baseURL);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/cartoes/assinaturas?mes=2027-01");

  const createForm = page.getByRole("form", { name: "Cadastrar assinatura manual", exact: true });
  await createForm.getByLabel("Nome da assinatura", { exact: true }).fill("TotalPass");
  await createForm.getByLabel("Valor mensal previsto (R$)", { exact: true }).fill("89,90");
  await createForm.getByLabel("Nome como aparece na fatura").fill("TOTALPASS");
  await createForm.getByRole("button", { name: "Cadastrar assinatura", exact: true }).click();
  await expect(createForm.getByRole("status")).toContainText("Assinatura salva");

  const spotifyCard = page.getByRole("article", { name: "Assinatura Spotify", exact: true });
  const totalPassCard = page.getByRole("article", { name: "Assinatura TotalPass", exact: true });
  await expect(spotifyCard).toBeVisible();
  await expect(totalPassCard).toBeVisible();

  const initialSpotifyBox = await spotifyCard.boundingBox();
  const initialTotalPassBox = await totalPassCard.boundingBox();
  expect(initialSpotifyBox).not.toBeNull();
  expect(initialTotalPassBox).not.toBeNull();
  expect(Math.abs(initialSpotifyBox!.y - initialTotalPassBox!.y)).toBeLessThan(4);

  const [leftBox, rightBox] = initialSpotifyBox!.x < initialTotalPassBox!.x ? [initialSpotifyBox!, initialTotalPassBox!] : [initialTotalPassBox!, initialSpotifyBox!];
  expect(rightBox.x - (leftBox.x + leftBox.width)).toBeGreaterThanOrEqual(20);

  const listBox = await page.locator(".subscription-list").boundingBox();
  const createSectionBox = await page.locator("#new-subscription").boundingBox();
  expect(listBox).not.toBeNull();
  expect(createSectionBox).not.toBeNull();
  expect(createSectionBox!.y - (listBox!.y + listBox!.height)).toBeGreaterThanOrEqual(28);

  await spotifyCard.getByText("Editar assinatura", { exact: true }).click();
  await expect(spotifyCard.locator("details[open]")).toHaveCount(1);
  await expect(totalPassCard.locator("details[open]")).toHaveCount(0);
  const afterEditTotalPassBox = await totalPassCard.boundingBox();
  expect(Math.abs(afterEditTotalPassBox!.height - initialTotalPassBox!.height)).toBeLessThan(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/subscriptions-desktop.png", fullPage: true });

  await spotifyCard.getByText("Histórico de condições", { exact: true }).click();
  await expect(spotifyCard.locator("details[open]")).toHaveCount(2);
  await expect(totalPassCard.locator("details[open]")).toHaveCount(0);
  const afterHistoryTotalPassBox = await totalPassCard.boundingBox();
  expect(Math.abs(afterHistoryTotalPassBox!.height - initialTotalPassBox!.height)).toBeLessThan(1);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
