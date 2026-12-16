import "server-only";
import { Pool } from "pg";
import { createDatabase, type Database } from "@/server/db/client";
import { ensureBankSources, getBankRepository } from "@/server/bank-composition";
import { getFinanceServices } from "@/server/composition";
import { PgCardsRepository } from "@/modules/cards/infrastructure/pg-cards-repository";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";

let database: Database | undefined;
export async function getCardsRepository(context: OwnerContext) {
  if (!database) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    database = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }));
  }
  const sources = await ensureBankSources(context);
  return new PgCardsRepository(database, sources.map(source => source.id));
}

/** Imports only owner-scoped observations already persisted by the bank worker. */
export async function synchronizeCardObservations(context: OwnerContext) {
  const sources = await ensureBankSources(context);
  const repository = await getCardsRepository(context);
  const ids = sources.map(source => source.id);
  try {
    await repository.synchronizeObserved(context, ids);
  } finally {
    // A Sheets lease may postpone new totals, but cannot block a known payment.
    await repository.synchronizePayments(context, ids);
  }
}

export async function getCardsWorkspace(context: OwnerContext, selected: string, today: string, initialize = true) {
  const month = parseYearMonth(selected);
  const repository = await getCardsRepository(context);
  let pending = false;
  if (initialize) {
    try { await synchronizeCardObservations(context); } catch { pending = true; }
  }
  const [workspace, bills, sources] = await Promise.all([
    repository.workspace(context, month, today), getFinanceServices().bills.list(context, month, today), ensureBankSources(context),
  ]);
  const observations = await Promise.all(sources.map(async source => ({ source,
    statements: await getBankRepository().listStatements(context, source.id, month),
  })));
  const officialCandidates = observations.flatMap(({ source, statements }) => statements.flatMap(statement => {
    const card = workspace.cards.find(card => card.sourceId === source.id && card.accountId === statement.accountId);
    return card ? [{ cardId: card.id, billId: statement.billId, amountCents: statement.totalCents,
      dueDate: statement.dueDate, closingDate: statement.closingDate }] : [];
  }));
  if (pending) workspace.notices.push("A atualização dos cartões aguarda uma sincronização ou revisão. Os registros anteriores foram preservados.");
  return { ...workspace, bills: bills.filter(bill => !workspace.linkedBillIds.includes(bill.id)), officialCandidates };
}
