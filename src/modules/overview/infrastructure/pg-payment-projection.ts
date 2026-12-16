import "server-only";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { BillPurchase } from "@/modules/bills/domain/bill";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

type Reader = Pick<Database, "execute">;
type RawBill = { id: string; description: string; categoryId: string; dueDate: string; amountCents: string;
  purchaseDate: string | null; payee: string | null;
  payments: { amountCents: string; paidOn: string; key: string }[] };
export type ProjectionBill = Omit<RawBill, "amountCents" | "payments" | "purchaseDate" | "payee"> & {
  purchase?: BillPurchase;
  amountCents: bigint; payments: { amountCents: bigint; paidOn: string }[]; basis: string;
};
export type ProjectionSettlement = { key: string; kind: "bill" | "cards"; billId: string | null;
  originMonth: string; scheduledMonth: string; revision: number };
async function query<T>(reader: Reader, statement: SQL): Promise<T[]> {
  return (await reader.execute(statement)).rows as T[];
}
function mapBill(row: RawBill): ProjectionBill {
  const { purchaseDate, payee, ...bill } = row;
  return { ...bill, amountCents: BigInt(row.amountCents),
    ...(purchaseDate === null ? {} : { purchase: { purchaseDate, payee } }),
    payments: row.payments.map(payment => ({ amountCents: BigInt(payment.amountCents), paidOn: payment.paidOn })),
    basis: createHash("sha256").update(JSON.stringify(row)).digest("hex") };
}
const billSelect = sql`select b.id,b.description,b.category_id as "categoryId",b.due_date::text as "dueDate",b.amount_cents::text as "amountCents",
  b.purchase_date::text as "purchaseDate",b.payee,
  coalesce((select jsonb_agg(jsonb_build_object('amountCents',p.amount_cents::text,'paidOn',p.paid_on::text,'key',p.idempotency_key) order by p.paid_on,p.idempotency_key)
    from bill_payments p where p.owner_id=b.owner_id and p.bill_id=b.id),'[]'::jsonb) as payments from bills b`;

/** Only records explicit exceptions to the default on-time projection. */
export class PgPaymentProjection {
  constructor(private readonly database: Database) {}

  async read(context: OwnerContext, selected: string) {
    const month = parseYearMonth(selected);
    return this.database.transaction(async transaction => {
      const settlements = await query<ProjectionSettlement>(transaction, sql`select key,kind,bill_id as "billId",
        left(origin_month::text,7) as "originMonth",left(scheduled_month::text,7) as "scheduledMonth",revision
        from payment_projection_settlements where owner_id=${context.ownerId} and origin_month<=${month + "-01"}::date order by key limit 2001`);
      if (settlements.length > 2000) throw new DomainError("projection_limit", "Há muitas escolhas de projeção para conferir. Revise os meses anteriores.");
      const rows = await query<RawBill>(transaction, sql`${billSelect} where b.owner_id=${context.ownerId}
        and (left(b.due_date::text,7)=${month} or exists(select 1 from payment_projection_settlements s
          where s.owner_id=b.owner_id and s.bill_id=b.id and s.origin_month<=${month + "-01"}::date))
        and not exists(select 1 from card_invoice_bill_links l where l.owner_id=b.owner_id and l.bill_id=b.id)
        order by b.due_date,b.id limit 10001`);
      if (rows.length > 10000) throw new DomainError("projection_limit", "Há muitas contas para conferir neste mês.");
      return { settlements, bills: rows.map(mapBill) };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async save(context: OwnerContext, input: ProjectionSettlement & { expectedBillBasis?: string }) {
    const origin = parseYearMonth(input.originMonth), scheduled = parseYearMonth(input.scheduledMonth);
    const expectedKey = input.kind === "bill" ? `bill:${input.billId}` : `cards:${origin}`;
    if (input.key !== expectedKey || (input.kind === "cards" && input.billId !== null)
      || origin < "2027-01" || scheduled < origin || scheduled > "2099-12"
      || !Number.isSafeInteger(input.revision) || input.revision < 0) {
      throw new DomainError("invalid_payment_projection", "Confira a conta e o mês da projeção.");
    }
    return this.database.transaction(async transaction => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'payment-projection:' + context.ownerId},0))`);
      if (input.kind === "bill") {
        if (!input.billId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.billId)) stale();
        // Bill payments take this same row lock. A payment committed since the
        // rendered form invalidates the command, rather than carrying an old balance.
        await transaction.execute(sql`select id from bills where owner_id=${context.ownerId} and id=${input.billId}::uuid for update`);
        const [row] = await query<RawBill>(transaction, sql`${billSelect} where b.owner_id=${context.ownerId} and b.id=${input.billId}::uuid
          and not exists(select 1 from card_invoice_bill_links l where l.owner_id=b.owner_id and l.bill_id=b.id)`);
        if (!row || row.dueDate.slice(0, 7) !== origin || mapBill(row).basis !== input.expectedBillBasis) stale();
      }
      const [current] = await query<ProjectionSettlement>(transaction, sql`select key,kind,bill_id as "billId",left(origin_month::text,7) as "originMonth",
        left(scheduled_month::text,7) as "scheduledMonth",revision from payment_projection_settlements where owner_id=${context.ownerId} and key=${input.key} for update`);
      if (current && (current.kind !== input.kind || current.billId !== input.billId || current.originMonth !== origin)) stale();
      if (current?.revision === input.revision + 1 && current.scheduledMonth === scheduled) return;
      if ((current?.revision ?? 0) !== input.revision) stale();
      if (current) await transaction.execute(sql`update payment_projection_settlements set scheduled_month=${scheduled + "-01"}::date,
        revision=revision+1,updated_at=clock_timestamp() where owner_id=${context.ownerId} and key=${input.key}`);
      else await transaction.execute(sql`insert into payment_projection_settlements(owner_id,key,kind,bill_id,origin_month,scheduled_month)
        values(${context.ownerId},${input.key},${input.kind},${input.billId}::uuid,${origin + "-01"}::date,${scheduled + "-01"}::date)`);
    });
  }
}
function stale(): never {
  throw new DomainError("stale_payment_projection", "Esta conta ou projeção mudou. Atualize a página antes de salvar.");
}
