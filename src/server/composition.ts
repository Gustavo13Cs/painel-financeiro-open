import "server-only";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { BillsService } from "@/modules/bills/application/bills-service";
import { PgBillsRepository } from "@/modules/bills/infrastructure/pg-bills-repository";
import { BudgetService } from "@/modules/budget/application/budget-service";
import { PgBudgetRepository } from "@/modules/budget/infrastructure/pg-budget-repository";
import { PgQuickPaymentLookup } from "@/modules/overview/infrastructure/pg-quick-payment-lookup";
export type { CardPaymentSignals, QuickReceipts } from "@/modules/overview/infrastructure/pg-quick-payment-lookup";

let services: { bills: BillsService; budget: BudgetService; quickPayments: PgQuickPaymentLookup } | undefined;

/** Resource pool only: no session, owner or financial response is cached here. */
export function getFinanceServices() {
  if (services) return services;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Banco de dados não configurado.");
  const database = createDatabase(new Pool({ connectionString, max: 5 }));
  const billsRepository = new PgBillsRepository(database);
  services = {
    bills: new BillsService(billsRepository),
    budget: new BudgetService(new PgBudgetRepository(database)),
    quickPayments: new PgQuickPaymentLookup(database),
  };
  return services;
}
