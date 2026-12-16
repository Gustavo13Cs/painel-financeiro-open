import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { upgradeSnapshot } from "../support/upgrade-snapshot";

it("atualiza 0008 para 0009 e preserva as 24 tabelas anteriores, incluindo valores exatos e pagamentos",async()=>{
 const connectionString=process.env.TEST_DATABASE_URL;
 if(!connectionString||new URL(connectionString).pathname!=="/painel_test")throw new Error("Dedicated painel_test required");
 const schema="ready_upgrade_"+randomUUID().replaceAll("-","");
 const control=new Pool({connectionString,max:1}),pool=new Pool({connectionString,max:1,options:`-c search_path=${schema}`});
 const folder=await mkdtemp(join(tmpdir(),"painel-ready-upgrade-"));
 try{
  const journal=JSON.parse(await readFile("drizzle/meta/_journal.json","utf8"));
  const entries=journal.entries.slice(0,9) as {tag:string}[];
  await mkdir(join(folder,"meta"));await writeFile(join(folder,"meta/_journal.json"),JSON.stringify({...journal,entries}));
  for(const entry of entries)await copyFile(`drizzle/${entry.tag}.sql`,join(folder,`${entry.tag}.sql`));
  await control.query(`CREATE SCHEMA "${schema}"`);const db=drizzle(pool);
  await migrate(db,{migrationsFolder:folder,migrationsSchema:schema});
  const owner="upgrade-readiness-fictional",bill=randomUUID(),card=randomUUID(),invoice=randomUUID();
  await pool.query("INSERT INTO bill_categories(owner_id,code) VALUES($1,'moradia')",[owner]);
  await pool.query("INSERT INTO bills(owner_id,id,description,category_id,amount_cents,due_date) VALUES($1,$2,'Conta fictícia','moradia',9007199254740993,'2027-01-10')",[owner,bill]);
  await pool.query("INSERT INTO bill_payments(owner_id,bill_id,idempotency_key,amount_cents,paid_on) VALUES($1,$2,$3,100,'2027-01-05')",[owner,bill,randomUUID()]);
  await pool.query("INSERT INTO payment_cards(owner_id,id,name) VALUES($1,$2,'Cartão fictício')",[owner,card]);
  await pool.query("INSERT INTO card_invoices(owner_id,id,card_id,month_start,due_date,manual_total_cents) VALUES($1,$2,$3,'2027-01-01','2027-01-09',20000)",[owner,invoice,card]);
  await pool.query("INSERT INTO card_invoice_payments(owner_id,operation_key,invoice_id,amount_cents,paid_on) VALUES($1,$2,$3,100,'2027-01-05')",[owner,randomUUID(),invoice]);
  const tables=(await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'__drizzle_migrations' ORDER BY tablename",[schema])).rows.map(r=>String(r.tablename));
  expect(tables).toHaveLength(24);
  const snapshot=await upgradeSnapshot(pool,tables);
  const before=await snapshot();await migrate(db,{migrationsFolder:"drizzle",migrationsSchema:schema});await migrate(db,{migrationsFolder:"drizzle",migrationsSchema:schema});
  expect(await snapshot()).toEqual(before);
  expect((await pool.query("SELECT count(*)::int AS count FROM __drizzle_migrations")).rows[0].count).toBe(journal.entries.length);
  for(const table of ["card_invoice_checks","planning_bill_origins","investment_positions","investment_movements","market_watchlist"])
   expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(0);
 }finally{
  await pool.end();try{await control.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);}finally{await control.end();}
  const target=resolve(folder),prefix=resolve(tmpdir())+sep;
  if(!target.startsWith(prefix)||!target.slice(prefix.length).startsWith("painel-ready-upgrade-"))throw new Error("Unsafe cleanup path");
  await rm(target,{recursive:true,force:true});
 }
});
