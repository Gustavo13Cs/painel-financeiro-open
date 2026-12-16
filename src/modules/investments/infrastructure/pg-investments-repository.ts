import "server-only";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { cardUuid } from "@/modules/cards/domain/card-invoice";
import type { InvestmentsRepository } from "../application/investments-repository";
import { investmentError, validatePosition, validateMovement, validateWatch, type PositionInput, type Position,
  type MovementInput, type Movement, type WatchInput, type WatchItem } from "../domain/portfolio";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Pick<Database,"execute">;
const query=async<T>(reader:Reader,statement:SQL)=>(await reader.execute(statement)).rows as T[];
const encode=(value:object)=>Object.fromEntries(Object.entries(value).map(([key,item])=>[key,typeof item==="bigint"?item.toString():item]));
function same(first:Record<string,unknown>,second:Record<string,unknown>){return Object.keys(first).length===Object.keys(second).length&&Object.keys(first).every(key=>first[key]===second[key]);}
function identity(value:{kind:string;name:string;symbol:string|null},institution=""){return createHash("sha256").update(JSON.stringify([value.kind,(value.symbol??value.name).normalize("NFC").toLocaleLowerCase("pt-BR"),institution.toLocaleLowerCase("pt-BR")])).digest("hex");}
function revision(value:number){if(!Number.isSafeInteger(value)||value<1||value>=2_147_483_647)investmentError();return value;}
function duplicate(error:unknown):never{const candidate=error as {code?:string;cause?:{code?:string}};if(candidate?.code==="23505"||candidate?.cause?.code==="23505")investmentError("investment_duplicate");throw error;}
type StoredPosition=Omit<Position,"quantityAtoms"|"costCents"|"marketValueCents">&{quantityAtoms:string|null;costCents:string;marketValueCents:string|null};
type StoredWatch=Omit<WatchItem,"targetCents"|"quoteCents">&{targetCents:string|null;quoteCents:string|null};
const positionSelect=sql`select id,name,symbol,kind,institution,quantity_atoms::text as "quantityAtoms",cost_cents::text as "costCents",market_value_cents::text as "marketValueCents",as_of::text as "asOf",revision from investment_positions`;
const watchSelect=sql`select id,name,symbol,kind,target_cents::text as "targetCents",quote_cents::text as "quoteCents",quoted_on::text as "quotedOn",quote_source as "quoteSource",revision from market_watchlist`;

export class PgInvestmentsRepository implements InvestmentsRepository {
  constructor(private readonly db:Database,private readonly now=()=>new Date()){}
  private async lock(tx:Tx,owner:OwnerContext){await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'investments:'+owner.ownerId},0))`);}
  private async receipt(tx:Tx,owner:OwnerContext,table:"investment_positions"|"investment_movements"|"market_watchlist",key:string,payload:Record<string,unknown>){
    const [existing]=await query<{id:string;creation_payload:Record<string,unknown>}>(tx,sql`select ${table==="investment_movements"?sql`operation_key`:sql`id`} as id,creation_payload from ${sql.identifier(table)} where owner_id=${owner.ownerId} and operation_key=${key}`);
    if(existing&&!same(existing.creation_payload,payload))investmentError("investment_operation_conflict");return existing;
  }
  async createPosition(owner:OwnerContext,input:PositionInput&{operationKey:string}){
    const value=validatePosition(input,todayInSaoPaulo(this.now())),operation=cardUuid(input.operationKey),payload=encode(value);
    try{return await this.db.transaction(async tx=>{
      await this.lock(tx,owner);const previous=await this.receipt(tx,owner,"investment_positions",operation,payload);if(previous)return {id:previous.id};
      const [count]=await query<{count:string}>(tx,sql`select count(*)::text as count from investment_positions where owner_id=${owner.ownerId}`);if(BigInt(count?.count??"0")>=1000n)investmentError();
      const [created]=await query<{id:string}>(tx,sql`insert into investment_positions(owner_id,operation_key,creation_payload,identity_key,name,symbol,kind,institution,quantity_atoms,cost_cents,market_value_cents,as_of)
        values(${owner.ownerId},${operation},${JSON.stringify(payload)}::jsonb,${identity(value,value.institution)},${value.name},${value.symbol},${value.kind},${value.institution},${value.quantityAtoms},${value.costCents},${value.marketValueCents},${value.asOf}) returning id`);
      if(!created)investmentError();return created;
    });}catch(error){return duplicate(error);}
  }
  async updatePosition(owner:OwnerContext,input:PositionInput&{id:string;revision:number}){
    const value=validatePosition(input,todayInSaoPaulo(this.now())),id=cardUuid(input.id),expected=revision(input.revision);
    try{await this.db.transaction(async tx=>{await this.lock(tx,owner);
      const [existing]=await query<{revision:number}>(tx,sql`select revision from investment_positions where owner_id=${owner.ownerId} and id=${id} for update`);
      if(!existing)investmentError("investment_not_found");if(existing.revision!==expected)investmentError("investment_stale_revision");
      await tx.execute(sql`update investment_positions set identity_key=${identity(value,value.institution)},name=${value.name},symbol=${value.symbol},kind=${value.kind},institution=${value.institution},quantity_atoms=${value.quantityAtoms},cost_cents=${value.costCents},market_value_cents=${value.marketValueCents},as_of=${value.asOf},revision=revision+1 where owner_id=${owner.ownerId} and id=${id}`);
    });}catch(error){duplicate(error);}
  }
  async recordMovement(owner:OwnerContext,input:MovementInput&{operationKey:string}){
    const value=validateMovement(input,todayInSaoPaulo(this.now())),positionId=cardUuid(value.positionId),operation=cardUuid(input.operationKey),payload=encode({...value,positionId});
    await this.db.transaction(async tx=>{await this.lock(tx,owner);
      if(await this.receipt(tx,owner,"investment_movements",operation,payload))return;
      const [position]=await query(tx,sql`select id from investment_positions where owner_id=${owner.ownerId} and id=${positionId} for share`);if(!position)investmentError("investment_not_found");
      const [count]=await query<{count:string}>(tx,sql`select count(*)::text as count from investment_movements where owner_id=${owner.ownerId}`);if(BigInt(count?.count??"0")>=100000n)investmentError();
      await tx.execute(sql`insert into investment_movements(owner_id,operation_key,position_id,creation_payload,kind,amount_cents,occurred_on,note) values(${owner.ownerId},${operation},${positionId},${JSON.stringify(payload)}::jsonb,${value.kind},${value.amountCents},${value.occurredOn},${value.note})`);
    });
  }
  async cancelMovement(owner:OwnerContext,input:{operationKey:string;revision:number;confirmed:true}){
    const operation=cardUuid(input.operationKey),expected=revision(input.revision);if(input.confirmed!==true)investmentError();
    await this.db.transaction(async tx=>{await this.lock(tx,owner);
      const [row]=await query<{revision:number;cancelled:boolean}>(tx,sql`select revision,cancelled from investment_movements where owner_id=${owner.ownerId} and operation_key=${operation} for update`);
      if(!row)investmentError("investment_not_found");if(row.cancelled)return;
      if(row.revision!==expected)investmentError("investment_stale_revision");
      await tx.execute(sql`update investment_movements set cancelled=true,revision=revision+1 where owner_id=${owner.ownerId} and operation_key=${operation}`);
    });
  }
  async createWatch(owner:OwnerContext,input:WatchInput&{operationKey:string}){
    const value=validateWatch(input,todayInSaoPaulo(this.now())),operation=cardUuid(input.operationKey),payload=encode(value);
    try{return await this.db.transaction(async tx=>{await this.lock(tx,owner);
      const previous=await this.receipt(tx,owner,"market_watchlist",operation,payload);if(previous)return {id:previous.id};
      const [count]=await query<{count:string}>(tx,sql`select count(*)::text as count from market_watchlist where owner_id=${owner.ownerId}`);if(BigInt(count?.count??"0")>=1000n)investmentError();
      const [created]=await query<{id:string}>(tx,sql`insert into market_watchlist(owner_id,operation_key,creation_payload,identity_key,name,symbol,kind,target_cents,quote_cents,quoted_on,quote_source) values(${owner.ownerId},${operation},${JSON.stringify(payload)}::jsonb,${identity(value)},${value.name},${value.symbol},${value.kind},${value.targetCents},${value.quoteCents},${value.quotedOn},${value.quoteSource}) returning id`);
      if(!created)investmentError();return created;
    });}catch(error){return duplicate(error);}
  }
  async updateWatch(owner:OwnerContext,input:WatchInput&{id:string;revision:number}){
    const value=validateWatch(input,todayInSaoPaulo(this.now())),id=cardUuid(input.id),expected=revision(input.revision);
    try{await this.db.transaction(async tx=>{await this.lock(tx,owner);
      const [row]=await query<{revision:number}>(tx,sql`select revision from market_watchlist where owner_id=${owner.ownerId} and id=${id} for update`);
      if(!row)investmentError("investment_not_found");if(row.revision!==expected)investmentError("investment_stale_revision");
      await tx.execute(sql`update market_watchlist set identity_key=${identity(value)},name=${value.name},symbol=${value.symbol},kind=${value.kind},target_cents=${value.targetCents},quote_cents=${value.quoteCents},quoted_on=${value.quotedOn},quote_source=${value.quoteSource},revision=revision+1 where owner_id=${owner.ownerId} and id=${id}`);
    });}catch(error){duplicate(error);}
  }
  async workspace(owner:OwnerContext,selected:string){
    const month=parseYearMonth(selected);
    return this.db.transaction(async tx=>{
      const positions=await query<StoredPosition>(tx,sql`${positionSelect} where owner_id=${owner.ownerId} order by kind,name,id limit 1001`);
      const movements=await query<Omit<Movement,"amountCents">&{amountCents:string}>(tx,sql`select m.operation_key as "operationKey",m.position_id as "positionId",p.name as "positionName",m.kind,m.amount_cents::text as "amountCents",m.occurred_on::text as "occurredOn",m.note,m.cancelled,m.revision from investment_movements m join investment_positions p on p.owner_id=m.owner_id and p.id=m.position_id where m.owner_id=${owner.ownerId} and m.occurred_on>=${month+"-01"} and m.occurred_on<${month+"-01"}::date+interval '1 month' order by m.occurred_on desc,m.operation_key limit 10001`);
      const watches=await query<StoredWatch>(tx,sql`${watchSelect} where owner_id=${owner.ownerId} order by kind,name,id limit 1001`);
      if(positions.length>1000||movements.length>10000||watches.length>1000)investmentError();
      return {month,positions:positions.map(p=>({...p,quantityAtoms:p.quantityAtoms===null?null:BigInt(p.quantityAtoms),costCents:BigInt(p.costCents),marketValueCents:p.marketValueCents===null?null:BigInt(p.marketValueCents)})),
        movements:movements.map(m=>({...m,amountCents:BigInt(m.amountCents)})),watchlist:watches.map(w=>({...w,targetCents:w.targetCents===null?null:BigInt(w.targetCents),quoteCents:w.quoteCents===null?null:BigInt(w.quoteCents)}))};
    },{isolationLevel:"repeatable read"});
  }
}
