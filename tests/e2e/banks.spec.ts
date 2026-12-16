import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import {
  fixtureBankMercadoPagoItem, fixtureBankNubankItem,
  fixtureDatabase, fixtureOwner, fixtureSecret,
} from "../../playwright.config";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const otherOwner = "other-owner-e2e-banks-fixture";
const desktop = { width: 1440, height: 1000 };
const phone = { width: 390, height: 844 };
let databaseReady = false;

test.use({ viewport: desktop });

async function selectInvoiceMonth(page: Page, month: string) {
  const names = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
  const targetYear = Number(month.slice(0, 4));
  const trigger = page.getByRole("button", { name: /^Mês da fatura\s/u });
  await trigger.click();
  const calendar = page.getByRole("dialog", { name: "Escolher mês: Mês da fatura", exact: true });
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const year = calendar.getByRole("button", { name: "Escolher ano", exact: true });
  let visibleYear = Number((await year.innerText()).trim());
  while (visibleYear !== targetYear) {
    await calendar.getByRole("button", { name: visibleYear < targetYear ? "Próximo ano" : "Ano anterior", exact: true }).click();
    visibleYear += visibleYear < targetYear ? 1 : -1;
    await expect(year).toHaveText(String(visibleYear));
  }
  await calendar.getByRole("button", { name: `${names[Number(month.slice(5)) - 1]} de ${month.slice(0, 4)}`, exact: true }).click();
  await expect(calendar).not.toBeVisible();
}

async function session(context: BrowserContext, subject = fixtureOwner) {
  const value = await encode({
    token: { sub: subject, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 },
    secret: fixtureSecret, maxAge: 3600,
  });
  await context.addCookies([{
    name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/",
    httpOnly: true, sameSite: "Lax",
  }]);
}

async function capture(page: Page, name: string, viewport = desktop) {
  await page.setViewportSize(viewport);
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await page.screenshot({ path: `test-results/${name}.png`, fullPage: true, animations: "disabled" });
}

async function expectResponsiveLayout(page: Page) {
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 1000 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `Faturas não deve transbordar na largura ${width}px`,
    ).toBe(true);
  }
  await page.setViewportSize(desktop);
}

async function blockExternalRequests(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL) throw new Error("E2E requires an explicit local base URL.");
  const origin = new URL(baseURL).origin;
  const externalRequests: string[] = [];
  await context.route("**/*", async (route) => {
    const requestOrigin = new URL(route.request().url()).origin;
    if (requestOrigin !== origin) {
      externalRequests.push(requestOrigin);
      await route.abort();
      return;
    }
    await route.continue();
  });
  return externalRequests;
}

async function cleanupFixtures() {
  for (const table of [
    "payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
    "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
    "finance_sheet_extras", "finance_month_settings",
    "bank_open_previews",
    "bank_statement_observations", "bank_sources", "sheet_plan_cells", "sheet_sources",
    "google_sheet_oauth_intents", "google_sheet_grants", "bill_payments", "bills", "bill_categories", "budget_incomes",
  ]) {
    await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1,$2)`, [fixtureOwner, otherOwner]);
  }
}

async function seedSource(institution: "nubank" | "mercado-pago") {
  const result = await pool.query(
    `INSERT INTO bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_completed_version,lease_version)
     VALUES($1,$2,$3,clock_timestamp(),clock_timestamp(),1,1) RETURNING id`,
    [fixtureOwner, institution, institution === "nubank" ? fixtureBankNubankItem : fixtureBankMercadoPagoItem],
  );
  return result.rows[0].id as string;
}

async function seedPreview(input: {
  sourceId: string; accountId: string; label: string; period: string; cents: string; reported: string;
  rounded?: boolean; transactions: string[]; excluded?: number; closing?: string; version?: number;
  owner?: string; resolvedBillId?: string;
}) {
  await pool.query(
    `INSERT INTO bank_open_previews
     (owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,
      transaction_ids,excluded_payment_count,expected_closing_date,observed_at,observed_version,resolved_bill_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,clock_timestamp(),$12,$13)`,
    [input.owner ?? fixtureOwner, input.sourceId, input.accountId, input.label, input.period, input.cents, input.reported,
      input.rounded ?? false, JSON.stringify(input.transactions), input.excluded ?? 0, input.closing ?? null,
      input.version ?? 1, input.resolvedBillId ?? null],
  );
}

function adjacentMonth(month: string, direction: -1 | 1) {
  const year = Number(month.slice(0, 4));
  const next = Number(month.slice(5, 7)) + direction;
  return next === 0 ? `${year - 1}-12` : next === 13 ? `${year + 1}-01` : `${year}-${String(next).padStart(2, "0")}`;
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) throw new Error("E2E requires a dedicated *_e2e database.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  databaseReady = true;
});
test.beforeEach(cleanupFixtures);
test.afterAll(async () => {
  try { if (databaseReady) await cleanupFixtures(); }
  finally { await pool.end(); }
});

test("anonymous and other owners cannot open bank statements", async ({ page, context }) => {
  await page.goto("/faturas?mes=2027-02");
  await expect(page).toHaveURL(/\/entrar$/);
  await expect(page.getByRole("heading", { name: "Seu mês, com clareza." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Faturas", exact: true })).toHaveCount(0);
  await session(context, otherOwner);
  await page.goto("/faturas?mes=2027-02");
  await expect(page).toHaveURL(/\/entrar$/);
  expect((await pool.query("SELECT count(*) AS count FROM bank_sources WHERE owner_id IN ($1,$2)", [fixtureOwner, otherOwner])).rows[0].count).toBe("0");
});

test("configured fictional sources have no claimed successful consultation before data is read", async ({ page, context, baseURL }) => {
  const externalRequests = await blockExternalRequests(context, baseURL);
  await session(context);
  await page.goto("/faturas?mes=2027-02");
  await expect(page.getByRole("heading", { name: "Faturas", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Navegação principal" }).getByRole("link", { name: "Faturas", exact: true }))
    .toHaveAttribute("aria-current", "page");
  for (const institution of ["Nubank", "Mercado Pago"]) {
    const source = page.getByRole("region", { name: institution, exact: true });
    await expect(source.getByText("Ainda não consultado", { exact: true })).toBeVisible();
    await expect(source.getByRole("button", { name: "Consultar faturas", exact: true })).toBeEnabled();
    await expect(source.getByText("Consultar relê os dados disponíveis na conexão.", { exact: false })).toBeVisible();
    await expect(source.getByText("Consulta concluída", { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("heading", { name: "Nenhuma fatura fechada neste mês", exact: true })).toBeVisible();
  await expect(page.getByText("A ausência de um registro não comprova ausência de gastos.", { exact: false })).toBeVisible();
  await capture(page, "faturas-empty-desktop");
  await expectResponsiveLayout(page);
  expect((await pool.query("SELECT count(*) AS count FROM bank_statement_observations WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  expect(externalRequests).toEqual([]);
});

test("bank observations show credits missing dates and stale data without changing manual or Sheets totals", async ({ page, context, baseURL }) => {
  const externalRequests = await blockExternalRequests(context, baseURL);
  const source = await pool.query(
    `INSERT INTO bank_sources
     (owner_id,institution,item_id,last_successful_sync_at,last_attempt_at,last_error,last_completed_version,lease_version)
     VALUES ($1,'nubank',$2,'2027-02-02T15:00:00Z','2027-02-03T16:00:00Z','pluggy_unavailable',3,3),
            ($1,'mercado-pago',$3,'2027-02-03T15:00:00Z','2027-02-03T15:00:00Z',null,2,2)
     RETURNING id,institution`,
    [fixtureOwner, fixtureBankNubankItem, fixtureBankMercadoPagoItem],
  );
  const nubank = source.rows.find((entry) => entry.institution === "nubank")!.id as string;
  const mercadoPago = source.rows.find((entry) => entry.institution === "mercado-pago")!.id as string;
  const observations = [
    { sourceId: nubank, account: "00000000-0000-4000-8000-000000000101", bill: "00000000-0000-4000-8000-000000000201", label: "Cartão fictício Nubank", total: "2346", reported: "23.456", rounded: true, due: "2027-02-10", closing: "2027-02-03", observed: "2027-02-02T15:00:00Z", version: 3 },
    { sourceId: nubank, account: "00000000-0000-4000-8000-000000000101", bill: "00000000-0000-4000-8000-000000000202", label: "Cartão fictício preservado", total: "7500", reported: "75.00", rounded: false, due: "2027-02-20", closing: "2027-02-13", observed: "2027-01-20T15:00:00Z", version: 2 },
    { sourceId: mercadoPago, account: "00000000-0000-4000-8000-000000000102", bill: "00000000-0000-4000-8000-000000000203", label: "Cartão fictício Mercado Pago", total: "-2500", reported: "-25.00", rounded: false, due: "2027-02-15", closing: null, observed: "2027-02-03T15:00:00Z", version: 2 },
    { sourceId: mercadoPago, account: "00000000-0000-4000-8000-000000000102", bill: "00000000-0000-4000-8000-000000000204", label: "Cartão fictício de março", total: "99999", reported: "999.99", rounded: false, due: "2027-03-10", closing: null, observed: "2027-02-03T15:00:00Z", version: 2 },
  ];
  for (const entry of observations) {
    await pool.query(
      `INSERT INTO bank_statement_observations
       (owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'BRL',$9,$10,$11,$12)`,
      [fixtureOwner, entry.sourceId, entry.account, entry.bill, entry.label, entry.total, entry.reported, entry.rounded, entry.due, entry.closing, entry.observed, entry.version],
    );
  }
  const otherSource = await pool.query(
    "INSERT INTO bank_sources(owner_id,institution,item_id,last_completed_version,lease_version) VALUES($1,'nubank',$2,1,1) RETURNING id",
    [otherOwner, "00000000-0000-4000-8000-000000000099"],
  );
  await pool.query(
    `INSERT INTO bank_statement_observations
     (owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,observed_at,observed_version)
     VALUES($1,$2,'00000000-0000-4000-8000-000000000199','00000000-0000-4000-8000-000000000299',
       'Cartão de outro proprietário',990000,'9900.00',false,'BRL','2027-02-10','2027-02-03T15:00:00Z',1)`,
    [otherOwner, otherSource.rows[0].id],
  );
  await session(context);
  await page.goto("/faturas?mes=2027-02");
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)")).toHaveCount(3);
  await expect(page.getByRole("columnheader", { name: "Total informado", exact: true })).toBeVisible();
  await expect(page.getByText("Cartão de outro proprietário", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Cartão fictício de março", { exact: true })).toHaveCount(0);
  await expect(page.locator(".bank-disclaimer").getByText("Estes valores não comprovam pagamento.", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Gerenciar cartões, registrar pagamentos e conciliar faturas", exact: true }))
    .toHaveAttribute("href", "/cartoes?mes=2027-02");
  const nubankCard = page.getByRole("region", { name: "Nubank", exact: true });
  await expect(nubankCard.getByText("Falha na última consulta", { exact: true })).toBeVisible();
  await expect(nubankCard.getByRole("alert")).toContainText("Os últimos dados válidos foram preservados.");
  await expect(nubankCard.locator('time[datetime="2027-02-02T15:00:00.000Z"]')).toBeVisible();
  await expect(page.getByRole("region", { name: "Mercado Pago", exact: true }).getByText("Consulta concluída", { exact: true })).toBeVisible();

  const current = page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)").filter({ has: page.getByRole("heading", { name: "Cartão fictício Nubank", exact: true }) });
  await expect(current.locator(".bank-statement-total strong")).toHaveText(/R\$\s23,46/u);
  await current.getByText("Precisão do valor", { exact: true }).click();
  await expect(current.locator(".bank-total-precision p"))
    .toHaveText("Valor recebido: 23.456 BRL. Exibição arredondada para centavos.");
  await expect(current.locator('time[datetime="2027-02-10"]')).toHaveText("10/02/2027");
  const credit = page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)").filter({ has: page.getByRole("heading", { name: "Cartão fictício Mercado Pago", exact: true }) });
  await expect(credit.locator(".bank-statement-total strong")).toHaveText(/-R\$\s25,00/u);
  await expect(credit.getByText("Crédito informado", { exact: true })).toBeVisible();
  await expect(credit.getByText("Precisão do valor", { exact: true })).toHaveCount(0);
  await expect(credit.getByText("Não informado", { exact: true })).toBeVisible();
  const stale = page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)").filter({ has: page.getByRole("heading", { name: "Cartão fictício preservado", exact: true }) });
  await expect(stale.getByText("Não retornada na consulta atual", { exact: true })).toBeVisible();
  await expect(stale.locator('time[datetime="2027-01-20T15:00:00.000Z"]')).toBeVisible();
  await expect(page.getByRole("button", { name: /Registrar pagamento|Confirmar registro/u })).toHaveCount(0);
  await expect(page.getByText("Pago", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Em aberto", { exact: true })).toHaveCount(0);
  await capture(page, "faturas-desktop");
  await capture(page, "faturas-phone", phone);
  await expectResponsiveLayout(page);

  await selectInvoiceMonth(page, "2027-03");
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page).toHaveURL(/\/faturas\?mes=2027-03$/);
  await expect(page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Cartão fictício de março", exact: true })).toBeVisible();
  await expect(page.locator(".bank-statement-total strong")).toHaveText(/R\$\s999,99/u);

  await page.goto("/painel?mes=2027-02");
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s0,00$/u, /^R\$\s0,00$/u, /^R\$\s0,00$/u]);
  await page.goto("/planejamento?mes=2027-02");
  await expect(page.getByRole("heading", { name: "Comece conferindo este mês", exact: true })).toBeVisible();
  for (const table of ["budget_incomes", "bills", "bill_payments", "sheet_plan_cells"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect((await pool.query("SELECT count(*) AS count FROM bank_statement_observations WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("4");
  expect((await pool.query("SELECT count(*) AS count FROM bank_statement_observations WHERE owner_id=$1", [otherOwner])).rows[0].count).toBe("1");
  expect(externalRequests).toEqual([]);
});

test("open previews preserve partial amounts uncertain periods and a manually entered closing forecast", async ({ page, context, baseURL }) => {
  const externalRequests = await blockExternalRequests(context, baseURL);
  const today = todayInSaoPaulo();
  const month = today.slice(0, 7);
  const previousDay = new Date(`${today}T12:00:00Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  const future = adjacentMonth(month, 1);
  const past = adjacentMonth(month, -1);
  const nubank = await seedSource("nubank");
  const mercadoPago = await seedSource("mercado-pago");
  const currentAccount = "00000000-0000-4000-8000-000000000301";
  await seedPreview({ sourceId: nubank, accountId: currentAccount, label: "Cartão parcial fictício", period: month,
    cents: "2346", reported: "23.456", rounded: true, excluded: 1,
    transactions: ["00000000-0000-4000-8000-000000000401", "00000000-0000-4000-8000-000000000402"] });
  await seedPreview({ sourceId: mercadoPago, accountId: "00000000-0000-4000-8000-000000000302", label: "Cartão com crédito fictício", period: month,
    cents: "-1250", reported: "-12.50", closing: today, transactions: ["00000000-0000-4000-8000-000000000403"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000303", label: "Cartão sem período fictício", period: "unassigned",
    cents: "0", reported: "0.00", transactions: ["00000000-0000-4000-8000-000000000404"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000304", label: "Cartão futuro fictício", period: future,
    cents: "3000", reported: "30.00", transactions: ["00000000-0000-4000-8000-000000000405"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000305", label: "Cartão anterior fictício", period: past,
    cents: "2000", reported: "20.00", transactions: ["00000000-0000-4000-8000-000000000406"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000306", label: "Cartão com previsão passada fictícia", period: month,
    cents: "500", reported: "5.00", closing: previousDay.toISOString().slice(0, 10), transactions: ["00000000-0000-4000-8000-000000000407"] });

  await session(context);
  await page.goto(`/faturas?mes=${month}`);
  const formation = page.getByRole("region", { name: /^Faturas em formação/u });
  const review = page.getByRole("region", { name: /^Prévias a conferir/u });
  const current = formation.getByRole("article", { name: "Cartão parcial fictício", exact: true });
  await expect(current.getByText("Aberta · prévia", { exact: true })).toBeVisible();
  await expect(current.getByText("Parcial dos lançamentos disponíveis", { exact: true })).toBeVisible();
  await expect(current.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s23,46/u);
  await expect(current.getByText("2 lançamentos disponíveis", { exact: true })).toBeVisible();
  await expect(current.getByText("1 lançamento de pagamento fora desta prévia.", { exact: true })).toBeVisible();
  await expect(current.getByText("Previsão não informada", { exact: true })).toBeVisible();
  await expect(current.getByText("Disponível após o fechamento", { exact: true })).toBeVisible();
  const credit = formation.getByRole("article", { name: "Cartão com crédito fictício", exact: true });
  await expect(credit.locator(".bank-preview-amount > strong")).toHaveText(/-R\$\s12,50/u);
  await expect(credit.getByText("Informado por você", { exact: true })).toBeVisible();
  await expect(credit.getByText("Aberta · prévia", { exact: true })).toBeVisible();
  await expect(formation.getByRole("article", { name: "Cartão com previsão passada fictícia", exact: true })).toHaveCount(0);
  await expect(review.getByRole("article", { name: "Cartão com previsão passada fictícia", exact: true })
    .getByText("Fechamento a confirmar", { exact: true })).toBeVisible();
  const unassigned = page.getByRole("region", { name: "Período a confirmar", exact: true });
  await expect(unassigned.getByRole("article", { name: "Cartão sem período fictício", exact: true })).toBeVisible();
  await expect(unassigned.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s0,00/u);
  await expect(unassigned.getByText("Aberta · prévia", { exact: true })).toHaveCount(0);
  await expect(unassigned.getByText("Prevista", { exact: true })).toHaveCount(0);
  await expect(formation.getByRole("article", { name: "Cartão futuro fictício", exact: true })).toHaveCount(0);
  await expect(current).toContainText("Período previsto da fatura:");
  await expect(current.locator(".bank-preview-observed")).toContainText("Consultado em");
  await expect(current.locator(".bank-preview-observed")).toContainText("A data da consulta não confirma quando a instituição atualizou os dados.");

  await current.getByText("Informar previsão", { exact: true }).click();
  const forecast = current.getByRole("form", { name: "Prever fechamento de Cartão parcial fictício", exact: true });
  await expect(forecast).toContainText("Informado por você; dados oficiais prevalecem.");
  await forecast.getByLabel("Fechamento previsto", { exact: true }).fill(today);
  await forecast.getByRole("button", { name: "Salvar previsão", exact: true }).click();
  await expect(forecast.getByRole("status")).toHaveText("Previsão de fechamento salva.");
  expect((await pool.query(
    "SELECT expected_closing_date::text AS closing FROM bank_open_previews WHERE owner_id=$1 AND source_id=$2 AND account_id=$3 AND period_key=$4",
    [fixtureOwner, nubank, currentAccount, month],
  )).rows[0].closing).toBe(today);
  await page.reload();
  await expect(current.locator(`time[datetime="${today}"]`)).toHaveText(today.split("-").reverse().join("/"));
  await current.getByText("Precisão do valor", { exact: true }).click();
  await expect(current.locator(".bank-total-precision p"))
    .toHaveText("Parcial antes do arredondamento: 23.456 BRL. Exibição arredondada para centavos.");
  await selectInvoiceMonth(page, future);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(formation.getByRole("article", { name: "Cartão futuro fictício", exact: true }).getByText("Prevista", { exact: true })).toBeVisible();
  await expect(unassigned).toBeVisible();
  await selectInvoiceMonth(page, past);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(formation.getByRole("article", { name: "Cartão anterior fictício", exact: true })).toHaveCount(0);
  await expect(review.getByRole("article", { name: "Cartão anterior fictício", exact: true }).getByText("Fechamento a confirmar", { exact: true })).toBeVisible();
  await expect(unassigned).toBeVisible();
  await page.goto(`/faturas?mes=${month}`);
  await capture(page, "faturas-open-desktop");
  await capture(page, "faturas-open-phone", phone);
  await expectResponsiveLayout(page);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s0,00$/u, /^R\$\s0,00$/u, /^R\$\s0,00$/u]);
  for (const table of ["budget_incomes", "bills", "bill_payments", "sheet_plan_cells"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect(externalRequests).toEqual([]);
});

test("historical previews stay separate and upcoming links use only the closest explicit current period for each card", async ({ page, context, baseURL }) => {
  const externalRequests = await blockExternalRequests(context, baseURL);
  const today = todayInSaoPaulo();
  const month = today.slice(0, 7);
  const next = adjacentMonth(month, 1);
  const later = adjacentMonth(next, 1);
  const previousDay = new Date(`${today}T12:00:00Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  const nubank = await seedSource("nubank");
  const mercadoPago = await seedSource("mercado-pago");
  await pool.query("UPDATE bank_sources SET last_completed_version=2,lease_version=2 WHERE owner_id=$1", [fixtureOwner]);
  const account = "00000000-0000-4000-8000-000000000321";
  const secondAccount = "00000000-0000-4000-8000-000000000322";
  await seedPreview({ sourceId: nubank, accountId: account, label: "Cartão com histórico fictício", period: month,
    cents: "4100", reported: "41.00", transactions: ["00000000-0000-4000-8000-000000000421"] });
  await seedPreview({ sourceId: nubank, accountId: account, label: "Cartão com histórico fictício", period: next,
    cents: "12100", reported: "121.00", version: 2, transactions: ["00000000-0000-4000-8000-000000000422"] });
  await seedPreview({ sourceId: nubank, accountId: account, label: "Cartão com histórico fictício", period: later,
    cents: "23100", reported: "231.00", version: 2, transactions: ["00000000-0000-4000-8000-000000000423"] });
  await seedPreview({ sourceId: mercadoPago, accountId: secondAccount, label: "Cartão com fechamento a conferir fictício", period: month,
    cents: "75000", reported: "750.00", version: 2, closing: previousDay.toISOString().slice(0, 10),
    transactions: ["00000000-0000-4000-8000-000000000424"] });
  await seedPreview({ sourceId: mercadoPago, accountId: secondAccount, label: "Cartão com fechamento a conferir fictício", period: next,
    cents: "56789", reported: "567.89", version: 2, transactions: ["00000000-0000-4000-8000-000000000425"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000323", label: "Cartão em formação fictício", period: month,
    cents: "3100", reported: "31.00", version: 2, transactions: ["00000000-0000-4000-8000-000000000426"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000324", label: "Próximo período desatualizado fictício", period: next,
    cents: "90000", reported: "900.00", transactions: ["00000000-0000-4000-8000-000000000427"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000325", label: "Próximo período resolvido fictício", period: next,
    cents: "80000", reported: "800.00", version: 2, resolvedBillId: "00000000-0000-4000-8000-000000000621",
    transactions: ["00000000-0000-4000-8000-000000000428"] });
  await seedPreview({ sourceId: nubank, accountId: "00000000-0000-4000-8000-000000000327", label: "Histórico sem período fictício", period: "unassigned",
    cents: "700", reported: "7.00", transactions: ["00000000-0000-4000-8000-000000000430"] });
  const otherSource = await pool.query(
    "INSERT INTO bank_sources(owner_id,institution,item_id,last_completed_version,lease_version) VALUES($1,'nubank',$2,1,1) RETURNING id",
    [otherOwner, "00000000-0000-4000-8000-000000000098"],
  );
  await seedPreview({ sourceId: otherSource.rows[0].id, owner: otherOwner,
    accountId: "00000000-0000-4000-8000-000000000326", label: "Próximo período de outro proprietário", period: next,
    cents: "77000", reported: "770.00", transactions: ["00000000-0000-4000-8000-000000000429"] });

  await session(context);
  await page.goto(`/faturas?mes=${month}`);
  const formation = page.getByRole("region", { name: /^Faturas em formação/u });
  const review = page.getByRole("region", { name: /^Prévias a conferir/u });
  await expect(formation.getByRole("article")).toHaveCount(1);
  await expect(formation.getByRole("article", { name: "Cartão em formação fictício", exact: true })).toBeVisible();
  await expect(review.getByRole("article")).toHaveCount(3);
  await expect(review.getByRole("article", { name: "Histórico sem período fictício", exact: true })).toBeVisible();
  await expect(review.getByRole("article", { name: "Cartão com histórico fictício", exact: true })
    .getByText("Não retornada na consulta atual", { exact: true })).toBeVisible();
  await expect(review.getByRole("article", { name: "Cartão com fechamento a conferir fictício", exact: true })
    .getByText("Fechamento a confirmar", { exact: true })).toBeVisible();
  await expect(review).toContainText("Não indicam a fatura atual nem o valor restante a pagar.");
  const nubankSource = page.getByRole("region", { name: "Nubank", exact: true });
  const mercadoPagoSource = page.getByRole("region", { name: "Mercado Pago", exact: true });
  await expect(nubankSource.getByRole("link")).toHaveCount(1);
  await expect(nubankSource.getByRole("link")).toHaveAttribute("href", `/faturas?mes=${next}`);
  await expect(nubankSource.getByRole("link")).toHaveText(/Cartão com histórico fictício.*R\$\s121,00 de parcial/u);
  await expect(mercadoPagoSource.getByRole("link")).toHaveCount(1);
  await expect(mercadoPagoSource.getByRole("link")).toHaveAttribute("href", `/faturas?mes=${next}`);
  await expect(mercadoPagoSource.getByRole("link")).toHaveText(/R\$\s567,89 de parcial/u);
  await expect(nubankSource).toContainText("Os parciais não representam total oficial nem comprovam pagamento.");
  await expect(page.getByText("Próximo período de outro proprietário", { exact: false })).toHaveCount(0);
  await expect(page.getByText("Pago", { exact: true })).toHaveCount(0);
  await nubankSource.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/faturas\\?mes=${next}$`));
  const upcoming = formation.getByRole("article", { name: "Cartão com histórico fictício", exact: true });
  await expect(upcoming.locator(".bank-preview-amount > strong")).toHaveText(/R\$\s121,00/u);
  await expect(upcoming).toContainText("Período previsto da fatura:");
  await expect(formation.getByRole("article", { name: "Próximo período resolvido fictício", exact: true })).toHaveCount(0);
  await page.goto(`/faturas?mes=${month}`);
  await capture(page, "faturas-period-review-desktop");
  await capture(page, "faturas-period-review-phone", phone);
  await expectResponsiveLayout(page);
  expect((await pool.query("SELECT count(*) AS count FROM bank_open_previews WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("9");
  expect((await pool.query("SELECT count(*) AS count FROM card_invoice_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  expect(externalRequests).toEqual([]);
});

test("an official transaction link replaces the preview without hiding unmatched records or creating a second expense", async ({ page, context, baseURL }) => {
  const externalRequests = await blockExternalRequests(context, baseURL);
  const month = todayInSaoPaulo().slice(0, 7);
  const sourceId = await seedSource("nubank");
  const accountId = "00000000-0000-4000-8000-000000000311";
  const billId = "00000000-0000-4000-8000-000000000611";
  const transactionIds = ["00000000-0000-4000-8000-000000000411", "00000000-0000-4000-8000-000000000412"];
  await seedPreview({ sourceId, accountId, label: "Cartão fictício em transição", period: month, cents: "5000", reported: "50.00",
    transactions: transactionIds, closing: `${month}-10` });
  await session(context);
  await page.goto(`/faturas?mes=${month}`);
  const preview = page.getByRole("article", { name: "Cartão fictício em transição", exact: true });
  await expect(preview).toHaveCount(1);
  await expect(page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)")).toHaveCount(0);

  // The first completed-snapshot fixture contains an official bill without a
  // complete transaction membership link. Both observations must remain visible.
  await pool.query(
    `INSERT INTO bank_statement_observations
     (owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version)
     VALUES($1,$2,$3,$4,'Cartão fictício em transição',5000,'50.00',false,'BRL',$5,$6,clock_timestamp(),2)`,
    [fixtureOwner, sourceId, accountId, billId, `${month}-20`, `${month}-11`],
  );
  await pool.query("UPDATE bank_sources SET last_completed_version=2,lease_version=2 WHERE owner_id=$1 AND id=$2", [fixtureOwner, sourceId]);
  await page.reload();
  await expect(preview.getByText("Vínculo a conferir", { exact: true })).toBeVisible();
  await expect(preview.getByText("Aberta · prévia", { exact: true })).toHaveCount(0);
  await expect(preview.getByText("Não retornada na consulta atual", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: /^Prévias a conferir/u }).getByRole("article", { name: "Cartão fictício em transição", exact: true })).toHaveCount(1);
  await expect(page.getByRole("region", { name: /^Faturas em formação/u }).getByRole("article")).toHaveCount(0);
  await expect(preview).toContainText("Confira os registros sem somá-los.");
  await expect(page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)")).toHaveCount(1);

  // Persist the next completed-snapshot result: every transactionId now links
  // explicitly to billId. Repository integration tests exercise that proof;
  // this browser fixture verifies the resulting visibility and official dates.
  await pool.query(
    "UPDATE bank_open_previews SET resolved_bill_id=$4,observed_version=3,observed_at=clock_timestamp() WHERE owner_id=$1 AND source_id=$2 AND account_id=$3 AND period_key=$5",
    [fixtureOwner, sourceId, accountId, billId, month],
  );
  await pool.query("UPDATE bank_statement_observations SET observed_version=3 WHERE owner_id=$1 AND source_id=$2 AND bill_id=$3", [fixtureOwner, sourceId, billId]);
  await pool.query("UPDATE bank_sources SET last_completed_version=3,lease_version=3 WHERE owner_id=$1 AND id=$2", [fixtureOwner, sourceId]);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(preview).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Cartão fictício em transição", exact: true })).toHaveCount(1);
  const official = page.locator(".bank-statements-table tbody > tr:has(.bank-statement-identity)");
  await expect(official).toHaveCount(1);
  await expect(official.getByText("Fechada", { exact: true })).toBeVisible();
  await expect(official.locator(`time[datetime="${month}-11"]`)).toHaveText(`11/${month.slice(5)}/${month.slice(0, 4)}`);
  await expect(page.getByLabel("Fechamento previsto", { exact: true })).toHaveCount(0);
  const retained = (await pool.query(
    "SELECT resolved_bill_id,transaction_ids,expected_closing_date::text AS closing FROM bank_open_previews WHERE owner_id=$1 AND source_id=$2 AND account_id=$3",
    [fixtureOwner, sourceId, accountId],
  )).rows[0];
  expect(retained).toMatchObject({ resolved_bill_id: billId, transaction_ids: transactionIds, closing: `${month}-10` });
  for (const table of ["budget_incomes", "bills", "bill_payments", "sheet_plan_cells"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect(externalRequests).toEqual([]);
});
