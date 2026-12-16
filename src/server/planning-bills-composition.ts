import "server-only";
import { Pool } from "pg";
import { createDatabase, type Database } from "@/server/db/client";
import { getSheetsRepository } from "@/server/sheets-composition";
import { PgPlanningBills } from "@/modules/bills/infrastructure/pg-planning-bills";
import type { OwnerContext } from "@/shared/auth/owner-context";
let database: Database | undefined;
export async function getPlanningBillsRepository(owner: OwnerContext) {
  if(!database){if(!process.env.DATABASE_URL)throw new Error("Banco não configurado.");database=createDatabase(new Pool({connectionString:process.env.DATABASE_URL,max:2}));}
  const sources=await getSheetsRepository().listSources(owner);
  return new PgPlanningBills(database,sources.map(source=>source.id));
}
export async function syncPlanningBillsForSource(owner: OwnerContext, sourceId: string) {
  const source=await getSheetsRepository().getSource(owner,sourceId);
  if(source&&source.year>=2027)await (await getPlanningBillsRepository(owner)).sync(owner,sourceId);
}
