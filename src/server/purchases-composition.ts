import "server-only";
import { Pool } from "pg";
import { createDatabase, type Database } from "@/server/db/client";
import { ensureBankSources } from "@/server/bank-composition";
import { getCardsWorkspace } from "@/server/cards-composition";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";
import { calculateSpendingReport } from "@/modules/purchases/domain/spending-report";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";

let database: Database | undefined;
export async function getPurchasesRepository(context: OwnerContext) {
  if (!database) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    database = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }));
  }
  const sources = await ensureBankSources(context);
  return new PgPurchasesRepository(database, sources.map(source => source.id));
}

/** Local observations only. A report never creates another bill or starts a bank collection. */
export async function getPurchasesWorkspace(context: OwnerContext, selected: string) {
  const month = parseYearMonth(selected);
  const cards = await getCardsWorkspace(context, month, todayInSaoPaulo());
  const workspace = await (await getPurchasesRepository(context)).workspace(context, month);
  const report = calculateSpendingReport({ month, cells: [], workspace, invoiceTotals: workspace.invoiceTotals });
  const directPurchases = cards.bills.filter(bill => bill.purchase && bill.budgetMonth === month);
  return { ...workspace, cards: cards.cards, directPurchases, report };
}

export const getSpendingReportWorkspace = getPurchasesWorkspace;
