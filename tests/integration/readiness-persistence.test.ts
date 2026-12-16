import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgCardsRepository } from "@/modules/cards/infrastructure/pg-cards-repository";
import { PgPlanningBills } from "@/modules/bills/infrastructure/pg-planning-bills";
import { PgBillsRepository } from "@/modules/bills/infrastructure/pg-bills-repository";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";

const owner={ownerId:"readiness-owner-fixture"}, other={ownerId:"readiness-other-fixture"};
const schema="readiness_"+randomUUID().replaceAll("-","");
const clock=()=>new Date("2027-01-05T15:00:00Z");
let pool:Pool,control:Pool,db:ReturnType<typeof createDatabase>;
beforeAll(async()=>{
 const connectionString=process.env.TEST_DATABASE_URL;
 if(!connectionString||new URL(connectionString).pathname!=="/painel_test")throw new Error("Dedicated painel_test required");
 control=new Pool({connectionString,max:1});await control.query(`CREATE SCHEMA "${schema}"`);
 pool=new Pool({connectionString,max:5,options:`-c search_path=${schema}`});db=createDatabase(pool);
 await migrate(db,{migrationsFolder:"drizzle",migrationsSchema:schema});
});
beforeEach(async()=>{await pool.query("TRUNCATE card_payment_signals,card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,card_invoice_bill_links,card_invoice_payments,card_invoices,card_month_coverage,payment_cards,bank_purchase_observations,purchase_adjustments,manual_purchases,bank_open_previews,bank_statement_observations,bank_sources,bill_expense_details,bill_payments,bills,bill_categories,finance_sheet_extras,sheet_plan_cells,sheet_sources");});
afterAll(async()=>{await pool?.end();if(control){try{await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);}finally{await control.end();}}});
async function integrated(){
 const source=randomUUID(),account=randomUUID(),bill=randomUUID();
 await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,clock_timestamp(),1,1)",[owner.ownerId,source,randomUUID()]);
 await pool.query("INSERT INTO bank_statement_observations(owner_id,source_id,account_id,bill_id,account_label,total_cents,reported_total,rounded_to_cents,currency,due_date,closing_date,observed_at,observed_version) VALUES($1,$2,$3,$4,'Cartão fictício',10000,'100.00',false,'BRL','2027-01-09','2027-01-02',clock_timestamp(),1)",[owner.ownerId,source,account,bill]);
 const repo=new PgCardsRepository(db,[source],clock);await repo.synchronizeObserved(owner,[source]);
 const invoice=(await repo.workspace(owner,"2027-01","2027-01-05")).invoices[0]!;
 return {repo,invoice,source,account,view:async()=> (await repo.workspace(owner,"2027-01","2027-01-05")).invoices[0]!};
}
async function planning(){
 const source=randomUUID();await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,$2,'sheet-fictional-readiness',2027,0,'Gastos Mensais','Fictício')",[owner.ownerId,source]);
 const keys=["agua","luz","internet","tv","parcela-veiculo","doacoes","outros"];
 for(const [index,key] of keys.entries())await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01',$3,$3,'expense',$3,$4,1000,1000,1000,true,'synced')",[owner.ownerId,source,key,String.fromCharCode(69+index)+"2"]);
 return {source,repo:new PgPlanningBills(db,[source]),input:{sourceId:source,months:["2027-01"],dueDay:10}};
}
describe("conferência explícita de pagamentos",()=>{
 it("confere o total oficial com prévia paralela sem congelar o valor da API",async()=>{
  const {repo,invoice,source,account,view}=await integrated();
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Cartão fictício','2027-01',123,'1.23',false,$4::jsonb,0,clock_timestamp(),1)",[owner.ownerId,source,account,JSON.stringify([randomUUID()])]);
  expect(await view()).toMatchObject({needsReview:true,canConfirmUnpaid:true});
  await repo.confirmUnpaid(owner,{invoiceId:invoice.id,revision:invoice.revision,checkRevision:0,confirmedOn:"2027-01-05",confirmed:true});
  expect(await view()).toMatchObject({paymentStatus:"unpaid",manualAmountCents:null,needsReview:false});
 });
 it("confirma saldo ainda não pago sem criar pagamento ou segunda despesa",async()=>{
  const {repo,invoice,view}=await integrated();expect(invoice.paymentStatus).toBe("unconfirmed");
  await repo.confirmUnpaid(owner,{invoiceId:invoice.id,revision:invoice.revision,checkRevision:0,confirmedOn:"2027-01-05",confirmed:true});
  expect(await view()).toMatchObject({paymentStatus:"unpaid",paymentCheckedOn:"2027-01-05",paidCents:0n,remainingCents:10000n});
  expect((await pool.query("SELECT count(*)::int AS count FROM card_invoice_payments")).rows[0].count).toBe(0);
  expect((await pool.query("SELECT count(*)::int AS count FROM bills")).rows[0].count).toBe(0);
 });
 it("tem isolamento e CAS em conferências concorrentes",async()=>{
  const {repo,invoice}=await integrated();const input={invoiceId:invoice.id,revision:invoice.revision,checkRevision:0,confirmedOn:"2027-01-05",confirmed:true as const};
  await expect(repo.confirmUnpaid(other,input)).rejects.toMatchObject({code:"card_invoice_not_found"});
  const results=await Promise.allSettled([repo.confirmUnpaid(owner,input),repo.confirmUnpaid(owner,input)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
 });
 it("mudança do total invalida conferência, refresh idêntico a preserva",async()=>{
  const {repo,invoice,source,view}=await integrated();
  await repo.confirmUnpaid(owner,{invoiceId:invoice.id,revision:invoice.revision,checkRevision:0,confirmedOn:"2027-01-05",confirmed:true});
  await pool.query("UPDATE bank_statement_observations SET observed_version=2");await pool.query("UPDATE bank_sources SET last_completed_version=2,lease_version=2 WHERE id=$1",[source]);await repo.synchronizeObserved(owner,[source]);
  expect((await view()).paymentStatus).toBe("unpaid");
  await pool.query("UPDATE bank_statement_observations SET total_cents=12000,reported_total='120.00'");await repo.synchronizeObserved(owner,[source]);
  expect(await view()).toMatchObject({paymentStatus:"unconfirmed",paymentCheckedOn:null});
 });
 it("rejeita data futura, revisão vencida e fatura já parcialmente paga",async()=>{
  const {repo,invoice}=await integrated(),base={invoiceId:invoice.id,revision:invoice.revision,checkRevision:0,confirmed:true as const};
  await expect(repo.confirmUnpaid(owner,{...base,confirmedOn:"2027-01-06"})).rejects.toThrow();
  await expect(repo.confirmUnpaid(owner,{...base,revision:99,confirmedOn:"2027-01-05"})).rejects.toMatchObject({code:"card_stale_revision"});
  await repo.pay(owner,{invoiceId:invoice.id,amountCents:100n,paidOn:"2027-01-05",idempotencyKey:randomUUID()});
  const current=(await repo.workspace(owner,"2027-01","2027-01-05")).invoices[0]!;
  await expect(repo.confirmUnpaid(owner,{...base,revision:current.revision,confirmedOn:"2027-01-05"})).rejects.toMatchObject({code:"card_payment_needs_review"});
 });
 it("permite registrar pagamento manual de fatura oficial mesmo quando há prévia aberta paralela",async()=>{
  const {repo,invoice,source,account,view}=await integrated();
  await pool.query("INSERT INTO bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) VALUES($1,$2,$3,'Cartão fictício','2027-01',123,'1.23',false,$4::jsonb,0,clock_timestamp(),1)",[owner.ownerId,source,account,JSON.stringify([randomUUID()])]);
  expect(await view()).toMatchObject({needsReview:true});
  await repo.pay(owner,{invoiceId:invoice.id,amountCents:10000n,paidOn:"2027-01-05",idempotencyKey:randomUUID()});
  expect(await view()).toMatchObject({paidCents:10000n,remainingCents:0n,paymentStatus:"paid",needsReview:false});
 });
});
describe("contas derivadas do planejamento com prazo informado",()=>{
 it("preserva edição local não paga e pede revisão quando a origem muda",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  const bill=(await pool.query("SELECT id FROM bills WHERE description='Água'")).rows[0];
  await new PgBillsRepository(db).updateBill(owner,{
   billId:bill.id,description:"Água ajustada",categoryId:"moradia",amountCents:1500n,dueDate:"2027-01-10",
  });
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("1500");
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2000 WHERE key='agua'");
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("1500");
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
 });
 it("mantém a escolha local até nova mudança da origem e permite voltar a seguir a planilha",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  const bill=(await pool.query("SELECT id FROM bills WHERE description='Água'")).rows[0];
  await new PgBillsRepository(db).updateBill(owner,{
   billId:bill.id,description:"Água ajustada",categoryId:"moradia",amountCents:1500n,dueDate:"2027-01-10",
  });
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2000 WHERE key='agua'");
  await repo.sync(owner,source);
  await repo.resolveReview(owner,{billId:bill.id,choice:"keep-bill"});
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("1500");
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2500 WHERE key='agua'");
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
  await repo.resolveReview(owner,{billId:bill.id,choice:"use-sheet"});
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=3000 WHERE key='agua'");
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("3000");
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
 });
 it("não perde o ajuste local quando a planilha coincide temporariamente com ele",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  const bill=(await pool.query("SELECT id FROM bills WHERE description='Água'")).rows[0];
  await new PgBillsRepository(db).updateBill(owner,{
   billId:bill.id,description:"Água ajustada",categoryId:"moradia",amountCents:1500n,dueDate:"2027-01-10",
  });
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=1500 WHERE key='agua'");
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2000 WHERE key='agua'");
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("1500");
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
 });
 it("não perde a prova de ajuste local quando a célula da origem desaparece",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  const bill=(await pool.query("SELECT id FROM bills WHERE description='Água'")).rows[0];
  await new PgBillsRepository(db).updateBill(owner,{
   billId:bill.id,description:"Água ajustada",categoryId:"moradia",amountCents:1500n,dueDate:"2027-01-10",
  });
  await pool.query("DELETE FROM sheet_plan_cells WHERE key='agua'");
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
  await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01','agua','agua','expense','agua','E2',2000,2000,2000,true,'synced')",[owner.ownerId,source]);
  await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE id=$1",[bill.id])).rows[0].amount).toBe("1500");
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
 });
 it("invalida uma confirmação de consumo aberta antes de mudar o valor da previsão",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  const bill=(await pool.query("SELECT b.id,d.revision FROM bills b JOIN bill_expense_details d ON d.owner_id=b.owner_id AND d.bill_id=b.id WHERE b.owner_id=$1 AND d.plan_key='agua'",[owner.ownerId])).rows[0];
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2000 WHERE key='agua'");await repo.sync(owner,source);
  const purchases=new PgPurchasesRepository(db,[],clock);
  await expect(purchases.setBillDetail(owner,{billId:bill.id,planKey:"agua",categoryId:"moradia",confirmed:true,revision:bill.revision})).rejects.toMatchObject({code:"purchase_stale_revision"});
  const saved=(await pool.query("SELECT confirmed,revision FROM bill_expense_details WHERE owner_id=$1 AND bill_id=$2",[owner.ownerId,bill.id])).rows[0];
  expect(saved).toEqual({confirmed:false,revision:bill.revision+1});
  await repo.sync(owner,source);
  expect((await pool.query("SELECT revision FROM bill_expense_details WHERE owner_id=$1 AND bill_id=$2",[owner.ownerId,bill.id])).rows[0].revision).toBe(saved.revision);
 });
 it("registra cinco contas uma vez e conserva Doações/Outros sem cobrança",async()=>{
  const {repo,input}=await planning();await Promise.all([repo.register(owner,input),repo.register(owner,input)]);
  const bills=(await pool.query("SELECT description,to_char(due_date,'YYYY-MM-DD') AS due FROM bills ORDER BY description")).rows;
  expect(bills).toHaveLength(5);expect(bills.every(b=>b.due==="2027-01-10")).toBe(true);
  expect(bills.map(b=>b.description)).not.toContain("Doações");expect(bills.map(b=>b.description)).not.toContain("Outros");
  expect((await pool.query("SELECT confirmed FROM bill_expense_details")).rows.every(r=>r.confirmed===false)).toBe(true);
 });
 it("sincroniza previsão e conserva valor confirmado ou com pagamento",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=2000 WHERE key='agua'");await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE description='Água'")).rows[0].amount).toBe("2000");
  await pool.query("UPDATE bill_expense_details SET confirmed=true WHERE plan_key='luz'");
  await pool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) SELECT owner_id,id,$1,100,'2027-01-05' FROM bills WHERE description='Água'",[randomUUID()]);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=3000 WHERE key IN('agua','luz')");await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE description='Água'")).rows[0].amount).toBe("2000");
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE description='Luz'")).rows[0].amount).toBe("1000");
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
 });
 it("zero ou conflito da fonte pede revisão sem apagar obrigação",async()=>{
  const {repo,input,source}=await planning();await repo.register(owner,input);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=0 WHERE key='tv'");await repo.sync(owner,source);
  expect((await pool.query("SELECT amount_cents::text AS amount FROM bills WHERE description='TV'")).rows[0].amount).toBe("1000");
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
 });
 it("nega outro proprietário, fonte não permitida e lease ocupada",async()=>{
  const {repo,input,source}=await planning();await expect(repo.register(other,input)).rejects.toThrow();
  await expect(new PgPlanningBills(db,[]).register(owner,input)).rejects.toThrow();
  await pool.query("UPDATE sheet_sources SET lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1",[source]);
  await expect(repo.register(owner,input)).rejects.toMatchObject({code:"sheet_sync_busy"});
  expect((await pool.query("SELECT count(*)::int AS count FROM bills")).rows[0].count).toBe(0);
 });
 it("materializa novas células positivas após o cadastro autorizado e permite encerrar needs_review",async()=>{
  const {repo,input,source}=await planning();
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=0,base_cents=0,remote_cents=0 WHERE key='tv'");
  await repo.register(owner,input);
  expect((await pool.query("SELECT count(*)::int AS count FROM bills WHERE description='TV'")).rows[0].count).toBe(0);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=8250,base_cents=8250,remote_cents=8250 WHERE key='tv'");
  await repo.sync(owner,source);
  const tv=(await pool.query("SELECT id,amount_cents::text AS amount,to_char(due_date,'YYYY-MM-DD') AS due FROM bills WHERE description='TV'")).rows[0];
  expect(tv).toMatchObject({amount:"8250",due:"2027-01-10"});
  await pool.query("UPDATE bill_expense_details SET confirmed=true WHERE bill_id=$1",[tv.id]);
  await pool.query("UPDATE sheet_plan_cells SET amount_cents=9500,base_cents=9500,remote_cents=9500 WHERE key='tv'");
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(true);
  await repo.resolveReview(owner,{billId:tv.id,choice:"keep-bill"});
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
  await repo.sync(owner,source);
  expect(await repo.needsReview(owner,"2027-01")).toBe(false);
 });
});
