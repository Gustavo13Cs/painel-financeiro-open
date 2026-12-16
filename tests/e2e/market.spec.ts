import { test, expect, type BrowserContext } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { fixtureOwner, fixtureSecret } from "../../playwright.config";

async function session(context: BrowserContext, baseURL?: string) {
  if (!baseURL) throw new Error("Local test origin required.");
  const origin = new URL(baseURL).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const value = await encode({ token: { sub: fixtureOwner, ownerIssuer: "https://accounts.google.com", ownerVersion: 1 }, secret: fixtureSecret, maxAge: 3600 });
  await context.addCookies([{ name: "next-auth.session-token", value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
}

test("market stays private before creating any provider frame", async ({ page }) => {
  await page.goto("/mercado?ativo=PETR4");
  await expect(page).toHaveURL(/\/entrar$/); await expect(page.locator("iframe")).toHaveCount(0);
});

test("asset search changes the graph and keeps private fields out of the provider", async ({ page, context, baseURL }) => {
  await session(context, baseURL); await page.goto("/mercado?ativo=PETR4");
  const chart=page.locator('iframe[title^="Gráfico de preços"]');
  await expect(chart).toHaveCount(1);
  expect(JSON.parse(decodeURIComponent(new URL((await chart.getAttribute("src"))!).hash.slice(1))).symbol).toBe("BMFBOVESPA:PETR4");
  await expect(page.getByText(/15 minutos|15 min/u).first()).toBeVisible();
  const form=page.getByRole("form",{name:"Consultar ativo",exact:true});
  await form.locator('input[name="ativo"]').fill("BOVA11"); await form.getByRole("button").click();
  await expect(page.getByRole("heading",{name:"Gráfico de BOVA11",exact:true})).toBeVisible();
  for(const frame of await page.locator("iframe").all()){
    const url=new URL((await frame.getAttribute("src"))!);expect(url.origin).toBe("https://www.tradingview-widget.com");
    expect(url.toString()).not.toContain(fixtureOwner);expect(url.toString()).not.toContain(fixtureSecret);
    expect(await frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(await frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
  }
});

test("details mount on demand and retain a recovery action when the provider is blocked",async({page,context,baseURL})=>{
  await session(context,baseURL);await page.goto("/mercado?ativo=HGLG11");
  await expect(page.locator("iframe")).toHaveCount(3);
  await page.locator("summary").filter({hasText:"Perfil do ativo"}).click();await expect(page.locator("iframe")).toHaveCount(4);
  await page.locator("summary").filter({hasText:"Perfil do ativo"}).click();await expect(page.locator("iframe")).toHaveCount(3);
  await expect(page.getByRole("button",{name:/Tentar novamente: Gráfico de preços/u})).toBeEnabled();
});

test("invalid symbols cannot change the embed host and the market fits narrow screens",async({page,context,baseURL})=>{
  const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  await session(context,baseURL);await page.goto("/mercado?ativo="+encodeURIComponent('https://invalid.test/<script>'));
  await expect(page.getByRole("alert").filter({ hasText: "Código inválido." })).toBeVisible();
  for(const frame of await page.locator("iframe").all())expect(new URL((await frame.getAttribute("src"))!).origin).toBe("https://www.tradingview-widget.com");
  for(const width of [320,390,768,1280]){
    await page.setViewportSize({width,height:1000});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
