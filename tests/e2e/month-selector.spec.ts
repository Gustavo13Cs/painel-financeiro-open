import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { fixtureDatabase, fixtureOwner, fixtureSecret } from "../../playwright.config";
import { todayInSaoPaulo } from "../../src/shared/dates/calendar";

const pool = new Pool({ connectionString: fixtureDatabase, max: 1 });
const budgetLabel = "Mês do orçamento";

test.use({ viewport: { width: 1440, height: 1000 } });

async function session(context: BrowserContext, baseURL: string | undefined) {
  if (!baseURL) throw new Error("An explicit local browser origin is required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({
    token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 },
    secret: fixtureSecret,
    maxAge: 3600,
  });
  await context.addCookies([{
    name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/",
    httpOnly: true, sameSite: "Lax",
  }]);
}

function trigger(page: Page, label = budgetLabel) {
  return page.getByRole("button", { name: new RegExp(label, "u") });
}

function calendar(page: Page, label = budgetLabel) {
  return page.getByRole("dialog", { name: `Escolher mês: ${label}`, exact: true });
}

async function expectInsideViewport(page: Page, popup: Locator) {
  const bounds = await popup.boundingBox();
  const viewport = page.viewportSize();
  expect(bounds).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (!bounds || !viewport) throw new Error("The visible calendar must have viewport bounds.");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test.beforeAll(async () => {
  if (!new URL(fixtureDatabase).pathname.endsWith("_e2e")) {
    throw new Error("The calendar scenarios require a dedicated *_e2e database.");
  }
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
});

test.afterAll(async () => { await pool.end(); });

test("year and month selection only changes the budget after Consultar and preserves browser history", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  let releaseScripts = () => {};
  const scriptsReady = new Promise<void>((resolve) => { releaseScripts = resolve; });
  await context.route("**/_next/static/chunks/**", async (route) => {
    if (route.request().resourceType() === "script") await scriptsReady;
    await route.fallback();
  });
  try {
    await page.goto("/planejamento?mes=2027-01", { waitUntil: "commit" });
    await expect(trigger(page)).toBeDisabled();
    await expect(calendar(page)).not.toBeVisible();
  } finally { releaseScripts(); }
  await page.waitForLoadState("load");
  await expect(trigger(page)).toBeEnabled();
  await trigger(page).click();
  const popup = calendar(page);
  await expect(popup.getByRole("button", { name: "Janeiro de 2027", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/month-selector-desktop.png", animations: "disabled" });
  await popup.getByRole("button", { name: "Escolher ano", exact: true }).click();
  await page.screenshot({ path: "test-results/month-selector-years.png", animations: "disabled" });
  await popup.getByRole("button", { name: "2028", exact: true }).click();
  await expect(page).toHaveURL(/\/planejamento\?mes=2027-01$/u);
  await popup.getByRole("button", { name: "Fevereiro de 2028", exact: true }).click();
  await expect(popup).not.toBeVisible();
  await expect(trigger(page)).toContainText(/fevereiro.*2028/iu);
  await expect(page).toHaveURL(/\/planejamento\?mes=2027-01$/u);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page).toHaveURL(/\/planejamento\?mes=2028-02$/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/planejamento\?mes=2027-01$/u);
  await expect(trigger(page)).toContainText(/janeiro.*2027/iu);
});

test("month grid supports arrow keys, selection and dismissal without accidental submission", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.goto("/painel?mes=2027-01");
  await trigger(page).click();
  const popup = calendar(page);
  const january = popup.getByRole("button", { name: "Janeiro de 2027", exact: true });
  const may = popup.getByRole("button", { name: "Maio de 2027", exact: true });
  await expect(january).toBeFocused();
  await january.press("ArrowRight");
  await expect(popup.getByRole("button", { name: "Fevereiro de 2027", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(may).toBeFocused();
  await expect(january).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.month-selector input[name="mes"]')).toHaveValue("2027-01");
  await page.keyboard.press("Enter");
  await expect(popup).not.toBeVisible();
  await expect(page.locator('.month-selector input[name="mes"]')).toHaveValue("2027-05");
  await expect(page).toHaveURL(/\/painel\?mes=2027-01$/u);
  await trigger(page).click();
  await expect(may).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popup).not.toBeVisible();
  await expect(trigger(page)).toBeFocused();
  await trigger(page).click();
  await page.getByRole("heading", { name: "Visão do mês", exact: true }).click();
  await expect(popup).not.toBeVisible();
  await expect(page).toHaveURL(/\/painel\?mes=2027-01$/u);
});

test("calendar fits narrow screens and offers the current São Paulo month", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.goto("/contas?mes=2027-01");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await trigger(page).click();
    const popup = calendar(page);
    await expect(popup).toBeVisible();
    await expectInsideViewport(page, popup);
    for (const button of await popup.getByRole("button", { name: / de 2027$/u }).all()) {
      const bounds = await button.boundingBox();
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({ path: `test-results/month-selector-${width}.png`, animations: "disabled" });
    await page.keyboard.press("Escape");
  }
  const currentMonth = todayInSaoPaulo().slice(0, 7);
  await trigger(page).click();
  await calendar(page).getByRole("button", { name: "Mês atual", exact: true }).click();
  await expect(calendar(page)).not.toBeVisible();
  await expect(page.locator('.month-selector input[name="mes"]')).toHaveValue(currentMonth);
  await expect(page).toHaveURL(/\/contas\?mes=2027-01$/u);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/contas\\?mes=${currentMonth}$`, "u"));
});

test("movement calendar remains visible when opened farther down the investments page", async ({ page, context, baseURL }) => {
  await session(context, baseURL);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/investimentos?mes=2027-01");
  const label = "Mês das movimentações";
  await trigger(page, label).scrollIntoViewIfNeeded();
  await trigger(page, label).click();
  const popup = calendar(page, label);
  await expect(popup).toBeVisible();
  await expectInsideViewport(page, popup);
  await popup.getByRole("button", { name: "Próximo ano", exact: true }).click();
  await popup.getByRole("button", { name: "Março de 2028", exact: true }).click();
  await expect(popup).not.toBeVisible();
  await expect(page).toHaveURL(/\/investimentos\?mes=2027-01$/u);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page).toHaveURL(/\/investimentos\?mes=2028-03$/u);
});
