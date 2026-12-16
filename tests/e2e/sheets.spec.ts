import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const otherOwner = "other-owner-e2e-sheets-fixture";
const desktop = { width: 1440, height: 1000 };
const phone = { width: 390, height: 844 };
const sourceLabel = (year: number) => `Planejamento fictício ${year}`;

test.use({ viewport: desktop });

async function session(context: BrowserContext, subject = fixtureOwner) {
  const value = await encode({
    token: { sub: subject, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 },
    secret: fixtureSecret,
    maxAge: 3600,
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
      `A página não deve transbordar na largura ${width}px`,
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
  return { origin, externalRequests };
}

async function grantCount() {
  const result = await pool.query("SELECT count(*) AS count FROM google_sheet_grants WHERE owner_id=$1", [fixtureOwner]);
  return result.rows[0].count as string;
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) {
    throw new Error("E2E requires a dedicated *_e2e database.");
  }
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});

test.beforeEach(async () => {
  // The configured single worker shares fixtureOwner with finance.spec.ts.
  // Delete dependent rows first, retaining every unrelated owner's data.
  for (const table of [
    "payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
    "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
    "finance_sheet_extras", "finance_month_settings",
    "bank_open_previews",
    "bank_statement_observations", "bank_sources",
    "sheet_plan_cells", "sheet_sources", "google_sheet_oauth_intents", "google_sheet_grants",
    "bill_payments", "bills", "bill_categories", "budget_incomes",
  ]) {
    await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1, $2)`, [fixtureOwner, otherOwner]);
  }
});

test.afterAll(async () => { await pool.end(); });

test("anonymous and other owners cannot open integrations or planning", async ({ page, context }) => {
  for (const path of ["/integracoes", "/planejamento?mes=2027-02"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/entrar$/);
    await expect(page.getByRole("heading", { name: "Seu mês, com clareza." })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Integrações", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Planejamento", exact: true })).toHaveCount(0);
  }
  await session(context, otherOwner);
  for (const path of ["/integracoes", "/planejamento?mes=2027-02"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/entrar$/);
    await expect(page.getByRole("heading", { name: "Seu mês, com clareza." })).toBeVisible();
  }
  expect((await pool.query("SELECT count(*) AS count FROM sheet_sources WHERE owner_id IN ($1,$2)", [fixtureOwner, otherOwner])).rows[0].count).toBe("0");
});

test("owner sees two disconnected fictional sources and navigates planning years and months locally", async ({ page, context, baseURL }) => {
  const { origin, externalRequests } = await blockExternalRequests(context, baseURL);
  await session(context);
  await page.goto("/integracoes");
  await expect(page.getByRole("heading", { name: "Integrações", exact: true })).toBeVisible();
  await expect(page.getByText("Aguardando autorização", { exact: true })).toBeVisible();
  await expect(page.getByText("Autorizado", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Autorizar Google Sheets", exact: true })).toBeEnabled();
  expect(await grantCount()).toBe("0");

  const currentMonth = todayInSaoPaulo().slice(5, 7);
  for (const year of [2026, 2027]) {
    const source = page.getByRole("region", { name: sourceLabel(year), exact: true });
    await expect(source).toBeVisible();
    await expect(source.getByText("0 de 12", { exact: true })).toBeVisible();
    await expect(source.getByText("Ainda não realizada", { exact: true })).toBeVisible();
    await expect(source.getByRole("button", { name: "Conecte o Google para sincronizar" })).toBeDisabled();
    await expect(source.getByRole("link", { name: "Abrir planejamento", exact: true }))
      .toHaveAttribute("href", `/planejamento?mes=${year}-${currentMonth}`);
    await expect(source.getByRole("link", { name: "Abrir planilha", exact: true }))
      .toHaveAttribute("href", `https://docs.google.com/spreadsheets/d/fictitious-sheet-${year}-browser-tests/edit`);
  }
  await expect(page.getByRole("link", { name: "Abrir faturas", exact: true })).toBeVisible();
  await capture(page, "integracoes");
  await expectResponsiveLayout(page);

  await page.getByRole("region", { name: sourceLabel(2026), exact: true })
    .getByRole("link", { name: "Abrir planejamento", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/planejamento\\?mes=2026-${currentMonth}$`));
  await expect(page.getByRole("heading", { name: "Planejamento", exact: true })).toBeVisible();
  await expect(page.getByText("Referência histórica; os valores não indicam quitação.", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "A sincronização está desconectada." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Conectar Google Sheets", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Conferir prévia da planilha", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ativar sincronização deste mês", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: /Mês do orçamento/u }).click();
  await page.getByRole("dialog", { name: "Escolher mês: Mês do orçamento", exact: true })
    .getByRole("button", { name: "Fevereiro de 2026", exact: true }).click();
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page).toHaveURL(/\/planejamento\?mes=2026-02$/);
  const year2027 = page.getByRole("link", { name: sourceLabel(2027), exact: true });
  await expect(year2027).toHaveAttribute("href", "/planejamento?mes=2027-02");
  await year2027.click();
  await expect(page).toHaveURL(/\/planejamento\?mes=2027-02$/);
  await expect(page.getByRole("link", { name: sourceLabel(2027), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Projeção mensal; os valores não indicam recebimento ou quitação.", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Comece conferindo este mês", exact: true })).toBeVisible();
  await capture(page, "planejamento");
  await expectResponsiveLayout(page);
  await page.getByRole("link", { name: sourceLabel(2026), exact: true }).click();
  await expect(page).toHaveURL(/\/planejamento\?mes=2026-02$/);
  expect(new URL(page.url()).origin).toBe(origin);
  expect(externalRequests).toEqual([]);
  expect(await grantCount()).toBe("0");
});

test("saved authorization with zero active months asks for activation rather than reconnection", async ({ page, context, baseURL }) => {
  const { externalRequests } = await blockExternalRequests(context, baseURL);
  // Presence-only fixture: deliberately not a decryptable credential. This
  // scenario never requests a preview, synchronization or OAuth transition.
  await pool.query(
    "INSERT INTO google_sheet_grants (owner_id,refresh_token_cipher,scope) VALUES ($1,$2,$3)",
    [fixtureOwner, "fictitious-not-decryptable-browser-grant", "https://www.googleapis.com/auth/spreadsheets"],
  );
  await session(context);
  await page.goto("/integracoes");
  await expect(page.getByText("Autorização salva", { exact: true })).toBeVisible();
  await expect(page.getByText("Autorizado", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Aguardando autorização", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Conecte o Google para sincronizar", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sincronizar agora", exact: true })).toHaveCount(0);
  for (const year of [2026, 2027]) {
    const source = page.getByRole("region", { name: sourceLabel(year), exact: true });
    await expect(source.getByText("0 de 12", { exact: true })).toBeVisible();
    await expect(source.getByRole("button", { name: "Ative um mês no planejamento", exact: true })).toBeDisabled();
    await expect(source.getByRole("link", { name: "Abrir planejamento", exact: true })).toBeVisible();
  }
  await capture(page, "integracoes-authorization-saved");
  await expectResponsiveLayout(page);
  await page.getByRole("region", { name: sourceLabel(2027), exact: true })
    .getByRole("link", { name: "Abrir planejamento", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Comece conferindo este mês", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Conferir prévia da planilha", exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "A sincronização está desconectada." })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Conectar Google Sheets", exact: true })).toHaveCount(0);
  await expectResponsiveLayout(page);
  expect((await pool.query("SELECT count(*) AS count FROM sheet_plan_cells WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  expect(await grantCount()).toBe("1");
  expect(externalRequests).toEqual([]);
});

test("persisted planning keeps conflicts and read-only formulas while the unified dashboard counts local planning once", async ({ page, context, baseURL }) => {
  const { externalRequests } = await blockExternalRequests(context, baseURL);
  const result = await pool.query(
    `INSERT INTO sheet_sources (owner_id,spreadsheet_id,year,sheet_id,tab_title,label)
     VALUES ($1,$2,2027,10,'Gastos Mensais',$3) RETURNING id`,
    [fixtureOwner, "fictitious-sheet-2027-browser-tests", sourceLabel(2027)],
  );
  const sourceId = result.rows[0].id as string;
  const cells = [
    { key: "salario", label: "Salário", kind: "income", cell: "B3", amount: "500000", base: "500000", remote: "500000", writable: true, state: "synced" },
    { key: "ganhos-extras", label: "Ganhos Extras", kind: "income", cell: "C3", amount: "20000", base: "10000", remote: "10000", writable: true, state: "pending" },
    { key: "cartao", label: "Cartão", kind: "expense", cell: "D3", amount: "150000", base: "120000", remote: "180000", writable: true, state: "conflict" },
    { key: "agua", label: "Água", kind: "expense", cell: "E3", amount: "3000", base: "3000", remote: "3000", writable: false, state: "synced" },
  ];
  for (const cell of cells) {
    await pool.query(
      `INSERT INTO sheet_plan_cells
       (owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state)
       VALUES ($1,$2,2027,'2027-02-01',$3,$4,$5,$3,$6,$7,$8,$9,$10,$11)`,
      [fixtureOwner, sourceId, cell.key, cell.label, cell.kind, cell.cell, cell.amount, cell.base, cell.remote, cell.writable, cell.state],
    );
  }
  expect(await grantCount()).toBe("0");
  await session(context);
  await page.goto("/planejamento?mes=2027-02");
  await expect(page.getByText("Mês ativado", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "A sincronização está desconectada." })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "1 conflito(s) para revisar e 1 alteração(ões) aguardando envio." })).toBeVisible();
  await expect(page.getByText("Os valores não comprovam recebimento ou pagamento.", { exact: false })).toBeVisible();
  const summary = page.getByRole("region", { name: "Projeção da planilha", exact: true });
  await expect(summary.locator("dd")).toHaveText([/R\$\s5\.200,00/u, /R\$\s1\.530,00/u, /R\$\s3\.670,00/u]);

  const conflict = page.locator(".plan-value-row").filter({ has: page.getByRole("heading", { name: "Cartão", exact: true }) });
  await expect(conflict.getByText("Conflito: escolha o valor que deve permanecer", { exact: true })).toBeVisible();
  await expect(conflict.locator(".plan-amount")).toHaveText(/R\$\s1\.500,00/u);
  const pending = page.locator(".plan-value-row").filter({ has: page.getByRole("heading", { name: "Ganhos Extras", exact: true }) });
  await expect(pending.getByText("Alteração local aguardando envio", { exact: true })).toBeVisible();
  const readonly = page.locator(".plan-value-row").filter({ has: page.getByRole("heading", { name: "Água", exact: true }) });
  await expect(readonly.getByText("Fórmula ou validação: editar no Google", { exact: true })).toBeVisible();
  await expect(page.locator(".plan-cell-editor")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Conecte o Google para sincronizar", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Salvar na planilha", exact: true })).toHaveCount(0);
  await capture(page, "planejamento-populated");
  await capture(page, "planejamento-populated-phone", phone);
  await expectResponsiveLayout(page);

  const stored = await pool.query(
    "SELECT key,amount_cents,base_cents,remote_cents,writable,state FROM sheet_plan_cells WHERE owner_id=$1 AND source_id=$2 ORDER BY key",
    [fixtureOwner, sourceId],
  );
  expect(stored.rows.find((cell) => cell.key === "cartao")).toMatchObject({
    amount_cents: "150000", base_cents: "120000", remote_cents: "180000", state: "conflict",
  });
  expect(stored.rows.find((cell) => cell.key === "ganhos-extras")).toMatchObject({ amount_cents: "20000", state: "pending" });
  expect(stored.rows.find((cell) => cell.key === "agua")).toMatchObject({ writable: false });

  await page.goto("/painel?mes=2027-02");
  await expect(page.getByRole("heading", { name: "Visão do mês", exact: true })).toBeVisible();
  await expect(page.locator(".summary-ledger dd")).toHaveText([/^R\$\s5\.200,00$/u, /^R\$\s1\.530,00$/u, /^R\$\s3\.670,00$/u]);
  await expect(page.getByRole("region", { name: /^Contas e previsões/u }).getByRole("heading", { name: "Água", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Cartões no mês", exact: true }).getByText("Provisão da planilha · detalhamento ainda em revisão", { exact: true })).toBeVisible();
  for (const table of ["budget_incomes", "bills", "bill_payments"]) {
    expect((await pool.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [fixtureOwner])).rows[0].count).toBe("0");
  }
  expect(await grantCount()).toBe("0");
  expect(externalRequests).toEqual([]);
});
