import "server-only";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { PgInvestmentsRepository } from "@/modules/investments/infrastructure/pg-investments-repository";
let repository: PgInvestmentsRepository | undefined;
export function getInvestmentsRepository(){
  if(!repository){if(!process.env.DATABASE_URL)throw new Error("Banco não configurado.");repository=new PgInvestmentsRepository(createDatabase(new Pool({connectionString:process.env.DATABASE_URL,max:2})));}
  return repository;
}
