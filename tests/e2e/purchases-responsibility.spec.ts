import { randomUUID } from "node:crypto";
import { test,expect,type BrowserContext,type Locator,type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { fixtureBankNubankItem,fixtureDatabase,fixtureOwner,fixtureSecret } from "../../playwright.config";
import { SHEET_COLUMNS } from "../../src/modules/sheets/domain/sheet-plan";

const pool=new Pool({connectionString:fixtureDatabase,max:1}),month="2027-01",otherOwner="purchase-responsibility-other-e2e";
const tables=["payment_projection_settlements", "purchase_responsibilities","bank_preview_checks","installment_observation_links","installment_plans","card_bank_payments","planning_bill_origins","card_invoice_checks","manual_purchases","purchase_adjustments","bank_purchase_observations","bill_expense_details","expense_budget_targets","expense_month_coverage","card_invoice_bill_links","card_invoice_payments","card_invoices","card_month_coverage","payment_cards","finance_sheet_extras","finance_month_settings","bank_open_previews","bank_statement_observations","bank_sources","sheet_plan_cells","sheet_sources","google_sheet_oauth_intents","google_sheet_grants","bill_payments","bills","bill_categories","budget_incomes"];
async function cleanup(){for(const table of tables)await pool.query(`delete from ${table} where owner_id in ($1,$2)`,[fixtureOwner,otherOwner]);}
async function session(context:BrowserContext,baseURL:string|undefined){
  if(!baseURL||!["127.0.0.1","localhost"].includes(new URL(baseURL).hostname))throw new Error("Explicit local fixture required");
  const origin=new URL(baseURL).origin;await context.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const token=await encode({token:{sub:fixtureOwner,ownerIssuer:"https://accounts.google.com",ownerVersion:1},secret:fixtureSecret,maxAge:3600});
  await context.addCookies([{name:"next-auth.session-token",value:token,domain:"127.0.0.1",path:"/",httpOnly:true,sameSite:"Lax"}]);
}
async function submit(page:Page,button:Locator){const saved=page.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname==="/faturas");await button.click();const response=await saved;expect(response.ok()).toBe(true);expect(await response.finished()).toBeNull();await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);}
async function seed(ownerId:string,itemId:string,withPreview:boolean){
  const source=(await pool.query("insert into bank_sources(owner_id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) values($1,'nubank',$2,now(),1,1) returning id",[ownerId,itemId])).rows[0].id as string;
  const account=randomUUID(),transaction=randomUUID();
  await pool.query("insert into payment_cards(owner_id,name,source_id,account_id) values($1,'Cartão de compras fictício',$2,$3)",[ownerId,source,account]);
  await pool.query("insert into bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version) values($1,$2,$3,$4,'Compra de terceiro fictícia',50000,'500','BRL','PENDING','purchase','2026-12-03','2027-01',now(),1)",[ownerId,source,account,transaction]);
  if(withPreview){
    const own=randomUUID();
    await pool.query("insert into bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version) values($1,$2,$3,$4,'Compra própria fictícia',20000,'200','BRL','PENDING','purchase','2026-12-04','2027-01',now(),1)",[ownerId,source,account,own]);
    await pool.query("insert into bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) values($1,$2,$3,'Cartão de compras fictício','2027-01',70000,'700',false,$4::jsonb,0,now(),1)",[ownerId,source,account,JSON.stringify([transaction,own])]);
  }
  return{sourceId:source,accountId:account,transactionId:transaction};
}
async function planning(){
  const source=(await pool.query("insert into sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label) values($1,'fictitious-sheet-2027-browser-tests',2027,10,'Gastos Mensais','Planejamento fictício 2027') returning id",[fixtureOwner])).rows[0].id;
  for(const column of SHEET_COLUMNS){const cents=column.key==="salario"?"300000":"0";await pool.query("insert into sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) values($1,$2,2027,'2027-01-01',$3,$4,$5,$3,$6,$7,$7,$7,true,'synced')",[fixtureOwner,source,column.key,column.label,column.kind,`${String.fromCharCode(64+column.column)}2`,cents]);}
}
test.use({viewport:{width:1440,height:1000}});
test.beforeAll(async()=>{if(!new URL(fixtureDatabase).pathname.endsWith("_e2e"))throw new Error("Dedicated e2e database required");await migrate(drizzle(pool),{migrationsFolder:"drizzle"});});
test.beforeEach(cleanup);
test.afterAll(async()=>{try{await cleanup();}finally{await pool.end();}});

test("purchase responsibility changes personal budget once, keeps gross invoice and rejects hidden-owner and stale commands",async({page,context,baseURL})=>{
  const own=await seed(fixtureOwner,fixtureBankNubankItem,true),foreign=await seed(otherOwner,randomUUID(),false);await planning();
  const raw=async()=>(await pool.query("select transaction_id,amount_cents::text,status from bank_purchase_observations where owner_id=$1 order by transaction_id",[fixtureOwner])).rows;
  const before=await raw();await session(context,baseURL);
  await page.goto(`/faturas?mes=${month}`);
  const preview=page.getByRole("article",{name:"Cartão de compras fictício",exact:true});
  await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/700,00/u);
  await preview.getByText("Ver compras e atribuir responsabilidade (2)",{exact:true}).click();
  const purchase=preview.getByRole("article",{name:"Compra Compra de terceiro fictícia",exact:true});
  await purchase.getByText("Definir se é de terceiro",{exact:true}).click();
  let form=purchase.getByRole("form",{name:"Responsabilidade da compra Compra de terceiro fictícia",exact:true});
  await form.getByLabel("Responsabilidade da compra",{exact:true}).selectOption("third-party");
  await form.getByLabel("Pessoa responsável",{exact:true}).fill("Pessoa fictícia");await form.getByLabel("Parte de terceiro nesta compra (R$)",{exact:true}).fill("500,00");
  await form.evaluate((node,ids)=>{for(const[key,value]of Object.entries(ids)){const input=node.querySelector<HTMLInputElement>(`input[name="${key}"]`);if(input)input.value=value;}const owner=document.createElement("input");owner.type="hidden";owner.name="ownerId";owner.value="purchase-responsibility-other-e2e";node.append(owner);},foreign);
  await submit(page,form.getByRole("button",{name:"Salvar responsabilidade",exact:true}));
  await expect(form.getByRole("alert")).toContainText("Compra não encontrada");expect((await pool.query("select count(*)::int as n from purchase_responsibilities")).rows[0].n).toBe(0);
  await page.reload();await preview.getByText("Ver compras e atribuir responsabilidade (2)",{exact:true}).click();await purchase.getByText("Definir se é de terceiro",{exact:true}).click();
  form=purchase.getByRole("form",{name:"Responsabilidade da compra Compra de terceiro fictícia",exact:true});
  await form.getByLabel("Responsabilidade da compra",{exact:true}).selectOption("third-party");await form.getByLabel("Pessoa responsável",{exact:true}).fill("Pessoa fictícia");await form.getByLabel("Parte de terceiro nesta compra (R$)",{exact:true}).fill("500,00");
  await submit(page,form.getByRole("button",{name:"Salvar responsabilidade",exact:true}));
  await expect(form.getByRole("status")).toContainText("envio à planilha pendente");await expect(purchase.getByText(/500,00 de terceiro.*parte própria.*0,00/u)).toBeVisible();await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/700,00/u);
  for(const width of[320,390,768,1280]){await page.setViewportSize({width,height:1000});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);}
  await page.screenshot({path:"test-results/purchases-responsibility-desktop.png",fullPage:true,animations:"disabled"});
  await page.goto(`/painel?mes=${month}`);await expect(page.locator(".summary-ledger dd").nth(1)).toHaveText(/200,00/u);
  await page.goto(`/faturas?mes=${month}`);await preview.getByText("Ver compras e atribuir responsabilidade (2)",{exact:true}).click();await purchase.getByText("Editar responsabilidade",{exact:true}).click();
  form=purchase.getByRole("form",{name:"Responsabilidade da compra Compra de terceiro fictícia",exact:true});await form.getByLabel("Responsabilidade da compra",{exact:true}).selectOption("own");await submit(page,form.getByRole("button",{name:"Salvar responsabilidade",exact:true}));
  await expect(purchase.getByText(/500,00 de terceiro/u)).toHaveCount(0);await expect(preview.locator(".bank-preview-amount > strong")).toHaveText(/700,00/u);
  await form.getByLabel("Responsabilidade da compra",{exact:true}).selectOption("third-party");await form.getByLabel("Pessoa responsável",{exact:true}).fill("Pessoa fictícia");await form.getByLabel("Parte de terceiro nesta compra (R$)",{exact:true}).fill("500,00");await form.locator('input[name="revision"]').evaluate(node=>{(node as HTMLInputElement).value="1";});
  await submit(page,form.getByRole("button",{name:"Salvar responsabilidade",exact:true}));await expect(form.getByRole("alert")).toContainText("registro mudou");
  await page.goto(`/painel?mes=${month}`);await expect(page.locator(".summary-ledger dd").nth(1)).toHaveText(/700,00/u);
  expect(await raw()).toEqual(before);expect((await pool.query("select total_cents::text from bank_open_previews where owner_id=$1",[fixtureOwner])).rows[0].total_cents).toBe("70000");
  expect((await pool.query("select decision,amount_cents::text,revision from purchase_responsibilities where owner_id=$1 and source_id=$2 and account_id=$3 and transaction_id=$4",[fixtureOwner,own.sourceId,own.accountId,own.transactionId])).rows[0]).toEqual({decision:"own",amount_cents:"0",revision:2});
  expect((await pool.query("select count(*)::int as n from purchase_responsibilities where owner_id=$1",[otherOwner])).rows[0].n).toBe(0);
});
