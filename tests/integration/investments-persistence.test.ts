import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgInvestmentsRepository } from "@/modules/investments/infrastructure/pg-investments-repository";
import { MAX_CENTS } from "@/shared/money/money";
import type { PositionInput, WatchInput } from "@/modules/investments/domain/portfolio";
const owner={ownerId:"investments-owner-fixture"},other={ownerId:"investments-other-fixture"},month="2026-12";
const schema="investments_"+randomUUID().replaceAll("-","");
let pool:Pool,control:Pool,repo:PgInvestmentsRepository;
const input=():PositionInput=>({name:"Ativo fictício",symbol:"TEST4",kind:"stock",institution:"Corretora fictícia",quantityAtoms:123456789n,costCents:10000n,marketValueCents:12000n,asOf:"2026-12-04"});
const watch=():WatchInput=>({name:"ETF fictício",symbol:"TEST11",kind:"etf",targetCents:1000n,quoteCents:null,quotedOn:null,quoteSource:null});
beforeAll(async()=>{const connectionString=process.env.TEST_DATABASE_URL;if(!connectionString||new URL(connectionString).pathname!=="/painel_test")throw new Error("Dedicated painel_test required");control=new Pool({connectionString,max:1});await control.query(`CREATE SCHEMA "${schema}"`);pool=new Pool({connectionString,max:4,options:`-c search_path=${schema}`});const db=createDatabase(pool);await migrate(db,{migrationsFolder:"drizzle",migrationsSchema:schema});repo=new PgInvestmentsRepository(db,()=>new Date("2026-12-04T15:00:00Z"));});
beforeEach(async()=>{await pool.query("TRUNCATE investment_movements,investment_positions,market_watchlist");});
afterAll(async()=>{await pool?.end();if(control){try{await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);}finally{await control.end();}}});
const workspace=()=>repo.workspace(owner,month);
describe("carteira, movimentações e mercado privados",()=>{
 it("persiste quantidade fracionária e dinheiro acima de 2^53 sem perdas",async()=>{
  const created=await repo.createPosition(owner,{...input(),costCents:MAX_CENTS,marketValueCents:MAX_CENTS,operationKey:randomUUID()});
  expect((await workspace()).positions[0]).toMatchObject({id:created.id,quantityAtoms:123456789n,costCents:MAX_CENTS,marketValueCents:MAX_CENTS,revision:1});
 });
 it("renda fixa admite quantidade e saldo desconhecidos sem substituí-los por zero",async()=>{
  await repo.createPosition(owner,{...input(),kind:"fixed-income",symbol:null,quantityAtoms:null,marketValueCents:null,operationKey:randomUUID()});
  expect((await workspace()).positions[0]).toMatchObject({kind:"fixed-income",symbol:null,quantityAtoms:null,marketValueCents:null});
 });
 it("criação concorrente usa recibo idempotente e rejeita reaproveitamento divergente",async()=>{
  const data={...input(),operationKey:randomUUID()};const [a,b]=await Promise.all([repo.createPosition(owner,data),repo.createPosition(owner,data)]);
  expect(a).toEqual(b);expect((await workspace()).positions).toHaveLength(1);
  await expect(repo.createPosition(owner,{...data,costCents:1n})).rejects.toMatchObject({code:"investment_operation_conflict"});
 });
 it("identidade evita duplicata na mesma instituição e permite outra instituição",async()=>{
  await repo.createPosition(owner,{...input(),operationKey:randomUUID()});
  await expect(repo.createPosition(owner,{...input(),institution:"CORRETORA FICTÍCIA",operationKey:randomUUID()})).rejects.toMatchObject({code:"investment_duplicate"});
  await repo.createPosition(owner,{...input(),institution:"Outra instituição fictícia",operationKey:randomUUID()});expect((await workspace()).positions).toHaveLength(2);
 });
 it("atualização tem CAS e repetir criação antiga não reverte posição conferida",async()=>{
  const data={...input(),operationKey:randomUUID()},created=await repo.createPosition(owner,data);
  const results=await Promise.allSettled([20000n,30000n].map(costCents=>repo.updatePosition(owner,{...input(),id:created.id,revision:1,costCents})));
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);expect((await workspace()).positions[0]?.revision).toBe(2);
  await repo.createPosition(owner,data);expect((await workspace()).positions[0]?.costCents).not.toBe(10000n);
 });
 it("não expõe ou altera registros de outro proprietário",async()=>{
  const created=await repo.createPosition(owner,{...input(),operationKey:randomUUID()});expect((await repo.workspace(other,month)).positions).toEqual([]);
  await expect(repo.updatePosition(other,{...input(),id:created.id,revision:1})).rejects.toMatchObject({code:"investment_not_found"});
  await expect(repo.recordMovement(other,{positionId:created.id,operationKey:randomUUID(),kind:"contribution",amountCents:1n,occurredOn:"2026-12-04",note:""})).rejects.toMatchObject({code:"investment_not_found"});
 });
 it("aporte é histórico separado e não altera posição, orçamento ou contas",async()=>{
  const created=await repo.createPosition(owner,{...input(),operationKey:randomUUID()});const movement={positionId:created.id,operationKey:randomUUID(),kind:"contribution" as const,amountCents:5000n,occurredOn:"2026-12-04",note:"Movimento fictício"};
  await Promise.all([repo.recordMovement(owner,movement),repo.recordMovement(owner,movement)]);
  const state=await workspace();expect(state.movements).toHaveLength(1);expect(state.positions[0]?.costCents).toBe(10000n);
  for(const table of ["bills","bill_payments","budget_incomes","finance_sheet_extras"])expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(0);
 });
 it("cancelar preserva o recibo e não ressuscita uma operação repetida",async()=>{
  const created=await repo.createPosition(owner,{...input(),operationKey:randomUUID()});const movement={positionId:created.id,operationKey:randomUUID(),kind:"withdrawal" as const,amountCents:100n,occurredOn:"2026-12-04",note:""};await repo.recordMovement(owner,movement);
  await expect(repo.cancelMovement(other,{operationKey:movement.operationKey,revision:1,confirmed:true})).rejects.toThrow();
  await repo.cancelMovement(owner,{operationKey:movement.operationKey,revision:1,confirmed:true});await repo.recordMovement(owner,movement);
  expect((await workspace()).movements[0]).toMatchObject({cancelled:true,revision:2});
 });
 it("mercado preserva referência desconhecida, data/fonte manuais e CAS",async()=>{
  const data={...watch(),operationKey:randomUUID()},created=await repo.createWatch(owner,data);expect((await workspace()).watchlist[0]?.quoteCents).toBeNull();
  await repo.updateWatch(owner,{...watch(),id:created.id,revision:1,quoteCents:1234n,quotedOn:"2026-12-04",quoteSource:"Fonte fictícia"});
  expect((await workspace()).watchlist[0]).toMatchObject({quoteCents:1234n,quotedOn:"2026-12-04",quoteSource:"Fonte fictícia",revision:2});
  await expect(repo.updateWatch(owner,{...watch(),id:created.id,revision:1})).rejects.toMatchObject({code:"investment_stale_revision"});
  await repo.createWatch(owner,data);expect((await workspace()).watchlist).toHaveLength(1);
 });
 it("mercado nega outro proprietário e duplicação por código",async()=>{
  const created=await repo.createWatch(owner,{...watch(),operationKey:randomUUID()});
  await expect(repo.updateWatch(other,{...watch(),id:created.id,revision:1})).rejects.toMatchObject({code:"investment_not_found"});
  await expect(repo.createWatch(owner,{...watch(),operationKey:randomUUID()})).rejects.toMatchObject({code:"investment_duplicate"});
 });
 it("rejeita datas futuras e metadados incompletos antes da escrita",async()=>{
  await expect(repo.createPosition(owner,{...input(),asOf:"2026-12-05",operationKey:randomUUID()})).rejects.toThrow();
  await expect(repo.createWatch(owner,{...watch(),quoteCents:1n,operationKey:randomUUID()})).rejects.toThrow();expect((await workspace()).positions).toEqual([]);expect((await workspace()).watchlist).toEqual([]);
 });
});
