import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";
import { deriveBillSeriesKey } from "../../src/modules/bills/domain/bill-repetition";
import {
  fixtureDatabase,
  fixtureOwner,
  fixtureSecret,
} from "../../playwright.config";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const otherOwner = "other-owner-e2e-finance-fixture";
const desktop = { width: 1440, height: 1000 };
const phone = { width: 390, height: 844 };

test.use({ viewport: desktop });

async function capture(page: Page, name: string, viewport = desktop) {
  await page.setViewportSize(viewport);
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await page.screenshot({
    path: `test-results/${name}.png`,
    fullPage: true,
    animations: "disabled",
    caret: "initial",
  });
}

async function expectResponsiveLayout(page: Page) {
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 1000 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      `A página não deve transbordar na largura ${width}px`,
    ).toBe(true);
  }
  await page.setViewportSize(desktop);
}

async function session(context: BrowserContext, subject = fixtureOwner) {
  const value = await encode({
    token: {
      sub: subject,
      ownerIssuer: "https://accounts.google.com",
      ownerVersion: 1,
    },
    secret: fixtureSecret,
    maxAge: 3600,
  });
  await context.addCookies([
    {
      name: "next-auth.session-token",
      value,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e"))
    throw new Error("E2E requires a dedicated *_e2e database.");
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});
test.beforeEach(async () => {
  for (const table of [
    "payment_projection_settlements", "purchase_responsibilities", "bank_preview_checks", "installment_observation_links", "installment_plans", "card_bank_payments", "planning_bill_origins", "card_invoice_checks", "manual_purchases", "purchase_adjustments", "bank_purchase_observations", "bill_expense_details", "expense_budget_targets", "expense_month_coverage",
    "card_invoice_bill_links", "card_invoice_payments", "card_invoices", "card_month_coverage", "payment_cards",
    "finance_sheet_extras", "finance_month_settings",
    "bank_open_previews",
    "bank_statement_observations",
    "bank_sources",
    "sheet_plan_cells",
    "sheet_sources",
    "google_sheet_oauth_intents",
    "google_sheet_grants",
    "bill_payments",
    "bills",
    "bill_categories",
    "budget_incomes",
  ]) {
    await pool.query(`DELETE FROM ${table} WHERE owner_id IN ($1, $2)`, [
      fixtureOwner,
      otherOwner,
    ]);
  }
});
test.afterAll(async () => {
  await pool.end();
});

test("requests without a session or with another identity cannot open financial pages", async ({
  page,
  context,
}) => {
  await page.goto("/painel");
  await expect(page).toHaveURL(/\/entrar$/);
  await expect(
    page.getByRole("heading", { name: "Seu mês, com clareza." }),
  ).toBeVisible();
  await capture(page, "entrar-desktop");
  await capture(page, "entrar-phone", phone);
  await expectResponsiveLayout(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".entry-access-inner")).toHaveCSS("animation-name", "none");
  await expect(page.getByRole("button", { name: "Entrar com Google" })).toHaveCSS(
    "transition-duration",
    "0s",
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/entrar?error=AccessDenied");
  await expect(page.locator(".form-error[role=alert]")).toHaveText(
    "Não foi possível concluir o acesso. Verifique a conta autorizada e tente novamente.",
  );
  await session(context, otherOwner);
  await page.goto("/contas");
  await expect(page).toHaveURL(/\/entrar$/);
  await context.clearCookies();
  await context.addCookies([
    {
      name: "next-auth.session-token",
      value: "tampered",
      domain: "127.0.0.1",
      path: "/",
    },
  ]);
  await page.goto("/painel");
  await expect(page).toHaveURL(/\/entrar$/);
});

test("the manual flow persists a partial late payment without moving or repeating the expense", async ({
  page,
  context,
  request,
}) => {
  await session(context);
  await page.goto("/painel?mes=2026-02");
  await expect(
    page.getByRole("navigation", { name: "Navegação principal" }).locator('[aria-current="page"]'),
  ).toHaveAttribute("href", "/painel?mes=2026-02");
  const income = page.getByRole("form", {
    name: "Registrar entrada",
    exact: true,
  });
  await income.getByLabel("Descrição da entrada").fill("Salário fictício");
  await income.getByLabel("Valor da entrada").fill("5000,00");
  const incomeStarted = Date.now();
  const incomeSaved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/painel");
  await income.getByRole("button", { name: "Registrar entrada" }).click();
  expect((await incomeSaved).ok()).toBe(true);
  console.info(`manual_flow_income_response_ms=${Date.now() - incomeStarted}`);
  await expect(
    page.getByRole("status").filter({ hasText: "Entrada registrada." }),
  ).toBeVisible();
  await page.reload();
  expect(
    (
      await pool.query(
        "SELECT count(*) AS count FROM budget_incomes WHERE owner_id=$1",
        [fixtureOwner],
      )
    ).rows[0].count,
  ).toBe("1");
  await page.getByRole("link", { name: "Cadastrar uma conta" }).click();
  await expect(page).toHaveURL(/\/contas\?mes=2026-02#new-bill$/);
  await expect(
    page.getByRole("navigation", { name: "Navegação principal" }).locator('[aria-current="page"]'),
  ).toHaveAttribute("href", "/contas?mes=2026-02");
  const create = page.getByRole("form", {
    name: "Cadastrar conta",
    exact: true,
  });
  await expect(create.getByLabel("Vencimento", { exact: true })).toHaveValue("");
  await create
    .getByLabel("Descrição", { exact: true })
    .fill("Aluguel fictício");
  await create.getByLabel("Categoria").selectOption("moradia");
  await create.getByLabel("Valor previsto").fill("1500,00");
  await create.getByLabel("Vencimento", { exact: true }).fill("2026-02-10");
  const postPromise = page.waitForRequest(
    (event) =>
      event.method() === "POST" && new URL(event.url()).pathname === "/contas",
  );
  const billStarted = Date.now();
  const billSaved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/contas");
  await create.getByRole("button", { name: "Cadastrar conta" }).click();
  const post = await postPromise;
  expect((await billSaved).ok()).toBe(true);
  console.info(`manual_flow_bill_response_ms=${Date.now() - billStarted}`);
  await expect(
    page.getByRole("status").filter({ hasText: "Conta cadastrada." }),
  ).toBeVisible();
  await page.reload();
  const row = page.getByRole("article", { name: "Aluguel fictício" });
  await expect(row).toHaveCount(1);
  await expect(row).toBeVisible();
  await capture(page, "contas-populated-desktop");
  await capture(page, "contas-populated-phone", phone);
  await expectResponsiveLayout(page);
  const replayHeaders: Record<string, string> = {
    "content-type": post.headers()["content-type"] ?? "",
    origin: "http://127.0.0.1:3100",
  };
  if (post.headers()["next-action"])
    replayHeaders["next-action"] = post.headers()["next-action"]!;
  const anonymousReplay = await request.post(post.url(), {
    data: post.postDataBuffer()!,
    headers: replayHeaders,
    maxRedirects: 0,
  });
  expect(
    anonymousReplay.headers()["location"] ??
      anonymousReplay.headers()["x-action-redirect"],
  ).toContain("/entrar");
  expect(
    (
      await pool.query(
        "SELECT count(*) AS count FROM bills WHERE owner_id=$1",
        [fixtureOwner],
      )
    ).rows[0].count,
  ).toBe("1");
  await row.getByText("Registrar pagamento", { exact: true }).click();
  const payment = row.getByRole("form", { name: "Registrar pagamento" });
  await payment.getByLabel("Valor pago").fill("500,00");
  await payment.getByLabel("Data do pagamento").fill("2026-03-02");
  await capture(page, "pagamento-desktop");
  await capture(page, "pagamento-phone", phone);
  await page.setViewportSize(desktop);
  const paymentStarted = Date.now();
  const paymentSaved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/contas");
  await payment.getByRole("button", { name: "Confirmar registro" }).click();
  const paymentResponse = await paymentSaved;
  expect(paymentResponse.ok()).toBe(true);
  await paymentResponse.finished();
  await expect(page.getByRole("button", { name: "Salvando…", exact: true })).toHaveCount(0);
  console.info(`manual_flow_payment_response_ms=${Date.now() - paymentStarted}`);
  await expect(row.getByText("Parcialmente paga")).toBeVisible();
  await expect(row.locator(".bill-value").filter({ hasText: /^Pago/ })).toContainText("500,00");
  await page.reload();
  const [balance] = (
    await pool.query(
      "SELECT count(*) AS count, sum(amount_cents)::text AS amount FROM bill_payments WHERE owner_id=$1",
      [fixtureOwner],
    )
  ).rows;
  expect(balance).toEqual({ count: "1", amount: "50000" });
  await page.goto("/painel?mes=2026-02");
  await expect(page.locator(".summary-ledger")).toContainText("3.500,00");
  await capture(page, "painel-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await expect(page.getByRole("article", { name: "Aluguel fictício" })).toBeVisible();
  await capture(page, "painel-phone-populated", phone);
  await expectResponsiveLayout(page);
  await page.goto("/painel?mes=2026-03");
  await expect(page.locator(".summary-ledger")).toContainText("R$");
  const amounts = await page.locator(".summary-ledger dd").allTextContents();
  expect(amounts.every((value) => value.includes("0,00"))).toBe(true);
});

test("invalid monetary input preserves the form and does not create a bill", async ({
  page,
  context,
}) => {
  await session(context);
  await page.goto("/contas?mes=2026-02");
  const form = page.getByRole("form", { name: "Cadastrar conta", exact: true });
  await form
    .getByLabel("Descrição", { exact: true })
    .fill("Não deve ser gravada");
  await form.getByLabel("Valor previsto").fill("1e3");
  await form.getByLabel("Vencimento", { exact: true }).fill("2026-02-10");
  await form.getByRole("button", { name: "Cadastrar conta" }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Descrição", { exact: true })).toHaveValue(
    "Não deve ser gravada",
  );
  await capture(page, "contas-error-desktop");
  await capture(page, "contas-error-phone", phone);
  expect(
    (
      await pool.query(
        "SELECT count(*) AS count FROM bills WHERE owner_id=$1",
        [fixtureOwner],
      )
    ).rows[0].count,
  ).toBe("0");
});

test("monthly bills use the value of each installment and keep their original due day", async ({ page, context }) => {
  await session(context);
  await page.goto("/contas?mes=2027-01#new-bill");
  const form = page.getByRole("form", { name: "Cadastrar conta", exact: true });
  await form.getByLabel("Descrição", { exact: true }).fill("Compromisso mensal fictício");
  await form.getByLabel("Valor previsto").fill("100,05");
  await form.getByLabel("Vencimento", { exact: true }).fill("2027-01-31");
  await form.getByLabel("Repetição", { exact: true }).selectOption("count");
  await form.getByLabel("Quantidade de parcelas").fill("3");
  await expectResponsiveLayout(page);
  await capture(page, "contas-repeticao-desktop");
  await capture(page, "contas-repeticao-phone", phone);
  await page.setViewportSize(desktop);
  const saved = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/contas");
  await form.getByRole("button", { name: "Cadastrar conta", exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(form.getByRole("status")).toHaveText("Contas mensais cadastradas.");
  expect((await pool.query("SELECT description,due_date::text,amount_cents::text FROM bills WHERE owner_id=$1 ORDER BY due_date", [fixtureOwner])).rows).toEqual([
    { description: "Compromisso mensal fictício · parcela 1/3", due_date: "2027-01-31", amount_cents: "10005" },
    { description: "Compromisso mensal fictício · parcela 2/3", due_date: "2027-02-28", amount_cents: "10005" },
    { description: "Compromisso mensal fictício · parcela 3/3", due_date: "2027-03-31", amount_cents: "10005" },
  ]);
  for (const [month, installment] of [["2027-01", "1/3"], ["2027-02", "2/3"], ["2027-03", "3/3"]]) {
    await page.goto(`/contas?mes=${month}`);
    await expect(page.getByRole("article", { name: `Compromisso mensal fictício · parcela ${installment}`, exact: true })).toBeVisible();
  }
  expect((await pool.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("renamed monthly bills retain editing and deletion of their following occurrences", async ({ page, context }) => {
  async function submitCommand(target: Locator, label: string) {
    const response = page.waitForResponse(candidate => candidate.request().method() === "POST" && new URL(candidate.url()).pathname === "/contas");
    await target.getByRole("button", { name: label, exact: true }).click();
    const completed = await response;
    expect(completed.ok()).toBe(true);
    expect(await completed.finished()).toBeNull();
  }
  const seriesKey = randomUUID();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'outros') ON CONFLICT DO NOTHING", [fixtureOwner]);
  for (const [index, dueDate] of ["2027-01-31", "2027-02-28", "2027-03-31"].entries()) {
    await pool.query(
      "INSERT INTO bills(owner_id,idempotency_key,description,category_id,amount_cents,due_date) VALUES($1,$2,$3,'outros',10005,$4)",
      [fixtureOwner, deriveBillSeriesKey(seriesKey, index), `Compromisso mensal fictício · parcela ${index + 1}/3`, dueDate],
    );
  }
  await session(context);
  await page.goto("/contas?mes=2027-02");
  const occurrence = page.getByRole("article", { name: "Compromisso mensal fictício · parcela 2/3", exact: true });
  await occurrence.getByText("Editar ou gerenciar conta", { exact: true }).click();
  const edit = occurrence.getByRole("form", { name: "Editar conta", exact: true });
  await edit.getByLabel("Descrição da conta", { exact: true }).fill("Compromisso renomeado");
  await submitCommand(edit, "Salvar alterações");
  const renamed = page.getByRole("article", { name: "Compromisso renomeado", exact: true });
  await expect(renamed).toBeVisible();
  await page.reload();
  await renamed.getByText("Editar ou gerenciar conta", { exact: true }).click();
  const renamedEdit = renamed.getByRole("form", { name: "Editar conta", exact: true });
  await renamedEdit.getByLabel("Valor previsto (R$)", { exact: true }).fill("110,05");
  await renamedEdit.getByRole("checkbox", { name: /Aplicar valor e categoria também às próximas contas/ }).check();
  await submitCommand(renamedEdit, "Salvar alterações");
  await expect(renamedEdit.getByRole("status")).toHaveText("Conta e próximas ocorrências em aberto atualizadas.");
  expect((await pool.query("SELECT description,due_date::text,amount_cents::text FROM bills WHERE owner_id=$1 ORDER BY due_date", [fixtureOwner])).rows).toEqual([
    { description: "Compromisso mensal fictício · parcela 1/3", due_date: "2027-01-31", amount_cents: "10005" },
    { description: "Compromisso renomeado", due_date: "2027-02-28", amount_cents: "11005" },
    { description: "Compromisso renomeado · parcela 3/3", due_date: "2027-03-31", amount_cents: "11005" },
  ]);
  await renamed.getByText("Excluir conta sem pagamentos", { exact: true }).click();
  const remove = renamed.getByRole("form", { name: "Excluir conta", exact: true });
  await remove.getByRole("checkbox", { name: /Excluir também as próximas contas/ }).check();
  await remove.getByRole("checkbox", { name: "Confirmo que desejo remover esta conta", exact: true }).check();
  await submitCommand(remove, "Excluir conta");
  await expect(renamed).toHaveCount(0);
  expect((await pool.query("SELECT description FROM bills WHERE owner_id=$1 ORDER BY due_date", [fixtureOwner])).rows).toEqual([
    { description: "Compromisso mensal fictício · parcela 1/3" },
  ]);
  expect((await pool.query("SELECT count(*) AS count FROM bill_payments WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
});

test("monthly bills validate an inclusive final month and preserve the form after an error", async ({ page, context }) => {
  await session(context);
  await page.goto("/contas?mes=2028-01#new-bill");
  const form = page.getByRole("form", { name: "Cadastrar conta", exact: true });
  await form.getByLabel("Descrição", { exact: true }).fill("Compromisso com prazo fictício");
  await form.getByLabel("Valor previsto").fill("200,00");
  await form.getByLabel("Vencimento", { exact: true }).fill("2028-01-31");
  await form.getByLabel("Repetição", { exact: true }).selectOption("until");
  await form.getByLabel("Último mês de vencimento").fill("2027-12");
  await form.getByRole("button", { name: "Cadastrar conta", exact: true }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Descrição", { exact: true })).toHaveValue("Compromisso com prazo fictício");
  await expect(form.getByLabel("Repetição", { exact: true })).toHaveValue("until");
  expect((await pool.query("SELECT count(*) AS count FROM bills WHERE owner_id=$1", [fixtureOwner])).rows[0].count).toBe("0");
  await form.getByLabel("Último mês de vencimento").fill("2028-03");
  await form.getByRole("button", { name: "Cadastrar conta", exact: true }).click();
  await expect(form.getByRole("status")).toHaveText("Contas mensais cadastradas.");
  expect((await pool.query("SELECT due_date::text FROM bills WHERE owner_id=$1 ORDER BY due_date", [fixtureOwner])).rows).toEqual([
    { due_date: "2028-01-31" }, { due_date: "2028-02-29" }, { due_date: "2028-03-31" },
  ]);
});

test("phone viewport has no horizontal overflow and no access to other owners' rows", async ({
  page,
  context,
}) => {
  await session(context);
  await pool.query(
    "INSERT INTO budget_incomes (owner_id,description,amount_cents,month_start) VALUES ($1,$2,$3,$4)",
    [otherOwner, "Receita privada de outra pessoa", "999999", "2026-02-01"],
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/painel?mes=2026-02");
  await expect(
    page.getByRole("heading", { name: "Visão do mês" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await expect(page.locator(".summary-ledger")).not.toContainText("9.999,99");
  await capture(page, "painel-phone", phone);
});

test("representative fictional month displays unpaid, partial and paid bills responsively", async ({
  page,
  context,
}) => {
  const today = todayInSaoPaulo();
  const currentMonth = Number(today.slice(5, 7));
  const year = Number(today.slice(0, 4)) + (currentMonth === 12 ? 1 : 0);
  const month = `${year}-${String(currentMonth === 12 ? 1 : currentMonth + 1).padStart(2, "0")}`;
  const examples = [
    { description: "Aluguel", category: "moradia", amount: "180000", paid: "0", due: `${month}-10` },
    { description: "Mercado do mês", category: "alimentacao", amount: "85000", paid: "25000", due: `${month}-15` },
    { description: "Transporte", category: "transporte", amount: "24000", paid: "0", due: `${month}-20` },
    { description: "Plano de saúde", category: "saude", amount: "42000", paid: "42000", due: `${month}-05` },
    { description: "Curso de inglês", category: "educacao", amount: "35000", paid: "0", due: `${month}-23` },
  ];
  await pool.query(
    "INSERT INTO budget_incomes (owner_id,description,amount_cents,month_start) VALUES ($1,$2,$3,$4)",
    [fixtureOwner, "Receita mensal fictícia", "650000", `${month}-01`],
  );
  for (const bill of examples) {
    await pool.query(
      "INSERT INTO bill_categories (owner_id,code) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [fixtureOwner, bill.category],
    );
    const result = await pool.query<{ id: string }>(
      "INSERT INTO bills (owner_id,description,category_id,amount_cents,due_date) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [fixtureOwner, bill.description, bill.category, bill.amount, bill.due],
    );
    const created = result.rows[0];
    if (!created) throw new Error("Não foi possível preparar a conta fictícia.");
    if (bill.paid !== "0") {
      await pool.query(
        "INSERT INTO bill_payments (owner_id,idempotency_key,bill_id,amount_cents,paid_on) VALUES ($1,$2,$3,$4,$5)",
        [fixtureOwner, `visual-${bill.category}`, created.id, bill.paid, today],
      );
    }
  }
  await session(context);
  await page.goto(`/painel?mes=${month}`);
  await expect(page.getByRole("article", { name: "Plano de saúde" }).locator(".status")).toHaveText("Paga");
  await expect(page.getByRole("article", { name: "Mercado do mês" }).locator(".status")).toHaveText("Parcialmente paga");
  await expect(page.getByRole("article", { name: "Aluguel", exact: true }).locator(".status")).toHaveText("Em aberto");
  await capture(page, "painel-current-desktop");
  await page.setViewportSize(phone);
  const addIncome = page.getByRole("link", { name: "Adicionar entrada", exact: true });
  await expect(addIncome).toBeVisible();
  await expect(addIncome).toBeInViewport();
  expect(await addIncome.evaluate(node => node.getBoundingClientRect().top)).toBeLessThan(
    await page.getByRole("article").first().evaluate(node => node.getBoundingClientRect().top),
  );
  await addIncome.click();
  await expect(page).toHaveURL(/#new-income$/);
  expect(new URL(page.url()).searchParams.get("mes")).toBe(month);
  await expect(page.getByRole("heading", { name: "Adicionar uma entrada", exact: true })).toBeInViewport();
  await expect(page.getByRole("form", { name: "Registrar entrada", exact: true }).getByLabel("Descrição da entrada")).toBeInViewport();
  await page.goto(`/painel?mes=${month}`);
  await page.getByRole("link", { name: "Cadastrar uma conta", exact: true }).click();
  await expect(page).toHaveURL(/\/contas\?mes=\d{4}-\d{2}#new-bill$/);
  expect(new URL(page.url()).searchParams.get("mes")).toBe(month);
  await expect(page.getByRole("heading", { name: "Cadastrar conta", exact: true })).toBeInViewport();
  await expect(page.getByRole("form", { name: "Cadastrar conta", exact: true }).getByLabel("Descrição", { exact: true })).toBeInViewport();
  await page.goto(`/painel?mes=${month}`);
  await capture(page, "painel-current-phone", phone);
  await expectResponsiveLayout(page);
  await page.setViewportSize(phone);
  await page.goto(`/contas?mes=${month}`);
  await expect(page.getByRole("article")).toHaveCount(5);
  const createShortcut = page.getByRole("link", { name: "Cadastrar conta", exact: true });
  await expect(createShortcut).toBeInViewport();
  await createShortcut.click();
  await expect(page).toHaveURL(/\/contas\?mes=\d{4}-\d{2}#new-bill$/);
  expect(new URL(page.url()).searchParams.get("mes")).toBe(month);
  await expect(page.getByRole("heading", { name: "Cadastrar conta", exact: true })).toBeInViewport();
  await expect(page.getByRole("form", { name: "Cadastrar conta", exact: true }).getByLabel("Descrição", { exact: true })).toBeInViewport();
  await capture(page, "contas-current-desktop");
  await capture(page, "contas-current-phone", phone);
  await expectResponsiveLayout(page);
});
