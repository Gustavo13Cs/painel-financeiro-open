import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll,beforeAll,beforeEach,describe,expect,it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";
import { PgInstallmentsRepository } from "@/modules/installments/infrastructure/pg-installments-repository";
import type { SetPurchaseResponsibilityInput } from "@/modules/purchases/application/purchases-repository";

const owner={ownerId:"purchase-responsibility-owner"},other={ownerId:"purchase-responsibility-other"};
const sourceId="10000000-0000-4000-8000-000000000001",accountId="20000000-0000-4000-8000-000000000001",transactionId="30000000-0000-4000-8000-000000000001",cardId="40000000-0000-4000-8000-000000000001";
const month="2027-01",today="2026-12-07",schema=`purchase_responsibility_${randomUUID().replaceAll("-","")}`;
let pool:Pool,control:Pool,repo:PgPurchasesRepository,plans:PgInstallmentsRepository;
const identity={sourceId,accountId,transactionId};
const view=async()=>(await repo.workspace(owner,month)).purchases.find(row=>row.id===transactionId)!;
async function input(changes:Partial<SetPurchaseResponsibilityInput>={}):Promise<SetPurchaseResponsibilityInput>{const row=await view();return{...identity,decision:"third-party",label:"Pessoa fictícia",amountCents:35000n,revision:row.responsibility!.revision,fingerprint:row.responsibility!.fingerprint,...changes};}
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||new URL(url).pathname!=="/painel_test")throw new Error("Dedicated painel_test required");
  control=new Pool({connectionString:url,max:1});await control.query(`CREATE SCHEMA "${schema}"`);
  pool=new Pool({connectionString:url,max:4,options:`-c search_path=${schema}`});const db=createDatabase(pool);
  await migrate(db,{migrationsFolder:"drizzle",migrationsSchema:schema});
  repo=new PgPurchasesRepository(db,[sourceId],()=>new Date(`${today}T15:00:00Z`));
  plans=new PgInstallmentsRepository(db,[sourceId],()=>new Date(`${today}T15:00:00Z`));
});
beforeEach(async()=>{
  await pool.query("TRUNCATE payment_projection_settlements,purchase_responsibilities,bank_preview_checks,installment_observation_links,installment_plans,manual_purchases,purchase_adjustments,bank_purchase_observations,payment_cards,bank_open_previews,bank_statement_observations,bank_sources,sheet_sources CASCADE");
  await pool.query("insert into bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) values($1,$2,'nubank',$3,now(),1,1)",[owner.ownerId,sourceId,randomUUID()]);
  await pool.query("insert into payment_cards(owner_id,id,name,source_id,account_id) values($1,$2,'Cartão fictício',$3,$4)",[owner.ownerId,cardId,sourceId,accountId]);
  await pool.query("insert into bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) values($1,$2,$3,$4,'Compra fictícia',50000,'500','BRL','PENDING','purchase','2026-12-03','2027-01',6,12,now(),1)",[owner.ownerId,sourceId,accountId,transactionId]);
  await pool.query("insert into bank_open_previews(owner_id,source_id,account_id,account_label,period_key,total_cents,reported_total,rounded_to_cents,transaction_ids,excluded_payment_count,observed_at,observed_version) values($1,$2,$3,'Cartão fictício','2027-01',50000,'500',false,$4::jsonb,0,now(),1)",[owner.ownerId,sourceId,accountId,JSON.stringify([transactionId])]);
});
afterAll(async()=>{await pool?.end();if(control){try{await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);}finally{await control.end();}}});

describe("responsabilidade por compra, brutos e identidade exata",()=>{
  it("grava e repete sem mudar observação, parcial, fatura, receita ou pagamento",async()=>{
    const rawBefore=(await pool.query("select row_to_json(t)::text as data from bank_purchase_observations t")).rows;
    const previewBefore=(await pool.query("select row_to_json(t)::text as data from bank_open_previews t")).rows;
    const request=await input();await Promise.all([repo.setResponsibility(owner,request),repo.setResponsibility(owner,request)]);
    const state=await repo.workspace(owner,month);
    expect(state.purchases[0]).toMatchObject({amountCents:50000n,status:"PENDING",responsibility:{thirdPartyCents:35000n,personalCents:15000n,revision:1,basis:"purchase"}});
    expect(state.cardResponsibilities).toEqual([{cardId,month,grossCents:50000n,thirdPartyCents:35000n,personalCents:15000n,needsReview:false,transactionIds:[transactionId]}]);
    expect((await pool.query("select row_to_json(t)::text as data from bank_purchase_observations t")).rows).toEqual(rawBefore);
    expect((await pool.query("select row_to_json(t)::text as data from bank_open_previews t")).rows).toEqual(previewBefore);
    for(const table of["card_invoices","card_invoice_payments","bill_payments","budget_incomes","sheet_plan_cells"]){expect((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n).toBe(0);}
  });
  it("CAS permite uma decisão concorrente e isola outro proprietário",async()=>{
    const request=await input();const results=await Promise.allSettled([35000n,40000n].map(amountCents=>repo.setResponsibility(owner,{...request,amountCents})));
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect(results.find(row=>row.status==="rejected")).toMatchObject({reason:{code:"purchase_stale_revision"}});
    await expect(repo.setResponsibility(other,request)).rejects.toMatchObject({code:"purchase_not_found"});
    expect((await repo.workspace(other,month)).purchases).toEqual([]);
  });
  it("atualização da API mantém a classificação registrada e exige nova conferência material",async()=>{
    const old=await input();await repo.setResponsibility(owner,old);
    await pool.query("update bank_sources set last_completed_version=2,lease_version=2");
    await pool.query("update bank_purchase_observations set amount_cents=60000,reported_amount='600',observed_version=2");
    expect((await view()).responsibility).toMatchObject({thirdPartyCents:35000n,personalCents:null,needsReview:true,revision:1});
    expect((await repo.workspace(owner,month)).cardResponsibilities?.[0]).toMatchObject({grossCents:60000n,thirdPartyCents:0n,personalCents:null,needsReview:true});
    await expect(repo.setResponsibility(owner,old)).rejects.toMatchObject({code:"purchase_responsibility_changed"});
    await repo.setResponsibility(owner,await input());
    expect((await view()).responsibility).toMatchObject({personalCents:25000n,needsReview:false,revision:2});
    await pool.query("update bank_sources set last_completed_version=3,lease_version=3");
    expect((await view()).responsibility?.needsReview).toBe(true);
    expect((await repo.workspace(owner,month)).cardResponsibilities).toEqual([]);
  });
  it("vincula referência PENDING ao plano manual preservando recibo e sem somar duas atribuições",async()=>{
    const request={cardId,description:"Plano fictício",categoryId:"outros",anchorMonth:month,anchorNumber:6,totalInstallments:12,installmentCents:50000n,operationKey:randomUUID(),confirmed:true as const};
    const created=await plans.create(owner,request);
    await plans.setResponsibility(owner,{id:created.id,revision:1,responsibility:{label:"Pessoa do plano",amountCents:35000n}});
    const before=(await pool.query("select creation_payload,manual_override,installment_cents::text as gross from installment_plans where id=$1",[created.id])).rows[0];
    expect((await view()).responsibility?.thirdPartyCents).toBe(0n);
    await plans.linkReference(owner,{...identity,id:created.id,revision:2,confirmed:true});
    await plans.linkReference(owner,{...identity,id:created.id,revision:2,confirmed:true});
    expect((await view()).responsibility).toMatchObject({basis:"plan",thirdPartyCents:35000n,personalCents:15000n,planId:created.id});
    expect((await pool.query("select creation_payload,manual_override,installment_cents::text as gross from installment_plans where id=$1",[created.id])).rows[0]).toEqual(before);
    expect(await plans.create(owner,request)).toEqual(created);
    expect((await pool.query("select status from bank_purchase_observations")).rows[0].status).toBe("PENDING");
    await repo.setResponsibility(owner,await input({amountCents:20000n}));
    expect((await view()).responsibility).toMatchObject({basis:"purchase",thirdPartyCents:20000n,personalCents:30000n});
    expect((await repo.workspace(owner,month)).cardResponsibilities?.[0]?.thirdPartyCents).toBe(20000n);
    await repo.setResponsibility(owner,await input({decision:"own",label:null,amountCents:0n}));
    expect((await view()).responsibility).toMatchObject({thirdPartyCents:0n,personalCents:50000n});
    await repo.setResponsibility(owner,await input({decision:"inherit",label:null,amountCents:0n}));
    expect((await view()).responsibility).toMatchObject({basis:"plan",thirdPartyCents:35000n,personalCents:15000n});
  });
  it("não vincula referência de outro proprietário nem duas compras de nome e valor iguais",async()=>{
    const request={cardId,description:"Plano fictício",categoryId:"outros",anchorMonth:month,anchorNumber:6,totalInstallments:12,installmentCents:50000n,operationKey:randomUUID(),confirmed:true as const};
    const first=await plans.create(owner,request),second=await plans.create(owner,{...request,operationKey:randomUUID()});
    await expect(plans.linkReference(other,{...identity,id:first.id,revision:1,confirmed:true})).rejects.toMatchObject({code:"installment_not_found"});
    await plans.linkReference(owner,{...identity,id:first.id,revision:1,confirmed:true});
    await expect(plans.linkReference(owner,{...identity,id:second.id,revision:1,confirmed:true})).rejects.toMatchObject({code:"installment_observation_conflict"});
    expect((await plans.workspace(owner,month,today)).plans.find(row=>row.id===second.id)?.sourceId).toBeNull();
  });
  it("nega mudança durante lease da planilha e recusa parte acima do bruto",async()=>{
    await expect(repo.setResponsibility(owner,await input({amountCents:50001n}))).rejects.toMatchObject({code:"purchase_responsibility_invalid"});
    await pool.query("insert into sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_version,lease_until) values($1,'sheet-fictional',2027,0,'Plano','Plano fictício',1,now()+interval '1 minute')",[owner.ownerId]);
    await expect(repo.setResponsibility(owner,await input())).rejects.toMatchObject({code:"sheet_sync_busy"});
    expect((await pool.query("select count(*)::int as n from purchase_responsibilities")).rows[0].n).toBe(0);
  });
  it("todas as mutações de plano negam lease ativa dos anos afetados, sem bloquear ano alheio",async()=>{
    const request={cardId,description:"Plano fictício",categoryId:"outros",anchorMonth:month,anchorNumber:6,totalInstallments:12,installmentCents:50000n,operationKey:randomUUID(),confirmed:true as const};
    const created=await plans.create(owner,request);
    await plans.setResponsibility(owner,{id:created.id,revision:1,responsibility:{label:"Pessoa fictícia",amountCents:35000n}});
    const nextId=randomUUID();
    await pool.query("insert into bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,installment_number,total_installments,observed_at,observed_version) values($1,$2,$3,$4,'Outra parcela fictícia',50000,'500','BRL','PENDING','purchase','2026-12-03','2027-02',7,12,now(),1)",[owner.ownerId,sourceId,accountId,nextId]);
    await pool.query("insert into sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_version,lease_until) values($1,'sheet-guard-fictional',2027,0,'Plano','Plano fictício',1,now()+interval '1 minute')",[owner.ownerId]);
    const attempts=[
      ()=>plans.create(owner,{...request,operationKey:randomUUID()}),
      ()=>plans.update(owner,{...request,id:created.id,revision:2,installmentCents:60000n}),
      ()=>plans.setActive(owner,{id:created.id,revision:2,active:false}),
      ()=>plans.setResponsibility(owner,{id:created.id,revision:2,responsibility:null}),
      ()=>plans.linkReference(owner,{...identity,id:created.id,revision:2,confirmed:true}),
      ()=>plans.linkObservation(owner,{sourceId,accountId,transactionId:nextId,id:created.id,revision:2,installmentNumber:7,confirmed:true}),
    ];
    for(const attempt of attempts)await expect(attempt()).rejects.toMatchObject({code:"sheet_sync_busy"});
    expect((await plans.workspace(owner,month,today)).plans[0]).toMatchObject({revision:2,active:true,sourceId:null,responsibility:{amountCents:35000n}});
    await pool.query("update sheet_sources set lease_until=null where year=2027");
    await pool.query("insert into sheet_sources(owner_id,spreadsheet_id,year,sheet_id,tab_title,label,lease_version,lease_until) values($1,'sheet-unrelated-fictional',2028,0,'Plano','Plano fictício',1,now()+interval '1 minute')",[owner.ownerId]);
    await plans.setResponsibility(owner,{id:created.id,revision:2,responsibility:{label:"Outra pessoa fictícia",amountCents:10000n}});
    expect((await plans.workspace(owner,month,today)).plans[0]?.revision).toBe(3);
  });
});
