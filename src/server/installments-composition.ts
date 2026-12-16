import "server-only";
import { Pool } from "pg";
import { createDatabase, type Database } from "@/server/db/client";
import { ensureBankSources } from "@/server/bank-composition";
import { PgInstallmentsRepository } from "@/modules/installments/infrastructure/pg-installments-repository";
import type { OwnerContext } from "@/shared/auth/owner-context";

let database: Database | undefined;
export async function getInstallmentsRepository(context: OwnerContext) {
  if (!database) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    database = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }));
  }
  const sources = await ensureBankSources(context);
  return new PgInstallmentsRepository(database, sources.map(source => source.id));
}
