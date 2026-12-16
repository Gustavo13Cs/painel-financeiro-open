import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/client";
import { PgSubscriptionsRepository, type SaveSubscription } from "@/modules/subscriptions/infrastructure/pg-subscriptions-repository";
import { PgPurchasesRepository } from "@/modules/purchases/infrastructure/pg-purchases-repository";

const owner = { ownerId: "subscription-test-owner" }, other = { ownerId: "subscription-test-other" };
const schema = `subscription_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool, control: Pool, repository: PgSubscriptionsRepository, cardId: string;
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || new URL(connectionString).pathname !== "/painel_test") throw new Error("Dedicated painel_test required.");
  control = new Pool({ connectionString, max: 1 }); await control.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString, max: 4, options: `-c search_path=${schema}` });
  const db = createDatabase(pool); await migrate(db, { migrationsFolder: "drizzle", migrationsSchema: schema });
  repository = new PgSubscriptionsRepository(db);
});
beforeEach(async () => {
  await pool.query("TRUNCATE bank_sources,card_subscription_terms,card_subscriptions,payment_cards CASCADE");
  cardId = (await pool.query("INSERT INTO payment_cards(owner_id,name) VALUES($1,'Cartão fictício') RETURNING id", [owner.ownerId])).rows[0].id;
});
afterAll(async () => { await pool?.end(); if (control) { try { await control.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await control.end(); } } });
function command(): SaveSubscription { return { revision: 0, operationKey: randomUUID(), name: "Serviço fictício", merchantKeys: ["FIXTURE * SERVICE"],
  terms: { fromMonth: "2027-01", cardId, amountCents: 4000n, thirdPartyLabel: "Pessoa fictícia", thirdPartyCents: 1300n, active: true } }; }
describe("persistência de assinaturas", () => {
  it("isola proprietário e impede cartão de outra pessoa", async () => {
    const input = command(); await repository.save(owner, input);
    expect(await repository.list(other)).toEqual([]);
    await expect(repository.save(other, input)).rejects.toMatchObject({ code: "subscription_invalid" });
  });
  it("repetição concorrente cria um único cadastro e preserva centavos exatos", async () => {
    const input = command(); input.terms.amountCents = 9007199254740993n;
    const ids = await Promise.all([repository.save(owner, input), repository.save(owner, input)]);
    expect(ids[0]).toBe(ids[1]);
    expect((await repository.list(owner))[0]?.terms[0]?.amountCents).toBe(9007199254740993n);
    await expect(repository.save(owner, { ...input, name: "Outro serviço" })).rejects.toThrow();
  });
  it("não duplica por nome bancário com nova chave de operação", async () => {
    await repository.save(owner, command());
    await expect(repository.save(owner, command())).rejects.toMatchObject({ code: "subscription_invalid" });
    expect(await repository.list(owner)).toHaveLength(1);
  });
  it("CAS aceita uma edição concorrente e guarda vigências anteriores", async () => {
    const input = command(), id = await repository.save(owner, input);
    const edit = { ...input, id, revision: 1, terms: { ...input.terms, fromMonth: "2027-02", amountCents: 4500n } };
    const results = await Promise.allSettled([repository.save(owner, edit), repository.save(owner, { ...edit, terms: { ...edit.terms, amountCents: 4600n } })]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    const saved = (await repository.list(owner))[0]!;
    expect(saved.terms).toHaveLength(2); expect(saved.terms[0]?.amountCents).toBe(4000n); expect(saved.revision).toBe(2);
  });
  it("reaplica migrações sem mudar cadastro nem condição financeira", async () => {
    await repository.save(owner, command()); const before = await repository.list(owner);
    await migrate(createDatabase(pool), { migrationsFolder: "drizzle", migrationsSchema: schema });
    expect(await repository.list(owner)).toEqual(before);
  });
  it("a divisão herdada participa dos totais e invalida confirmação e formulário antigos", async () => {
    const source = randomUUID(), account = randomUUID(), transaction = randomUUID();
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,clock_timestamp(),1,1)", [owner.ownerId, source, randomUUID()]);
    await pool.query("UPDATE payment_cards SET source_id=$1,account_id=$2 WHERE owner_id=$3 AND id=$4", [source, account, owner.ownerId, cardId]);
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version) VALUES($1,$2,$3,$4,'FIXTURE * SERVICE',4000,'40.00','BRL','PENDING','purchase','2026-12-02','2027-01',clock_timestamp(),1)", [owner.ownerId, source, account, transaction]);
    const input = command(), id = await repository.save(owner, input);
    const purchases = new PgPurchasesRepository(createDatabase(pool), [source]);
    const before = await purchases.workspace(owner, "2027-01");
    expect(before.cardResponsibilities?.[0]?.thirdPartyCents).toBe(1300n);
    expect(before.purchases[0]?.bankObservation?.description).toBe("FIXTURE * SERVICE");
    await purchases.setCoverage(owner, { month: "2027-01", key: "cartao", confirmed: true, revision: 0, fingerprint: before.fingerprints!.cartao! });
    await repository.save(owner, { ...input, id, revision: 1, terms: { ...input.terms, thirdPartyCents: 1500n } });
    const after = await purchases.workspace(owner, "2027-01");
    expect(after.cardResponsibilities?.[0]?.thirdPartyCents).toBe(1500n);
    expect(after.fingerprints!.cartao).not.toBe(before.fingerprints!.cartao);
    expect(after.purchases[0]?.responsibility?.fingerprint).not.toBe(before.purchases[0]?.responsibility?.fingerprint);
    await expect(purchases.setCoverage(owner, { month: "2027-01", key: "cartao", confirmed: true, revision: 1, fingerprint: before.fingerprints!.cartao! })).rejects.toMatchObject({ code: "purchase_coverage_stale" });
  });
  it("permite editar nomes bancários, evita colisão canônica e atualiza herança", async () => {
    const source = randomUUID(), account = randomUUID(), transaction = randomUUID();
    await pool.query("INSERT INTO bank_sources(owner_id,id,institution,item_id,last_successful_sync_at,last_completed_version,lease_version) VALUES($1,$2,'nubank',$3,clock_timestamp(),1,1)", [owner.ownerId, source, randomUUID()]);
    await pool.query("UPDATE payment_cards SET source_id=$1,account_id=$2 WHERE owner_id=$3 AND id=$4", [source, account, owner.ownerId, cardId]);
    await pool.query("INSERT INTO bank_purchase_observations(owner_id,source_id,account_id,transaction_id,description,amount_cents,reported_amount,currency,status,kind,purchase_date,forecast_month,observed_at,observed_version) VALUES($1,$2,$3,$4,'FIXTURE * ALT',4000,'40.00','BRL','PENDING','purchase','2026-12-02','2027-01',clock_timestamp(),1)", [owner.ownerId, source, account, transaction]);
    const input = command(), id = await repository.save(owner, input);
    const purchases = new PgPurchasesRepository(createDatabase(pool), [source]);
    const before = await purchases.workspace(owner, "2027-01");
    expect(before.purchases[0]?.responsibility?.basis).toBe("none");
    await expect(repository.save(owner, { ...command(), name: "Outro serviço", merchantKeys: ["FIXTURE*SERVICE"] })).rejects.toMatchObject({ code: "subscription_invalid" });
    await repository.save(owner, { ...input, id, revision: 1, merchantKeys: ["FIXTURE * SERVICE", "FIXTURE * ALT"] });
    const saved = (await repository.list(owner))[0]!;
    expect(saved.revision).toBe(2);
    expect(saved.merchantKeys).toEqual(["FIXTURE * SERVICE", "FIXTURE * ALT"]);
    const after = await purchases.workspace(owner, "2027-01");
    expect(after.purchases[0]?.responsibility).toMatchObject({ basis: "subscription", thirdPartyCents: 1300n, personalCents: 2700n });
    expect(after.fingerprints!.cartao).not.toBe(before.fingerprints!.cartao);
  });
});
