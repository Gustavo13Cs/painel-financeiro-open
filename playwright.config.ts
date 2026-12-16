import { defineConfig, devices } from "@playwright/test";

export const fixtureSecret =
  "e2e-session-secret-for-local-architecture-tests-2026";
export const fixtureOwner = "owner-e2e-finance-fixture";
export const fixtureBankNubankItem = "00000000-0000-4000-8000-000000000011";
export const fixtureBankMercadoPagoItem = "00000000-0000-4000-8000-000000000012";
export const fixtureDatabase =
  process.env.E2E_DATABASE_URL ??
  "postgresql://painel:painel_local_only@127.0.0.1:5432/painel_e2e";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "retain-on-failure",
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev -- --port 3100",
    url: "http://127.0.0.1:3100/entrar",
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      NEXTAUTH_URL: "http://127.0.0.1:3100",
      MARKET_DATA_DISABLED: process.env.E2E_LIVE_MARKET === "true" ? "false" : "true",
      AUTH_SECRET: fixtureSecret,
      AUTH_OIDC_ISSUER: "https://accounts.google.com",
      AUTH_OIDC_CLIENT_ID: "local-oidc-client-for-browser-tests",
      AUTH_OIDC_CLIENT_SECRET: "local-oidc-client-secret-for-browser-tests",
      APP_OWNER_SUBJECT: fixtureOwner,
      DATABASE_URL: fixtureDatabase,
      PLUGGY_CONFIG_SOURCE: "environment",
      PLUGGY_CLIENT_ID: "00000000-0000-4000-8000-000000000010",
      PLUGGY_CLIENT_SECRET: "fictitious-pluggy-client-secret-only-for-browser-tests",
      PLUGGY_NUBANK_ITEM_ID: fixtureBankNubankItem,
      PLUGGY_MERCADO_PAGO_ITEM_ID: fixtureBankMercadoPagoItem,
      INTEGRATION_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      GOOGLE_SHEETS_SOURCES_JSON: JSON.stringify([
        { spreadsheetId: "fictitious-sheet-2026-browser-tests", year: 2026, sheetId: 10, tabTitle: "Gastos Mensais", label: "Planejamento fictício 2026" },
        { spreadsheetId: "fictitious-sheet-2027-browser-tests", year: 2027, sheetId: 10, tabTitle: "Gastos Mensais", label: "Planejamento fictício 2027" },
      ]),
      CRON_SECRET: "fictitious-cron-secret-only-for-browser-tests",
    },
  },
});
