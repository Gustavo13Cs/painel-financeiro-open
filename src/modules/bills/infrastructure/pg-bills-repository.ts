import "server-only";

import { and, asc, eq, gte, inArray, lt, ne, or, sql } from "drizzle-orm";

import type { Database } from "@/server/db/client";
import { lockAndReplayQuickPayment, staleQuickPayment, undoQuickReceipt } from "@/server/db/quick-payments";
import {
  billCategories,
  billExpenseDetails,
  billPayments,
  bills,
  cardInvoiceBillLinks,
  cardInvoicePayments,
  financeMonthSettings,
  paymentProjectionSettlements,
  planningBillOrigins,
  quickPayments,
  sheetPlanCells,
} from "@/server/db/schema";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import {
  BILL_PLAN_KEYS,
  type BillPlanKey,
  type BillRecord,
  type BillsRepository,
  type CreateBillInput,
  type DeleteBillInput,
  type PayBillInput,
  type PayForecastInput,
  type UndoBillPaymentInput,
  type UpdateBillInput,
} from "../application/bills-repository";
import { assertPaymentAllowed, assertPurchaseDueDate } from "../domain/bill";
import { deriveBillSeriesKey, findFutureSeriesKeys, MAX_BILL_OCCURRENCES } from "../domain/bill-repetition";

const paidCents = sql<bigint>`coalesce(sum(${billPayments.amountCents}), 0)`.mapWith(BigInt);

const FORECAST_META: Record<BillPlanKey, { label: string; categoryId: string }> = {
  agua: { label: "Água", categoryId: "moradia" },
  luz: { label: "Luz", categoryId: "moradia" },
  internet: { label: "Internet", categoryId: "moradia" },
  doacoes: { label: "Doações", categoryId: "outros" },
  tv: { label: "TV", categoryId: "lazer" },
  outros: { label: "Outros", categoryId: "outros" },
  "parcela-veiculo": { label: "Parcela do veículo", categoryId: "transporte" },
};

export class PgBillsRepository implements BillsRepository {
  constructor(private readonly database: Database) {}

  async createBill(context: OwnerContext, bill: CreateBillInput): Promise<void> {
    return this.createBills(context, [bill]);
  }

  async createBills(context: OwnerContext, entries: readonly CreateBillInput[]): Promise<void> {
    if (entries.length < 1 || entries.length > 60) {
      throw new DomainError("invalid_bill_repetition", "Cadastre entre 1 e 60 contas mensais por vez.");
    }
    const { ownerId } = context;

    await this.database.transaction(async (transaction) => {
      const linkedEntries = entries.filter(entry => entry.planKey !== undefined);
      if (linkedEntries.length > 0) {
        if (linkedEntries.some(entry => !BILL_PLAN_KEYS.some(key => key === entry.planKey) || entry.dueDate < "2027-01-01")) {
          throw new DomainError("invalid_plan_key", "Selecione uma linha válida do planejamento a partir de 2027.");
        }
        const years = [...new Set(linkedEntries.map(entry => Number(entry.dueDate.slice(0, 4))))].sort();
        const busyRows = (await transaction.execute(sql`select lease_until > clock_timestamp() as busy from sheet_sources
          where owner_id = ${ownerId} and year in (${sql.join(years.map(year => sql`${year}`), sql`, `)}) order by year for update`)).rows as { busy: boolean | null }[];
        if (busyRows.some(row => row.busy)) {
          throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
        }
      }
      if (linkedEntries.length > 0 || entries.some(entry => entry.purchase)) {
        await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'purchases:' + ownerId}, 0))`);
      }
      for (const entry of linkedEntries) {
        const pending = (await transaction.execute(sql`select 1 from sheet_plan_cells where owner_id = ${ownerId}
          and month_start = ${entry.dueDate.slice(0, 7) + "-01"}::date and key = ${entry.planKey!} and state <> 'synced' limit 1`)).rows;
        if (pending.length > 0) {
          throw new DomainError("sheet_adjustment_pending", "Confira a linha pendente em Planejamento antes de vincular a conta.");
        }
      }

      for (const { description, categoryId, amountCents, dueDate, idempotencyKey, planKey, purchase } of entries) {
        await transaction.insert(billCategories)
          .values({ ownerId, code: categoryId })
          .onConflictDoNothing({ target: [billCategories.ownerId, billCategories.code] });

        const insert = transaction.insert(bills).values({
          ownerId, description, categoryId, amountCents, dueDate, idempotencyKey,
          purchaseDate: purchase?.purchaseDate, payee: purchase?.payee,
        });
        const [inserted] = await (idempotencyKey === undefined ? insert : insert
          .onConflictDoNothing({ target: [bills.ownerId, bills.idempotencyKey] })).returning({ id: bills.id });
        if (inserted) {
          if (planKey || purchase) {
            await transaction.insert(billExpenseDetails)
              .values({ ownerId, billId: inserted.id, planKey, categoryId, confirmed: purchase !== undefined });
          }
          continue;
        }
        if (idempotencyKey === undefined) throw new Error("A conta não foi cadastrada.");

        const [previous] = await transaction.select({
          id: bills.id,
          description: bills.description,
          categoryId: bills.categoryId,
          amountCents: bills.amountCents,
          dueDate: bills.dueDate,
          purchaseDate: bills.purchaseDate,
          payee: bills.payee,
        }).from(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.idempotencyKey, idempotencyKey)));

        if (!previous || previous.description !== description || previous.categoryId !== categoryId
          || previous.amountCents !== amountCents || previous.dueDate !== dueDate
          || previous.purchaseDate !== (purchase?.purchaseDate ?? null) || previous.payee !== (purchase?.payee ?? null)) {
          throw new DomainError("bill_idempotency_conflict", "Este identificador já foi usado no cadastro de outra conta.");
        }
        if (planKey !== undefined) {
          const [detail] = await transaction.select({ planKey: billExpenseDetails.planKey })
            .from(billExpenseDetails)
            .where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, previous.id)));
          if ((detail?.planKey ?? undefined) !== planKey) {
            throw new DomainError("bill_idempotency_conflict", "Este identificador já foi usado no cadastro de outra conta.");
          }
        }
      }
    }, { isolationLevel: "read committed" });
  }

  async listBills(context: OwnerContext, month: string, today: string): Promise<BillRecord[]> {
    const monthStart = `${month}-01`;
    const monthEnd = sql<string>`(${monthStart}::date + interval '1 month')::date`;
    const inMonth = and(gte(bills.dueDate, monthStart), lt(bills.dueDate, monthEnd));
    const overdueBeforeMonth = and(lt(bills.dueDate, monthStart), lt(bills.dueDate, today));

    const rows = await this.database.select({
      id: bills.id,
      description: bills.description,
      categoryId: bills.categoryId,
      amountCents: bills.amountCents,
      dueDate: bills.dueDate,
      purchaseDate: bills.purchaseDate,
      payee: bills.payee,
      paidCents,
    }).from(bills)
      .leftJoin(billPayments, and(eq(billPayments.ownerId, bills.ownerId), eq(billPayments.billId, bills.id)))
      .where(and(eq(bills.ownerId, context.ownerId), or(inMonth, overdueBeforeMonth)))
      .groupBy(bills.ownerId, bills.id)
      .having(or(inMonth, lt(paidCents, bills.amountCents)))
      .orderBy(asc(bills.dueDate), asc(bills.id));
    return rows.map(({ purchaseDate, payee, ...bill }) => purchaseDate === null
      ? bill
      : { ...bill, purchase: { purchaseDate, payee } });
  }

  async payBill(context: OwnerContext, payment: PayBillInput): Promise<void> {
    const { ownerId } = context;
    const { billId, amountCents, paidOn } = payment;
    const uuidKey = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(payment.idempotencyKey);
    const idempotencyKey = uuidKey ? payment.idempotencyKey.toLowerCase() : payment.idempotencyKey;
    if (payment.quick && !uuidKey) staleQuickPayment();

    await this.database.transaction(async (transaction) => {
      if (await lockAndReplayQuickPayment(transaction, ownerId, idempotencyKey, "bill", billId, payment)) return;
      const [receipt] = await transaction.select({ billId: billPayments.billId, amountCents: billPayments.amountCents, paidOn: billPayments.paidOn })
        .from(billPayments).where(and(eq(billPayments.ownerId, ownerId), uuidKey
          ? sql`lower(${billPayments.idempotencyKey}) = ${idempotencyKey}` : eq(billPayments.idempotencyKey, idempotencyKey)));
      if (receipt) {
        if (payment.quick || receipt.billId !== billId || receipt.amountCents !== amountCents || receipt.paidOn !== paidOn) {
          throw new DomainError("payment_idempotency_conflict", "Este identificador já foi usado em outro pagamento.");
        }
        return;
      }
      const [otherLedger] = await transaction.select({ invoiceId: cardInvoicePayments.invoiceId }).from(cardInvoicePayments)
        .where(and(eq(cardInvoicePayments.ownerId, ownerId), sql`${cardInvoicePayments.operationKey}::text = ${idempotencyKey}`));
      if (otherLedger) throw new DomainError("payment_idempotency_conflict", "Este identificador já pertence a um pagamento de fatura. Confira o registro em Cartões.");
      const [bill] = await transaction.select({ amountCents: bills.amountCents })
        .from(bills)
        .where(and(eq(bills.ownerId, ownerId), eq(bills.id, billId)))
        .for("update");

      if (bill) {
        // Reservar a chave antes de verificar o saldo distingue reenvios de novos pagamentos.
        // Um pagamento acima do saldo reverte a inserção junto com a transação.
        const [inserted] = await transaction.insert(billPayments)
          .values({ ownerId, billId, idempotencyKey, amountCents, paidOn })
          .onConflictDoNothing({ target: [billPayments.ownerId, billPayments.idempotencyKey] })
          .returning({ idempotencyKey: billPayments.idempotencyKey });

        if (inserted) {
          const [linked] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId }).from(cardInvoiceBillLinks)
            .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, billId)));
          if (linked) throw new DomainError("bill_linked_to_card", "Esta conta representa uma fatura. Registre o pagamento em Cartões para preservar o saldo correto.");
          const [balance] = await transaction.select({ paidCents }).from(billPayments)
            .where(and(
              eq(billPayments.ownerId, ownerId),
              eq(billPayments.billId, billId),
              ne(billPayments.idempotencyKey, idempotencyKey),
            ));
          assertPaymentAllowed(bill.amountCents, balance?.paidCents ?? 0n, amountCents);
          if (payment.quick) {
            if ((balance?.paidCents ?? 0n) + amountCents !== bill.amountCents) staleQuickPayment();
            await transaction.insert(quickPayments).values({
              ownerId, operationKey: idempotencyKey, kind: "bill", targetId: billId,
              amountCents, totalCents: bill.amountCents, paidOn,
            });
          }
          return;
        }
      }

      const [previous] = await transaction.select({
        billId: billPayments.billId,
        amountCents: billPayments.amountCents,
        paidOn: billPayments.paidOn,
      }).from(billPayments).where(and(
        eq(billPayments.ownerId, ownerId),
        eq(billPayments.idempotencyKey, idempotencyKey),
      ));

      if (!previous) {
        throw new DomainError("bill_not_found", "Conta não encontrada.");
      }
      if (payment.quick || previous.billId !== billId || previous.amountCents !== amountCents || previous.paidOn !== paidOn) {
        throw new DomainError("payment_idempotency_conflict", "Este identificador já foi usado em outro pagamento.");
      }
    }, { isolationLevel: "read committed" });
  }

  async payForecast(context: OwnerContext, input: PayForecastInput): Promise<{ billId: string }> {
    const { ownerId } = context;
    const { planKey, month, amountCents, paidOn } = input;
    const idempotencyKey = input.idempotencyKey.toLowerCase();
    const monthStart = `${month}-01`;
    const dueDate = paidOn.slice(0, 7) === month ? paidOn : monthStart;

    return this.database.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"financial-payment:" + ownerId + ":" + idempotencyKey}, 0))`);
      const [prior] = await transaction.select().from(quickPayments).where(and(
        eq(quickPayments.ownerId, ownerId), eq(quickPayments.operationKey, idempotencyKey),
      ));
      if (prior) {
        if (prior.undoneAt) {
          throw new DomainError("quick_payment_undone", "Esta marcação já foi desfeita. Atualize a página para registrar um novo pagamento.");
        }
        const [detail] = await transaction.select({ planKey: billExpenseDetails.planKey, dueDate: bills.dueDate })
          .from(bills)
          .leftJoin(billExpenseDetails, and(eq(billExpenseDetails.ownerId, bills.ownerId), eq(billExpenseDetails.billId, bills.id)))
          .where(and(eq(bills.ownerId, ownerId), eq(bills.id, prior.targetId)));
        if (prior.kind !== "bill" || !prior.createdBill || prior.amountCents !== amountCents || prior.paidOn !== paidOn
          || detail?.planKey !== planKey || detail.dueDate.slice(0, 7) !== month) {
          throw new DomainError("payment_idempotency_conflict", "Este identificador já foi usado em outro pagamento.");
        }
        return { billId: prior.targetId };
      }

      const [existingPayment] = await transaction.select({ billId: billPayments.billId }).from(billPayments)
        .where(and(eq(billPayments.ownerId, ownerId), sql`lower(${billPayments.idempotencyKey}) = ${idempotencyKey}`));
      if (existingPayment) {
        throw new DomainError("payment_idempotency_conflict", "Este identificador já foi usado em outro pagamento.");
      }
      const [otherLedger] = await transaction.select({ invoiceId: cardInvoicePayments.invoiceId }).from(cardInvoicePayments)
        .where(and(eq(cardInvoicePayments.ownerId, ownerId), sql`${cardInvoicePayments.operationKey}::text = ${idempotencyKey}`));
      if (otherLedger) {
        throw new DomainError("payment_idempotency_conflict", "Este identificador já pertence a um pagamento de fatura. Confira o registro em Cartões.");
      }

      const year = Number(month.slice(0, 4));
      const busyRows = (await transaction.execute(sql`select lease_until > clock_timestamp() as busy from sheet_sources
        where owner_id = ${ownerId} and year = ${year} for update`)).rows as { busy: boolean | null }[];
      if (busyRows.some(row => row.busy)) {
        throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
      }
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"purchases:" + ownerId}, 0))`);

      const [setting] = await transaction.select({ amountCents: financeMonthSettings.amountCents })
        .from(financeMonthSettings)
        .where(and(
          eq(financeMonthSettings.ownerId, ownerId),
          eq(financeMonthSettings.monthStart, monthStart),
          eq(financeMonthSettings.key, planKey),
          eq(financeMonthSettings.active, true),
        ));
      const [cell] = await transaction.select({ label: sheetPlanCells.label, amountCents: sheetPlanCells.amountCents })
        .from(sheetPlanCells)
        .where(and(
          eq(sheetPlanCells.ownerId, ownerId),
          eq(sheetPlanCells.monthStart, monthStart),
          eq(sheetPlanCells.key, planKey),
        ));
      const forecast = setting?.amountCents ?? cell?.amountCents;
      if (forecast === undefined) staleQuickPayment();

      const monthEnd = sql<string>`(${monthStart}::date + interval '1 month')::date`;
      const linkedRows = await transaction.select({
        amountCents: bills.amountCents,
        detailKey: billExpenseDetails.planKey,
        originKey: planningBillOrigins.key,
        invoiceId: cardInvoiceBillLinks.invoiceId,
      }).from(bills)
        .leftJoin(billExpenseDetails, and(eq(billExpenseDetails.ownerId, bills.ownerId), eq(billExpenseDetails.billId, bills.id)))
        .leftJoin(planningBillOrigins, and(eq(planningBillOrigins.ownerId, bills.ownerId), eq(planningBillOrigins.billId, bills.id)))
        .leftJoin(cardInvoiceBillLinks, and(eq(cardInvoiceBillLinks.ownerId, bills.ownerId), eq(cardInvoiceBillLinks.billId, bills.id)))
        .where(and(eq(bills.ownerId, ownerId), gte(bills.dueDate, monthStart), lt(bills.dueDate, monthEnd)));

      let known = 0n;
      for (const row of linkedRows) {
        if (row.invoiceId !== null) continue;
        const effectiveKey = row.detailKey ?? row.originKey;
        if (effectiveKey === planKey) known += row.amountCents;
      }
      const unassigned = forecast > known ? forecast - known : 0n;
      if (unassigned !== amountCents) staleQuickPayment();

      const meta = FORECAST_META[planKey];
      const description = cell?.label ?? meta.label;
      await transaction.insert(billCategories)
        .values({ ownerId, code: meta.categoryId })
        .onConflictDoNothing({ target: [billCategories.ownerId, billCategories.code] });

      const [inserted] = await transaction.insert(bills).values({
        ownerId, description, categoryId: meta.categoryId, amountCents, dueDate, idempotencyKey,
      }).returning({ id: bills.id });
      if (!inserted) throw new Error("A conta não foi cadastrada.");

      await transaction.insert(billExpenseDetails).values({
        ownerId, billId: inserted.id, planKey, categoryId: meta.categoryId, confirmed: false,
      });
      await transaction.insert(billPayments).values({
        ownerId, billId: inserted.id, idempotencyKey, amountCents, paidOn,
      });
      await transaction.insert(quickPayments).values({
        ownerId, operationKey: idempotencyKey, kind: "bill", targetId: inserted.id,
        createdBill: true, amountCents, totalCents: amountCents, paidOn,
      });
      return { billId: inserted.id };
    }, { isolationLevel: "read committed" });
  }

  async undoQuickPayment({ ownerId }: OwnerContext, { billId, idempotencyKey }: UndoBillPaymentInput): Promise<void> {
    await this.database.transaction(transaction =>
      undoQuickReceipt(transaction, ownerId, idempotencyKey, "bill", billId, async payment => {
        const [bill] = await transaction.select({ amountCents: bills.amountCents }).from(bills)
          .where(and(eq(bills.ownerId, ownerId), eq(bills.id, billId))).for("update");
        if (!bill || bill.amountCents !== payment.totalCents) staleQuickPayment();
        const [linked] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId }).from(cardInvoiceBillLinks)
          .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, billId)));
        if (linked) throw new DomainError("bill_linked_to_card", "Esta conta foi vinculada a uma fatura. Confira os pagamentos em Cartões.");
        const [balance] = await transaction.select({ paidCents }).from(billPayments)
          .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, billId)));
        if (balance?.paidCents !== payment.totalCents) staleQuickPayment();
        const removed = await transaction.delete(billPayments).where(and(
          eq(billPayments.ownerId, ownerId), eq(billPayments.billId, billId),
          eq(billPayments.idempotencyKey, idempotencyKey),
          eq(billPayments.amountCents, payment.amountCents), eq(billPayments.paidOn, payment.paidOn),
        )).returning({ key: billPayments.idempotencyKey });
        if (!removed.length) staleQuickPayment();
        if (payment.createdBill) {
          const [otherPayment] = await transaction.select({ key: billPayments.idempotencyKey }).from(billPayments)
            .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, billId))).limit(1);
          const [origin] = await transaction.select({ id: planningBillOrigins.billId }).from(planningBillOrigins)
            .where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, billId))).limit(1);
          const [settlement] = await transaction.select({ id: paymentProjectionSettlements.billId }).from(paymentProjectionSettlements)
            .where(and(eq(paymentProjectionSettlements.ownerId, ownerId), eq(paymentProjectionSettlements.billId, billId))).limit(1);
          if (!otherPayment && !origin && !settlement) {
            await transaction.delete(billExpenseDetails).where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, billId)));
            await transaction.delete(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.id, billId)));
          }
        }
      }));
  }

  async updateBill(context: OwnerContext, input: UpdateBillInput): Promise<void> {
    const { ownerId } = context;
    await this.database.transaction(async (transaction) => {
      const [initial] = await transaction.select({
        id: bills.id,
        idempotencyKey: bills.idempotencyKey,
        dueDate: bills.dueDate,
      }).from(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.id, input.billId)));
      if (!initial) throw new DomainError("bill_not_found", "Conta não encontrada.");

      const allOwnerBills = input.applyToFutureSeries
        ? await transaction.select({ id: bills.id, idempotencyKey: bills.idempotencyKey, dueDate: bills.dueDate })
            .from(bills).where(eq(bills.ownerId, ownerId))
        : [];
      const futureKeys = input.applyToFutureSeries
        ? findFutureSeriesKeys(allOwnerBills.map(row => row.idempotencyKey), initial.idempotencyKey)
        : [];
      const candidateYears = [
        Number(initial.dueDate.slice(0, 4)),
        Number(input.dueDate.slice(0, 4)),
        ...allOwnerBills.filter(row => futureKeys.includes(row.idempotencyKey.toLowerCase())).map(row => Number(row.dueDate.slice(0, 4))),
      ].filter(year => year >= 2027);
      const years = [...new Set(candidateYears)].sort();
      if (years.length > 0) {
        const busyRows = (await transaction.execute(sql`select lease_until > clock_timestamp() as busy from sheet_sources
          where owner_id = ${ownerId} and year in (${sql.join(years.map(year => sql`${year}`), sql`, `)}) order by year for update`)).rows as { busy: boolean | null }[];
        if (busyRows.some(row => row.busy)) {
          throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
        }
      }

      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'purchases:' + ownerId}, 0))`);
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'payment-projection:' + ownerId}, 0))`);

      const [current] = await transaction.select({
        id: bills.id,
        idempotencyKey: bills.idempotencyKey,
        description: bills.description,
        categoryId: bills.categoryId,
        amountCents: bills.amountCents,
        dueDate: bills.dueDate,
        purchaseDate: bills.purchaseDate,
      }).from(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.id, input.billId))).for("update");
      if (!current) throw new DomainError("bill_not_found", "Conta não encontrada.");
      if (current.purchaseDate === null && input.purchase) {
        throw new DomainError("bill_not_purchase", "Esta conta não é uma compra sem cartão.");
      }
      if (current.purchaseDate !== null) {
        if (input.applyToFutureSeries) {
          throw new DomainError("invalid_bill_repetition", "Uma compra sem cartão não tem próximas ocorrências.");
        }
        assertPurchaseDueDate(input.purchase?.purchaseDate ?? current.purchaseDate, input.dueDate);
      }

      const [linkedCard] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId })
        .from(cardInvoiceBillLinks)
        .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, input.billId)));
      if (linkedCard) {
        throw new DomainError("bill_linked_to_card", "Esta conta representa uma fatura. Gerencie o valor e os pagamentos em Cartões.");
      }

      const [balance] = await transaction.select({ paidCents }).from(billPayments)
        .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, input.billId)));
      if (input.amountCents < (balance?.paidCents ?? 0n)) {
        throw new DomainError("bill_amount_below_paid", "O valor da conta não pode ser menor que o total já pago.");
      }

      const [origin] = await transaction.select({
        sourceId: planningBillOrigins.sourceId,
        monthStart: planningBillOrigins.monthStart,
        key: planningBillOrigins.key,
      }).from(planningBillOrigins).where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, input.billId)));

      if (origin && input.dueDate.slice(0, 7) !== current.dueDate.slice(0, 7)) {
        throw new DomainError("planning_bill_month_locked", "Esta conta está vinculada a um mês da planilha. Mantenha o vencimento no mesmo mês.");
      }
      if (origin && input.planKey !== undefined && input.planKey !== null && input.planKey !== origin.key) {
        throw new DomainError("planning_bill_key_locked", "Esta conta foi gerada a partir de uma coluna fixa da planilha e mantém seu vínculo original.");
      }

      const [existingDetail] = await transaction.select({
        planKey: billExpenseDetails.planKey,
        confirmed: billExpenseDetails.confirmed,
        revision: billExpenseDetails.revision,
      }).from(billExpenseDetails).where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, input.billId)));

      const nextPlanKey = origin ? origin.key : input.planKey !== undefined ? input.planKey : (existingDetail?.planKey ?? null);
      const checkedPlanKeys = [...new Set([nextPlanKey, existingDetail?.planKey ?? null].filter((key): key is string => typeof key === "string"))];
      if (checkedPlanKeys.length > 0) {
        const checkedMonths = [...new Set([current.dueDate.slice(0, 7), input.dueDate.slice(0, 7)].filter(m => m >= "2027-01"))];
        for (const m of checkedMonths) {
          const pending = (await transaction.execute(sql`select 1 from sheet_plan_cells where owner_id = ${ownerId}
            and month_start = ${m + "-01"}::date and key in (${sql.join(checkedPlanKeys.map(k => sql`${k}`), sql`, `)})
            and state <> 'synced' limit 1`)).rows;
          if (pending.length > 0) {
            throw new DomainError("sheet_adjustment_pending", "Confira a linha pendente em Planejamento antes de editar a conta vinculada.");
          }
        }
      }

      await transaction.insert(billCategories)
        .values({ ownerId, code: input.categoryId })
        .onConflictDoNothing({ target: [billCategories.ownerId, billCategories.code] });

      await transaction.update(bills).set({
        description: input.description,
        categoryId: input.categoryId,
        amountCents: input.amountCents,
        dueDate: input.dueDate,
        purchaseDate: input.purchase?.purchaseDate,
        payee: input.purchase?.payee,
      }).where(and(eq(bills.ownerId, ownerId), eq(bills.id, input.billId)));

      const materialChange = current.amountCents !== input.amountCents
        || current.dueDate.slice(0, 7) !== input.dueDate.slice(0, 7)
        || nextPlanKey !== (existingDetail?.planKey ?? null);
      if (existingDetail) {
        // Análises pode ter uma categoria de consumo própria para a compra.
        const updateCategory = current.purchaseDate === null || current.categoryId !== input.categoryId;
        await transaction.update(billExpenseDetails).set({
          planKey: nextPlanKey,
          ...(updateCategory ? { categoryId: input.categoryId } : {}),
          confirmed: materialChange ? false : existingDetail.confirmed,
          revision: existingDetail.revision + 1,
        }).where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, input.billId)));
      } else if (nextPlanKey !== null && input.dueDate >= "2027-01-01") {
        await transaction.insert(billExpenseDetails).values({
          ownerId,
          billId: input.billId,
          planKey: nextPlanKey,
          categoryId: input.categoryId,
          confirmed: false,
        });
      }

      if (origin) {
        const [cell] = (await transaction.execute(sql`select amount_cents::text as amount, state from sheet_plan_cells
          where owner_id = ${ownerId} and source_id = ${origin.sourceId} and month_start = ${origin.monthStart}::date and key = ${origin.key}`)).rows as { amount: string; state: string }[];
        const acknowledgedAmount = cell && cell.state === "synced" ? BigInt(cell.amount) : input.amountCents;
        await transaction.update(planningBillOrigins).set({
          sourceAmountCents: acknowledgedAmount,
          needsReview: false,
        }).where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, input.billId)));
      }

      const oldMonth = current.dueDate.slice(0, 7);
      const newMonth = input.dueDate.slice(0, 7);
      if (oldMonth !== newMonth) {
        if (newMonth < "2027-01") {
          await transaction.delete(paymentProjectionSettlements)
            .where(and(eq(paymentProjectionSettlements.ownerId, ownerId), eq(paymentProjectionSettlements.billId, input.billId)));
        } else {
          await transaction.execute(sql`update payment_projection_settlements
            set origin_month = ${newMonth + "-01"}::date,
                scheduled_month = greatest(scheduled_month, ${newMonth + "-01"}::date),
                revision = revision + 1,
                updated_at = clock_timestamp()
            where owner_id = ${ownerId} and bill_id = ${input.billId}::uuid`);
        }
      }

      if (input.applyToFutureSeries && futureKeys.length > 0) {
        const siblings = await transaction.select({
          id: bills.id,
          idempotencyKey: bills.idempotencyKey,
          description: bills.description,
          dueDate: bills.dueDate,
        }).from(bills).where(and(
          eq(bills.ownerId, ownerId),
          inArray(bills.idempotencyKey, futureKeys),
          sql`${bills.dueDate} > ${current.dueDate}::date`,
        )).for("update");
        const basePrefix = input.description.replace(/ · parcela \d+\/\d+$/u, "").trim();
        for (const sibling of siblings) {
          const [siblingCard] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId })
            .from(cardInvoiceBillLinks)
            .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, sibling.id)));
          if (siblingCard) continue;
          const [siblingOrigin] = await transaction.select({ billId: planningBillOrigins.billId })
            .from(planningBillOrigins)
            .where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, sibling.id)));
          if (siblingOrigin) continue;
          const [siblingPaid] = await transaction.select({ paidCents }).from(billPayments)
            .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, sibling.id)));
          if ((siblingPaid?.paidCents ?? 0n) > 0n) continue;

          const suffixMatch = /( · parcela \d+\/\d+)$/u.exec(sibling.description);
          const candidateDescription = suffixMatch && basePrefix ? `${basePrefix}${suffixMatch[1]}` : sibling.description;
          const nextDescription = candidateDescription.length <= 160 ? candidateDescription : sibling.description;

          await transaction.update(bills).set({
            description: nextDescription,
            categoryId: input.categoryId,
            amountCents: input.amountCents,
          }).where(and(eq(bills.ownerId, ownerId), eq(bills.id, sibling.id)));

          const [siblingDetail] = await transaction.select({
            planKey: billExpenseDetails.planKey,
            revision: billExpenseDetails.revision,
          }).from(billExpenseDetails).where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, sibling.id)));
          if (siblingDetail) {
            await transaction.update(billExpenseDetails).set({
              categoryId: input.categoryId,
              ...(input.planKey !== undefined ? { planKey: input.planKey } : {}),
              confirmed: false,
              revision: siblingDetail.revision + 1,
            }).where(and(eq(billExpenseDetails.ownerId, ownerId), eq(billExpenseDetails.billId, sibling.id)));
          } else if (input.planKey && sibling.dueDate >= "2027-01-01") {
            await transaction.insert(billExpenseDetails).values({
              ownerId,
              billId: sibling.id,
              planKey: input.planKey,
              categoryId: input.categoryId,
              confirmed: false,
            });
          }
        }
      }
    }, { isolationLevel: "read committed" });
  }

  async deleteBill(context: OwnerContext, input: DeleteBillInput): Promise<void> {
    const { ownerId } = context;
    await this.database.transaction(async (transaction) => {
      const [initial] = await transaction.select({
        id: bills.id,
        idempotencyKey: bills.idempotencyKey,
        dueDate: bills.dueDate,
      }).from(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.id, input.billId)));
      if (!initial) throw new DomainError("bill_not_found", "Conta não encontrada.");

      const allOwnerBills = await transaction.select({ id: bills.id, idempotencyKey: bills.idempotencyKey, dueDate: bills.dueDate })
        .from(bills).where(eq(bills.ownerId, ownerId));
      const futureKeys = input.applyToFutureSeries
        ? findFutureSeriesKeys(allOwnerBills.map(row => row.idempotencyKey), initial.idempotencyKey)
        : [];
      const years = [...new Set([
        Number(initial.dueDate.slice(0, 4)),
        ...allOwnerBills.filter(row => futureKeys.includes(row.idempotencyKey.toLowerCase())).map(row => Number(row.dueDate.slice(0, 4))),
      ].filter(year => year >= 2027))].sort();
      if (years.length > 0) {
        const busyRows = (await transaction.execute(sql`select lease_until > clock_timestamp() as busy from sheet_sources
          where owner_id = ${ownerId} and year in (${sql.join(years.map(year => sql`${year}`), sql`, `)}) order by year for update`)).rows as { busy: boolean | null }[];
        if (busyRows.some(row => row.busy)) {
          throw new DomainError("sheet_sync_busy", "Uma sincronização está em andamento. Aguarde e tente novamente.");
        }
      }

      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'purchases:' + ownerId}, 0))`);
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'payment-projection:' + ownerId}, 0))`);

      const [current] = await transaction.select({
        id: bills.id,
        dueDate: bills.dueDate,
      }).from(bills).where(and(eq(bills.ownerId, ownerId), eq(bills.id, input.billId))).for("update");
      if (!current) throw new DomainError("bill_not_found", "Conta não encontrada.");

      const [linkedCard] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId })
        .from(cardInvoiceBillLinks)
        .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, input.billId)));
      if (linkedCard) {
        throw new DomainError("bill_linked_to_card", "Esta conta representa uma fatura. Gerencie o registro em Cartões.");
      }

      const [balance] = await transaction.select({ paidCents }).from(billPayments)
        .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, input.billId)));
      if ((balance?.paidCents ?? 0n) > 0n) {
        throw new DomainError("bill_has_payments", "Contas com pagamento registrado não podem ser excluídas para preservar seu histórico.");
      }

      const [origin] = await transaction.select({
        sourceId: planningBillOrigins.sourceId,
        monthStart: planningBillOrigins.monthStart,
        key: planningBillOrigins.key,
      }).from(planningBillOrigins).where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, input.billId)));
      if (origin) {
        const [activeCell] = (await transaction.execute(sql`select amount_cents::text as amount from sheet_plan_cells
          where owner_id = ${ownerId} and source_id = ${origin.sourceId} and month_start = ${origin.monthStart}::date and key = ${origin.key}`)).rows as { amount: string }[];
        if (activeCell && BigInt(activeCell.amount) > 0n) {
          throw new DomainError("planning_bill_active_in_sheet", "Esta conta vem de uma coluna ativa da planilha. Zere o valor na planilha antes de excluir a conta, ou edite o valor.");
        }
      }

      const idsToDelete = [input.billId];
      if (input.applyToFutureSeries && futureKeys.length > 0) {
        const siblings = await transaction.select({ id: bills.id })
          .from(bills)
          .where(and(
            eq(bills.ownerId, ownerId),
            inArray(bills.idempotencyKey, futureKeys),
            sql`${bills.dueDate} > ${current.dueDate}::date`,
          ))
          .for("update");
        for (const sibling of siblings) {
          const [siblingCard] = await transaction.select({ invoiceId: cardInvoiceBillLinks.invoiceId })
            .from(cardInvoiceBillLinks)
            .where(and(eq(cardInvoiceBillLinks.ownerId, ownerId), eq(cardInvoiceBillLinks.billId, sibling.id)));
          if (siblingCard) continue;
          const [siblingOrigin] = await transaction.select({ billId: planningBillOrigins.billId })
            .from(planningBillOrigins)
            .where(and(eq(planningBillOrigins.ownerId, ownerId), eq(planningBillOrigins.billId, sibling.id)));
          if (siblingOrigin) continue;
          const [siblingPaid] = await transaction.select({ paidCents }).from(billPayments)
            .where(and(eq(billPayments.ownerId, ownerId), eq(billPayments.billId, sibling.id)));
          if ((siblingPaid?.paidCents ?? 0n) > 0n) continue;
          idsToDelete.push(sibling.id);
        }
      }

      const rootDescendants = new Set(Array.from(
        { length: MAX_BILL_OCCURRENCES - 1 },
        (_, index) => deriveBillSeriesKey(initial.idempotencyKey, index + 1),
      ));
      if (allOwnerBills.some(row => rootDescendants.has(row.idempotencyKey.toLowerCase()) && !idsToDelete.includes(row.id))) {
        throw new DomainError(
          "bill_series_root_required",
          "A primeira conta mantém o vínculo desta repetição. Preserve-a enquanto houver outras ocorrências, ou exclua também todas as próximas contas sem pagamentos.",
        );
      }

      await transaction.delete(paymentProjectionSettlements)
        .where(and(eq(paymentProjectionSettlements.ownerId, ownerId), inArray(paymentProjectionSettlements.billId, idsToDelete)));
      await transaction.delete(planningBillOrigins)
        .where(and(eq(planningBillOrigins.ownerId, ownerId), inArray(planningBillOrigins.billId, idsToDelete)));
      await transaction.delete(billExpenseDetails)
        .where(and(eq(billExpenseDetails.ownerId, ownerId), inArray(billExpenseDetails.billId, idsToDelete)));
      await transaction.delete(bills)
        .where(and(eq(bills.ownerId, ownerId), inArray(bills.id, idsToDelete)));
    }, { isolationLevel: "read committed" });
  }
}
