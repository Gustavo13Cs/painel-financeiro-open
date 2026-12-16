import "server-only";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { cardUuid } from "@/modules/cards/domain/card-invoice";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
const rules = { agua: { label: "Água", category: "moradia" }, luz: { label: "Luz", category: "moradia" },
  internet: { label: "Internet", category: "moradia" }, tv: { label: "TV", category: "lazer" },
  "parcela-veiculo": { label: "Parcela do veículo", category: "transporte" } } as const;
async function rows<T>(tx: Pick<Database,"execute">, query: SQL) { return (await tx.execute(query)).rows as T[]; }
function fail(): never { throw new DomainError("planning_bill_invalid", "Confira a origem e o prazo das contas do planejamento."); }

export class PgPlanningBills {
  private readonly allowed: Set<string>;
  constructor(private readonly db: Database, allowedSourceIds: readonly string[]) { this.allowed = new Set(allowedSourceIds.map(cardUuid)); }
  private async lock(tx: Transaction, owner: OwnerContext, sourceId: string) {
    if (!this.allowed.has(sourceId)) fail();
    const [source] = await rows<{year:number;busy:boolean|null}>(tx,sql`select year,lease_until>clock_timestamp() as busy from sheet_sources where owner_id=${owner.ownerId} and id=${sourceId} for update`);
    if (!source || source.year < 2027) fail();
    if (source.busy) throw new DomainError("sheet_sync_busy", "Aguarde a sincronização da planilha antes de atualizar as contas.");
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'purchases:' + owner.ownerId},0))`);
    return source;
  }
  /** Called only after the owner has specified which columns are bills and their due day. */
  async register(owner: OwnerContext, input: { sourceId: string; months: readonly string[]; dueDay: number }) {
    const id=cardUuid(input.sourceId);
    if(!Number.isInteger(input.dueDay)||input.dueDay<1||input.dueDay>28||input.months.length<1||input.months.length>12)fail();
    const months=[...new Set(input.months.map(parseYearMonth))];
    await this.db.transaction(async tx=>{
      const source=await this.lock(tx,owner,id);
      if(months.some(month=>month<"2027-01"||month.slice(0,4)!==String(source.year)))fail();
      for(const month of months){
        const cells=await rows<{key:string;amount:string;state:string}>(tx,sql`select key,amount_cents::text as amount,state from sheet_plan_cells where owner_id=${owner.ownerId} and source_id=${id} and month_start=${month+"-01"} and kind='expense' order by key`);
        for(const cell of cells){
          if(!Object.hasOwn(rules,cell.key)||cell.state!=="synced"||BigInt(cell.amount)<=0n)continue;
          const [existing]=await rows(tx,sql`select bill_id from planning_bill_origins where owner_id=${owner.ownerId} and source_id=${id} and month_start=${month+"-01"} and key=${cell.key}`);
          if(existing)continue;
          const rule=rules[cell.key as keyof typeof rules], billId=randomUUID();
          await tx.execute(sql`insert into bill_categories(owner_id,code) values(${owner.ownerId},${rule.category}) on conflict do nothing`);
          await tx.execute(sql`insert into bills(owner_id,id,idempotency_key,description,category_id,amount_cents,due_date) values(${owner.ownerId},${billId},${randomUUID()},${rule.label},${rule.category},${cell.amount}::bigint,${month+"-"+String(input.dueDay).padStart(2,"0")})`);
          await tx.execute(sql`insert into bill_expense_details(owner_id,bill_id,plan_key,category_id,confirmed) values(${owner.ownerId},${billId},${cell.key},${rule.category},false)`);
          await tx.execute(sql`insert into planning_bill_origins(owner_id,bill_id,source_id,month_start,key,source_amount_cents) values(${owner.ownerId},${billId},${id},${month+"-01"},${cell.key},${cell.amount}::bigint)`);
        }
      }
      await this.refresh(tx,owner,id);
    });
  }
  private async materializeAuthorizedCells(tx: Transaction, owner: OwnerContext, sourceId: string) {
    const [authorized] = await rows<{ dueDay: number }>(tx, sql`
      select extract(day from b.due_date)::int as "dueDay"
      from planning_bill_origins o
      join bills b on b.owner_id = o.owner_id and b.id = o.bill_id
      where o.owner_id = ${owner.ownerId} and o.source_id = ${sourceId}
      order by o.month_start, o.bill_id limit 1`);
    if (!authorized || !Number.isInteger(authorized.dueDay) || authorized.dueDay < 1 || authorized.dueDay > 28) return;
    const missingCells = await rows<{ month: string; key: string; amount: string }>(tx, sql`
      select to_char(c.month_start, 'YYYY-MM') as month, c.key, c.amount_cents::text as amount
      from sheet_plan_cells c
      where c.owner_id = ${owner.ownerId} and c.source_id = ${sourceId}
        and c.kind = 'expense' and c.state = 'synced' and c.amount_cents > 0
        and c.month_start >= date '2027-01-01'
        and c.key in ('agua', 'luz', 'internet', 'tv', 'parcela-veiculo')
        and not exists (
          select 1 from planning_bill_origins o
          where o.owner_id = c.owner_id and o.source_id = c.source_id
            and o.month_start = c.month_start and o.key = c.key
        )
      order by c.month_start, c.key`);
    for (const cell of missingCells) {
      if (!Object.hasOwn(rules, cell.key)) continue;
      const rule = rules[cell.key as keyof typeof rules], billId = randomUUID();
      await tx.execute(sql`insert into bill_categories(owner_id,code) values(${owner.ownerId},${rule.category}) on conflict do nothing`);
      await tx.execute(sql`insert into bills(owner_id,id,idempotency_key,description,category_id,amount_cents,due_date) values(${owner.ownerId},${billId},${randomUUID()},${rule.label},${rule.category},${cell.amount}::bigint,${cell.month + "-" + String(authorized.dueDay).padStart(2, "0")})`);
      await tx.execute(sql`insert into bill_expense_details(owner_id,bill_id,plan_key,category_id,confirmed) values(${owner.ownerId},${billId},${cell.key},${rule.category},false)`);
      await tx.execute(sql`insert into planning_bill_origins(owner_id,bill_id,source_id,month_start,key,source_amount_cents) values(${owner.ownerId},${billId},${sourceId},${cell.month + "-01"},${cell.key},${cell.amount}::bigint)`);
    }
  }
  private async refresh(tx: Transaction, owner: OwnerContext, sourceId: string) {
    await this.materializeAuthorizedCells(tx, owner, sourceId);
    const records=await rows<{billId:string;amount:string;remote:string|null;state:string|null;confirmed:boolean;paid:string;sourceAmount:string;needsReview:boolean}>(tx,sql`
      select b.id as "billId",b.amount_cents::text as amount,c.amount_cents::text as remote,c.state,coalesce(d.confirmed,false) as confirmed,
      coalesce((select sum(p.amount_cents) from bill_payments p where p.owner_id=b.owner_id and p.bill_id=b.id),0)::text as paid,
      o.source_amount_cents::text as "sourceAmount",o.needs_review as "needsReview"
      from planning_bill_origins o join bills b on b.owner_id=o.owner_id and b.id=o.bill_id
      left join bill_expense_details d on d.owner_id=b.owner_id and d.bill_id=b.id
      left join sheet_plan_cells c on c.owner_id=o.owner_id and c.source_id=o.source_id and c.month_start=o.month_start and c.key=o.key
      where o.owner_id=${owner.ownerId} and o.source_id=${sourceId} order by b.id for update of b`);
    for(const record of records){
      const same=record.remote===record.amount&&record.state==="synced";
      // Follow the source only while the bill still has the last source amount.
      // An independently edited amount, or an explicit keep-bill choice, must
      // survive later refreshes without fabricating a consumption confirmation.
      const canUpdate=record.state==="synced"&&record.remote!==null&&BigInt(record.remote)>0n
        &&record.amount===record.sourceAmount&&!record.confirmed&&BigInt(record.paid)===0n;
      if(canUpdate&&!same){
        await tx.execute(sql`update bills set amount_cents=${record.remote}::bigint where owner_id=${owner.ownerId} and id=${record.billId}`);
        // A consumption confirmation must refer to the amount the owner saw.
        await tx.execute(sql`update bill_expense_details set revision=revision+1 where owner_id=${owner.ownerId} and bill_id=${record.billId}`);
      }
      const acknowledged=!record.needsReview&&record.state==="synced"&&record.remote!==null&&record.remote===record.sourceAmount;
      const needsReview=!same&&!canUpdate&&!acknowledged;
      // A coincidental match must not erase the evidence of a local edit.
      // Missing cells also preserve the last source value instead of adopting
      // the independently edited bill as if it had come from the source.
      const sourceAmount=record.remote===null||record.amount!==record.sourceAmount&&record.remote===record.amount
        ?record.sourceAmount:record.remote;
      await tx.execute(sql`update planning_bill_origins set source_amount_cents=${sourceAmount}::bigint,needs_review=${needsReview} where owner_id=${owner.ownerId} and bill_id=${record.billId}`);
    }
  }
  async resolveReview(owner: OwnerContext, input: { billId: string; choice: "keep-bill" | "use-sheet" }) {
    const billId = cardUuid(input.billId);
    if (!["keep-bill", "use-sheet"].includes(input.choice)) fail();
    await this.db.transaction(async tx => {
      const [origin] = await rows<{ sourceId: string; monthStart: string; key: string }>(tx, sql`
        select source_id as "sourceId", month_start::text as "monthStart", key
        from planning_bill_origins where owner_id = ${owner.ownerId} and bill_id = ${billId}`);
      if (!origin) throw new DomainError("planning_bill_not_found", "Esta conta não possui divergência de planilha para revisar.");
      await this.lock(tx, owner, origin.sourceId);
      const [record] = await rows<{ amount: string; remote: string | null; state: string | null; paid: string }>(tx, sql`
        select b.amount_cents::text as amount, c.amount_cents::text as remote, c.state,
          coalesce((select sum(p.amount_cents) from bill_payments p where p.owner_id = b.owner_id and p.bill_id = b.id), 0)::text as paid
        from planning_bill_origins o
        join bills b on b.owner_id = o.owner_id and b.id = o.bill_id
        left join sheet_plan_cells c on c.owner_id = o.owner_id and c.source_id = o.source_id and c.month_start = o.month_start and c.key = o.key
        where o.owner_id = ${owner.ownerId} and o.bill_id = ${billId} for update of b`);
      if (!record || record.state !== "synced" || record.remote === null) {
        throw new DomainError("sheet_adjustment_pending", "Sincronize e resolva pendências da planilha antes de concluir a revisão desta conta.");
      }
      if (input.choice === "use-sheet") {
        const remoteCents = BigInt(record.remote);
        if (remoteCents <= 0n) {
          throw new DomainError("planning_bill_zero_sheet", "O valor na planilha é zero. Exclua a conta se ela não for devida ou mantenha o valor local.");
        }
        if (remoteCents < BigInt(record.paid)) {
          throw new DomainError("bill_amount_below_paid", "O valor da planilha é menor que o total já pago nesta conta.");
        }
        await tx.execute(sql`update bills set amount_cents = ${remoteCents} where owner_id = ${owner.ownerId} and id = ${billId}`);
        await tx.execute(sql`update bill_expense_details set confirmed = false, revision = revision + 1 where owner_id = ${owner.ownerId} and bill_id = ${billId}`);
      }
      await tx.execute(sql`update planning_bill_origins set source_amount_cents = ${record.remote}::bigint, needs_review = false
        where owner_id = ${owner.ownerId} and bill_id = ${billId}`);
    });
  }
  async sync(owner: OwnerContext, sourceId: string) {
    const id=cardUuid(sourceId);await this.db.transaction(async tx=>{await this.lock(tx,owner,id);await this.refresh(tx,owner,id);});
  }
  async needsReview(owner: OwnerContext, month: string): Promise<boolean> {
    const selected=parseYearMonth(month);
    return (await rows(this.db,sql`select 1 from planning_bill_origins where owner_id=${owner.ownerId} and month_start=${selected+"-01"} and needs_review limit 1`)).length>0;
  }
  /** Explicit imported identities survive missing optional consumption detail. */
  async listOrigins(owner: OwnerContext, month: string): Promise<{ billId: string; planKey: string }[]> {
    const selected = parseYearMonth(month);
    if (this.allowed.size === 0) return [];
    const origins = await rows<{ billId: string; planKey: string; sourceId: string }>(this.db, sql`
      select o.bill_id as "billId",o.key as "planKey",o.source_id as "sourceId"
      from planning_bill_origins o join sheet_sources s on s.owner_id=o.owner_id and s.id=o.source_id
      join bills b on b.owner_id=o.owner_id and b.id=o.bill_id
      where o.owner_id=${owner.ownerId} and o.month_start=${selected + "-01"}
        and s.year=${Number(selected.slice(0,4))} and s.year>=2027
        and to_char(b.due_date,'YYYY-MM')=${selected} order by o.bill_id limit 1001`);
    if (origins.length > 1000) fail();
    return origins.filter(origin => this.allowed.has(origin.sourceId)).map(({ billId, planKey }) => ({ billId, planKey }));
  }
}
