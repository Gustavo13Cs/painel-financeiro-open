import { randomUUID } from "node:crypto";
import { currentMigrationCount } from "../support/migration-count";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgBankRepository } from "@/modules/banking/infrastructure/pg-bank-repository";
import { parseBankPurchase, type BankPurchase } from "@/modules/banking/domain/bank-purchase";
import type { BankSnapshot, BankStatement } from "@/modules/banking/application/bank-repository";
import { PgCardsRepository } from "@/modules/cards/infrastructure/pg-cards-repository";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";
import { calculateSpendingReport } from "@/modules/purchases/domain/spending-report";
import type { CreateManualPurchaseInput } from "@/modules/purchases/application/purchases-repository";
import { createDatabase } from "@/server/db/client";

const owner={ownerId:"purchase-fixture-owner-a"},other={ownerId:"purchase-fixture-owner-b"};
const month="2027-01", clock=()=>new Date("2027-03-15T15:00:00Z");
const schema=`purchases_test_${randomUUID().replaceAll("-","")}`;
const migrations={migrationsFolder:"drizzle",migrationsSchema:schema};
let control:Pool|undefined,pool:Pool,database:ReturnType<typeof createDatabase>;
let repo:PgPurchasesRepository,bank:PgBankRepository,cards:PgCardsRepository;
const accountId="10000000-0000-4000-8000-000000000001",billId="20000000-0000-4000-8000-000000000001",transactionId="30000000-0000-4000-8000-000000000001";

beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;
  if(!url||new URL(url).pathname!=="/painel_test")throw new Error("Use o banco dedicado painel_test com dados fictícios.");
  control=new Pool({connectionString:url});
  await control.query(`CREATE SCHEMA "${schema}"`);
  pool=new Pool({connectionString:url,options:`-c search_path=${schema}`});database=createDatabase(pool);
  await migrate(database,migrations);
});
beforeEach(async()=>{
  await pool.query("TRUNCATE card_payment_signals,card_subscription_terms,card_subscriptions,payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,card_bank_payments,planning_bill_origins,card_invoice_checks,expense_month_coverage,expense_budget_targets,bill_expense_details,manual_purchases,purchase_adjustments,bank_purchase_observations,card_invoice_bill_links,card_invoice_payments,card_invoices,card_month_coverage,payment_cards,bank_open_previews,bank_statement_observations,bank_sources,bill_payments,bills,bill_categories,finance_sheet_extras,finance_month_settings,sheet_plan_cells,sheet_sources");
  repo=new PgPurchasesRepository(database,[],clock);bank=new PgBankRepository(database);cards=new PgCardsRepository(database,[],clock);
});
afterAll(async()=>{await pool?.end();if(control){try{await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);}finally{await control.end();}}});
const purchase=(changes:Record<string,unknown>={})=>parseBankPurchase({id:transactionId,accountId,amount:"100.00",currencyCode:"BRL",type:"DEBIT",status:"POSTED",description:"Compra fictícia",date:"2027-01-05T12:00:00Z",creditCardMetadata:{billId},...changes},accountId);
const statement=(changes:Partial<BankStatement>={}):BankStatement=>({accountId,billId,accountLabel:"Cartão integrado fictício",totalCents:10000n,reportedTotal:"100.00",roundedToCents:false,currency:"BRL",dueDate:"2027-01-10",closingDate:"2027-01-02",...changes});
const snapshot=(purchases:BankPurchase[],statements=[statement()]):BankSnapshot=>({statements,purchases,openPreviews:[],transactionBillLinks:purchases.filter(row=>row.status==="POSTED"&&row.billId!==null).map(row=>({accountId:row.accountId,billId:row.billId!,transactionId:row.transactionId}))});
async function save(sourceId:string,input:BankSnapshot){const fence=await bank.acquire(owner,sourceId);await bank.complete(owner,fence,input);return fence;}
async function integrated(input=snapshot([purchase()])){
  const source=await bank.ensureSource(owner,{institution:"nubank",itemId:randomUUID()});
  repo=new PgPurchasesRepository(database,[source.id],clock);cards=new PgCardsRepository(database,[source.id],clock);
  await save(source.id,input);await cards.synchronizeObserved(owner,[source.id]);
  const card=(await cards.workspace(owner,month,"2027-03-15")).cards[0]!;
  return {source,card,id:{sourceId:source.id,accountId,transactionId}};
}
const workspace=()=>repo.workspace(owner,month);
async function manualCard(){return cards.createCard(owner,{name:"Cartão manual fictício",idempotencyKey:randomUUID()});}
const manualInput=(cardId:string,changes:Partial<CreateManualPurchaseInput>={}):CreateManualPurchaseInput=>({cardId,description:"Compra manual fictícia",amountCents:500n,categoryId:"alimentacao",purchaseDate:"2027-01-05",month,status:"POSTED",kind:"purchase",idempotencyKey:randomUUID(),...changes});
async function bill(){
  const id=randomUUID();await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia') ON CONFLICT DO NOTHING",[owner.ownerId]);
  await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Água fictícia','moradia',2000,'2027-01-10')",[owner.ownerId,id]);return id;
}
async function plan(){
  const sourceId=randomUUID();
  await pool.query("INSERT INTO sheet_sources(owner_id,id,spreadsheet_id,year,sheet_id,tab_title,label) VALUES($1,$2,'planilha-ficticia',2027,0,'Gastos Mensais','Plano fictício')",[owner.ownerId,sourceId]);
  await pool.query("INSERT INTO sheet_plan_cells(owner_id,source_id,source_year,month_start,key,label,kind,category_id,cell,amount_cents,base_cents,remote_cents,writable,state) VALUES($1,$2,2027,'2027-01-01','agua','Água','expense','moradia','E2',3000,3000,3000,true,'synced')",[owner.ownerId,sourceId]);
  return sourceId;
}

describe("persistência das compras e conferência de gastos",()=>{
  it("migra vazio, reaplica e preserva valores exatos e recibo imutável",async()=>{
    const card=await manualCard(),input=manualInput(card.id,{amountCents:9007199254740995n});
    const result=await repo.createManual(owner,input);
    await repo.editManual(owner,{...input,id:result.id,amountCents:9007199254740996n,revision:1});
    await migrate(database,migrations);
    expect(await repo.createManual(owner,input)).toEqual(result);
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:9007199254740996n,revision:2});
    expect((await pool.query("SELECT count(*) AS count FROM __drizzle_migrations")).rows).toEqual([{count:currentMigrationCount}]);
  });
  it("criação repetida concorrente gera uma compra e payload diferente conflita",async()=>{
    const input=manualInput((await manualCard()).id);
    const results=await Promise.all([repo.createManual(owner,input),repo.createManual(owner,input)]);
    expect(results[0]).toEqual(results[1]);expect((await workspace()).purchases).toHaveLength(1);
    await expect(repo.createManual(owner,{...input,amountCents:600n})).rejects.toMatchObject({code:"purchase_idempotency_conflict"});
  });
  it("edição CAS concorrente preserva somente a revisão vencedora",async()=>{
    const input=manualInput((await manualCard()).id),created=await repo.createManual(owner,input);
    const results=await Promise.allSettled([600n,700n].map(amountCents=>repo.editManual(owner,{...input,id:created.id,revision:1,amountCents})));
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({status:"rejected",reason:expect.objectContaining({code:"purchase_stale_revision"})}));
    expect((await workspace()).purchases[0]?.revision).toBe(2);
  });
  it("isola cartões, observações, ajustes, vínculos e coberturas por proprietário",async()=>{
    const {card,id}=await integrated();
    expect(await repo.workspace(other,month)).toMatchObject({purchases:[],directExpenses:[],invoiceTotals:[]});
    await expect(repo.createManual(other,manualInput(card.id))).rejects.toMatchObject({code:"purchase_card_not_found"});
    await expect(repo.setAdjustment(other,{...id,amountCents:1n,revision:0,active:true})).rejects.toMatchObject({code:"purchase_not_found"});
    const old=(await workspace()).fingerprints!.cartao!;
    await expect(repo.setCoverage(other,{month,key:"cartao",confirmed:true,fingerprint:old,revision:0})).rejects.toMatchObject({code:"purchase_coverage_stale"});
    expect((await workspace()).purchases[0]?.amountCents).toBe(10000n);
  });
  it("PENDING→POSTED atualiza a mesma observação e usa mês oficial, não data da compra",async()=>{
    const pending=purchase({status:"PENDING",creditCardMetadata:{billForecastDate:month},date:"2026-12-30T12:00:00Z"});
    const {source}=await integrated(snapshot([pending]));
    expect((await workspace()).purchases[0]).toMatchObject({status:"PENDING",monthBasis:"forecast",month});
    await save(source.id,snapshot([purchase({date:"2026-12-30T12:00:00Z"})]));await cards.synchronizeObserved(owner,[source.id]);
    expect((await workspace()).purchases).toHaveLength(1);
    expect((await workspace()).purchases[0]).toMatchObject({status:"POSTED",monthBasis:"official",month,purchaseDate:"2026-12-30",needsReview:false});
  });
  it("ausência do snapshot preserva histórico e o torna stale sem apagar ajuste local",async()=>{
    const {source,id}=await integrated();
    await repo.setAdjustment(owner,{...id,categoryId:"lazer",revision:0,active:true});
    const fence=await bank.acquire(owner,source.id);await bank.complete(owner,fence,[]);
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:10000n,categoryId:"lazer",current:false,needsReview:true});
    expect((await pool.query("SELECT count(*) AS count FROM bank_purchase_observations")).rows).toEqual([{count:"1"}]);
  });
  it("sincronização preserva override, categoria-only não congela valor nem confirma stale",async()=>{
    const {source,id}=await integrated();
    await repo.setAdjustment(owner,{...id,categoryId:"alimentacao",revision:0,active:true});
    await save(source.id,snapshot([purchase({amount:"110.00"})],[statement({totalCents:11000n,reportedTotal:"110.00"})]));await cards.synchronizeObserved(owner,[source.id]);
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:11000n,categoryId:"alimentacao",adjustment:{amountCents:null}});
    await pool.query("UPDATE bank_sources SET last_error='bank_provider_unavailable'");
    expect((await workspace()).purchases[0]?.needsReview).toBe(true);
    await repo.setAdjustment(owner,{...id,amountCents:0n,month,status:"POSTED",kind:"purchase",revision:1,active:true});
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:0n,current:false,needsReview:false,monthBasis:"manual"});
  });
  it("tombstone restaura API sem perder revisão ou decimal original",async()=>{
    const {id}=await integrated();
    await repo.setAdjustment(owner,{...id,amountCents:0n,categoryId:"outros",revision:0,active:true});
    await repo.setAdjustment(owner,{...id,revision:1,active:false});
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:10000n,reportedAmount:"100.00",hasOverride:false,revision:2});
  });
  it("pagamentos ficam excluídos em ambos status e não podem virar compra por override",async()=>{
    const {id}=await integrated(snapshot([purchase({type:"CREDIT",amount:"-100.00",operationType:"PAGAMENTO_FATURA"})]));
    await expect(repo.setAdjustment(owner,{...id,kind:"purchase",amountCents:10000n,revision:0,active:true})).rejects.toMatchObject({code:"purchase_payment_excluded"});
    expect((await workspace()).purchases[0]?.kind).toBe("payment");
    expect(calculateSpendingReport({month,cells:[],workspace:await workspace()}).confirmedDebitCents).toBe(0n);
  });
  it("crédito genérico exige classificação; ESTORNO permanece separado da pizza de débito",async()=>{
    const {id}=await integrated(snapshot([purchase({amount:"-10.00",type:"CREDIT"})],[statement({totalCents:-1000n,reportedTotal:"-10.00"})]));
    expect((await workspace()).purchases[0]).toMatchObject({kind:"unknown",needsReview:true});
    await repo.setAdjustment(owner,{...id,kind:"refund",categoryId:"outros",revision:0,active:true});
    const report=calculateSpendingReport({month,cells:[],workspace:await workspace()});
    expect(report.confirmedCreditCents).toBe(1000n);expect(report.chartCategories).toEqual([]);
  });
  it("valor ausente não vira zero e POSTED sem mês oficial não recebe competência por data",async()=>{
    await integrated(snapshot([purchase({amount:undefined,creditCardMetadata:{}})]));
    expect((await workspace()).purchases[0]).toMatchObject({amountCents:null,month:null,monthBasis:"unknown",needsReview:true});
    expect(calculateSpendingReport({month,cells:[],workspace:await workspace()}).confirmedDebitCents).toBe(0n);
  });
  it("vínculo exato transfere valores manuais sem copiar consumo nem apagar origem",async()=>{
    const {card,id}=await integrated();
    const manual=await repo.createManual(owner,manualInput(card.id,{amountCents:12000n,purchaseDate:"2026-12-28"}));
    await repo.linkManual(owner,{...id,manualId:manual.id,revision:0,confirmed:true});
    await repo.linkManual(owner,{...id,manualId:manual.id,revision:0,confirmed:true});
    const state=await workspace();expect(state.purchases).toHaveLength(1);
    expect(state.purchases[0]).toMatchObject({origin:"api",linkedManualId:manual.id,amountCents:12000n,categoryId:"alimentacao",purchaseDate:"2026-12-28",monthBasis:"manual"});
    expect(state.purchases[0]!.bankObservation).toMatchObject({purchaseDate:"2027-01-05",amountCents:10000n});
    expect((await pool.query("SELECT amount_cents::text AS amount FROM bank_purchase_observations")).rows).toEqual([{amount:"10000"}]);
    expect((await pool.query("SELECT count(*) AS count FROM manual_purchases")).rows).toEqual([{count:"1"}]);
  });
  it("vínculo recusa outro cartão e override incompatível sem alterar manual",async()=>{
    const {card,id}=await integrated(),wrong=await manualCard();
    const unrelated=await repo.createManual(owner,manualInput(wrong.id));
    await expect(repo.linkManual(owner,{...id,manualId:unrelated.id,revision:0,confirmed:true})).rejects.toMatchObject({code:"purchase_link_conflict"});
    const candidate=await repo.createManual(owner,manualInput(card.id));
    await repo.setAdjustment(owner,{...id,amountCents:600n,revision:0,active:true});
    await expect(repo.linkManual(owner,{...id,manualId:candidate.id,revision:1,confirmed:true})).rejects.toMatchObject({code:"purchase_link_conflict"});
    expect((await pool.query("SELECT count(*) AS count FROM manual_purchases WHERE linked_transaction_id IS NOT NULL")).rows).toEqual([{count:"0"}]);
  });
  it("dois manuais concorrentes não podem absorver a mesma transação",async()=>{
    const {card,id}=await integrated();
    const first=await repo.createManual(owner,manualInput(card.id)),second=await repo.createManual(owner,manualInput(card.id));
    const results=await Promise.allSettled([first,second].map(row=>repo.linkManual(owner,{...id,manualId:row.id,revision:0,confirmed:true})));
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect((await workspace()).purchases).toHaveLength(2);
  });
  it("confirmar conta usa valor registrado e não liquidação nem categoria como planKey implícita",async()=>{
    const billId=await bill();
    await pool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) VALUES($1,$2,'pagamento-ficticio',500,'2027-01-08')",[owner.ownerId,billId]);
    expect((await workspace()).directExpenses[0]).toMatchObject({confirmed:false,planKey:null,amountCents:2000n});
    await repo.setBillDetail(owner,{billId,planKey:"agua",categoryId:"moradia",confirmed:true,revision:0});
    expect((await workspace()).directExpenses[0]).toMatchObject({confirmed:true,planKey:"agua",amountCents:2000n,revision:1});
    expect((await pool.query("SELECT amount_cents::text AS amount FROM bills")).rows).toEqual([{amount:"2000"}]);
  });
  it("conta que representa fatura não confirma consumo novamente",async()=>{
    const card=await manualCard(),billId=await bill();
    const invoice=await cards.createManualInvoice(owner,{cardId:card.id,month,amountCents:2000n,dueDate:"2027-01-10",idempotencyKey:randomUUID()});
    await cards.reconcileBill(owner,{invoiceId:invoice.id,billId,confirmed:true});
    await expect(repo.setBillDetail(owner,{billId,planKey:null,categoryId:"outros",confirmed:true,revision:0})).rejects.toMatchObject({code:"purchase_bill_linked"});
    expect((await workspace()).directExpenses[0]?.linkedToInvoice).toBe(true);
  });
  it("vínculo de planejamento respeita lease/pending Sheets e não altera confirmação",async()=>{
    const billId=await bill();await plan();
    await pool.query("UPDATE sheet_sources SET lease_until=clock_timestamp()+interval '60 seconds'");
    await expect(repo.setBillDetail(owner,{billId,planKey:"agua",categoryId:"moradia",confirmed:true,revision:0})).rejects.toMatchObject({code:"sheet_sync_busy"});
    await pool.query("UPDATE sheet_sources SET lease_until=NULL");await pool.query("UPDATE sheet_plan_cells SET state='pending'");
    await expect(repo.setBillDetail(owner,{billId,planKey:"agua",categoryId:"moradia",confirmed:true,revision:0})).rejects.toMatchObject({code:"sheet_adjustment_pending"});
    expect((await workspace()).directExpenses[0]?.confirmed).toBe(false);
  });
  it("orçamento manual zero tem CAS e não confirma gasto automaticamente",async()=>{
    await repo.setBudgetTarget(owner,{month,key:"cartao",amountCents:0n,active:true,revision:0});
    const results=await Promise.allSettled([10n,20n].map(amountCents=>repo.setBudgetTarget(owner,{month,key:"cartao",amountCents,active:true,revision:1})));
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect((await workspace()).targets[0]?.revision).toBe(2);expect((await workspace()).purchases).toEqual([]);
  });
  it("coverage CAS recusa tela stale e não altera gasto nem infere total com confirmação parcial",async()=>{
    const billId=await bill();await plan();
    await repo.setBillDetail(owner,{billId,planKey:"agua",categoryId:"moradia",confirmed:true,revision:0});
    const previous=await workspace();
    expect(calculateSpendingReport({month,cells:[],workspace:previous}).rows.find(row=>row.key==="agua")?.coverage).toBe("partial");
    await repo.setBudgetTarget(owner,{month,key:"agua",amountCents:4000n,active:true,revision:0});
    await expect(repo.setCoverage(owner,{month,key:"agua",confirmed:true,fingerprint:previous.fingerprints!.agua!,revision:0})).rejects.toMatchObject({code:"purchase_coverage_stale"});
    const current=await workspace();await repo.setCoverage(owner,{month,key:"agua",confirmed:true,fingerprint:current.fingerprints!.agua!,revision:0});
    expect(calculateSpendingReport({month,cells:[],workspace:await workspace()}).rows.find(row=>row.key==="agua")).toMatchObject({coverage:"complete",debitCents:2000n,plannedCents:4000n});
  });
  it("refresh idêntico e pagamento não invalidam fingerprint de consumo",async()=>{
    const {source,id}=await integrated();await repo.setAdjustment(owner,{...id,categoryId:"outros",revision:0,active:true});
    const before=await workspace();
    await save(source.id,snapshot([purchase()]));await cards.synchronizeObserved(owner,[source.id]);
    expect((await workspace()).fingerprints!.cartao).toBe(before.fingerprints!.cartao);
    const invoice=(await workspace()).invoiceTotals![0]!;
    await cards.pay(owner,{invoiceId:invoice.id,amountCents:1000n,paidOn:"2027-01-10",idempotencyKey:randomUUID()});
    expect((await workspace()).fingerprints!.cartao).toBe(before.fingerprints!.cartao);
    await save(source.id,snapshot([purchase(),purchase({id:randomUUID(),amount:"-10.00",type:"CREDIT",operationType:"PAGAMENTO_FATURA"})]));
    await cards.synchronizeObserved(owner,[source.id]);
    expect((await workspace()).fingerprints!.cartao).toBe(before.fingerprints!.cartao);
  });
  it("invoiceTotals e planejamento retornam dados do mesmo snapshot usado pelo fingerprint",async()=>{
    const {source}=await integrated();await plan();
    const before=await workspace();expect(before.invoiceTotals?.[0]).toMatchObject({amountCents:10000n,current:true,needsReview:false});
    expect(before.planningCells?.[0]).toMatchObject({key:"agua",month,amountCents:3000n,state:"synced"});
    await save(source.id,snapshot([purchase()],[statement({totalCents:12000n,reportedTotal:"120.00"})]));
    const stale=await workspace();expect(stale.invoiceTotals?.[0]).toMatchObject({current:false,needsReview:true});
    expect(stale.fingerprints!.cartao).not.toBe(before.fingerprints!.cartao);
    await cards.synchronizeObserved(owner,[source.id]);
    const updated=await workspace();expect(updated.invoiceTotals?.[0]).toMatchObject({amountCents:12000n,current:true,needsReview:false});
    expect(updated.fingerprints!.cartao).not.toBe(stale.fingerprints!.cartao);
  });
  it("fence expirado e erro SQL revertem lote inteiro sem atualizar sucesso",async()=>{
    const {source}=await integrated();const fence=await bank.acquire(owner,source.id);
    await pool.query("ALTER TABLE bank_purchase_observations ADD CONSTRAINT fixture_reject_description CHECK(description <> 'falha-ficticia')");
    try{
      await expect(bank.complete(owner,fence,snapshot([purchase({description:"falha-ficticia"})],[statement({totalCents:20000n,reportedTotal:"200.00"})]))).rejects.toThrow();
      expect((await bank.getSource(owner,source.id))?.lastCompletedVersion).toBe(1);
      expect((await pool.query("SELECT total_cents::text AS amount FROM bank_statement_observations")).rows).toEqual([{amount:"10000"}]);
    }finally{await pool.query("ALTER TABLE bank_purchase_observations DROP CONSTRAINT fixture_reject_description");}
    await pool.query("UPDATE bank_sources SET lease_until=clock_timestamp()-interval '1 second'");
    await expect(bank.complete(owner,fence,snapshot([purchase({amount:"200.00"})]))).rejects.toMatchObject({code:"bank_fence_expired"});
    expect((await pool.query("SELECT amount_cents::text AS amount FROM bank_purchase_observations")).rows).toEqual([{amount:"10000"}]);
  });
  it("identidade composta suporta UUID igual em fontes diferentes sem misturar ajustes",async()=>{
    const first=await integrated();
    const second=await bank.ensureSource(owner,{institution:"mercado-pago",itemId:randomUUID()});
    repo=new PgPurchasesRepository(database,[first.source.id,second.id],clock);cards=new PgCardsRepository(database,[first.source.id,second.id],clock);
    await save(second.id,snapshot([purchase({amount:"20.00"})],[statement({totalCents:2000n,reportedTotal:"20.00"})]));await cards.synchronizeObserved(owner,[first.source.id,second.id]);
    await repo.setAdjustment(owner,{...first.id,amountCents:0n,categoryId:"lazer",revision:0,active:true});
    const rows=(await workspace()).purchases;expect(rows).toHaveLength(2);
    expect(rows.find(row=>row.sourceId===second.id)).toMatchObject({amountCents:2000n,revision:0});
    expect(rows.find(row=>row.sourceId===first.source.id)).toMatchObject({amountCents:0n,revision:1});
  });
});
