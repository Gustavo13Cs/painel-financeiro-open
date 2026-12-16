import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import { canonicalMerchantKey, subscriptionError, validateMerchantKeys, validateSubscriptionName, validateSubscriptionTerms, type Subscription, type SubscriptionTerms } from "../domain/subscription";

type Reader = Pick<Database, "execute">;
const query = async <T>(reader: Reader, statement: SQL) => (await reader.execute(statement)).rows as T[];
export type SaveSubscription = { id?: string; revision: number; operationKey: string; name: string; merchantKeys: string[]; terms: SubscriptionTerms };
export class PgSubscriptionsRepository {
  constructor(private readonly database: Database) {}
  async readSnapshot(reader: Reader, owner: OwnerContext): Promise<Subscription[]> {
    const subscriptions = await query<Omit<Subscription, "terms">>(reader, sql`select id,name,merchant_keys as "merchantKeys",revision from card_subscriptions where owner_id=${owner.ownerId} order by name limit 201`);
    const terms = await query<Omit<SubscriptionTerms, "amountCents" | "thirdPartyCents"> & { subscriptionId: string; amountCents: string; thirdPartyCents: string }>(reader,
      sql`select subscription_id as "subscriptionId",left(from_month::text,7) as "fromMonth",card_id as "cardId",amount_cents::text as "amountCents",third_party_label as "thirdPartyLabel",third_party_cents::text as "thirdPartyCents",active from card_subscription_terms where owner_id=${owner.ownerId} order by from_month`);
    return subscriptions.map(subscription => ({ ...subscription, terms: terms.filter(term => term.subscriptionId === subscription.id).map(term => ({ ...term, amountCents: BigInt(term.amountCents), thirdPartyCents: BigInt(term.thirdPartyCents) })) }));
  }
  async list(owner: OwnerContext) { return this.database.transaction(tx => this.readSnapshot(tx, owner), { isolationLevel: "repeatable read" }); }
  async save(owner: OwnerContext, input: SaveSubscription): Promise<string> {
    const operationKey = z.uuid().parse(input.operationKey), name = validateSubscriptionName(input.name), merchantKeys = validateMerchantKeys(input.merchantKeys);
    const terms = validateSubscriptionTerms(input.terms); z.uuid().parse(terms.cardId);
    if (!Number.isSafeInteger(input.revision) || input.revision < 0 || (input.id !== undefined && !z.uuid().safeParse(input.id).success)) subscriptionError();
    const payload = { name, merchantKeys, terms: { ...terms, amountCents: terms.amountCents.toString(), thirdPartyCents: terms.thirdPartyCents.toString() } };
    const json = JSON.stringify(payload);
    return this.database.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"subscriptions:" + owner.ownerId},0))`);
      const leases = await query<{ busy: boolean }>(tx, sql`select lease_until>clock_timestamp() as busy from sheet_sources where owner_id=${owner.ownerId} order by id for update`);
      if (leases.some(lease => lease.busy)) throw new DomainError("subscription_busy", "Aguarde a sincronização da planilha e salve novamente.");
      const subscriptions = await this.readSnapshot(tx, owner);
      let id = input.id;
      if (!id) {
        const [previous] = await query<{ id: string; same: boolean }>(tx, sql`select id,creation_payload=${json}::jsonb as same from card_subscriptions where owner_id=${owner.ownerId} and operation_key=${operationKey}`);
        if (previous) { if (!previous.same) subscriptionError("Esta operação já foi usada com outros dados."); return previous.id; }
        if (input.revision !== 0 || subscriptions.length >= 200) subscriptionError();
      } else {
        const current = subscriptions.find(row => row.id === id);
        if (!current || current.revision !== input.revision) throw new DomainError("subscription_stale", "A assinatura mudou. Atualize a página antes de salvar novamente.");
      }
      const requested = new Set(merchantKeys.map(canonicalMerchantKey));
      if (subscriptions.some(subscription => subscription.id !== id && subscription.merchantKeys.some(key => requested.has(canonicalMerchantKey(key))))) subscriptionError("Este nome da fatura já pertence a uma assinatura cadastrada.");
      const cards = await query(tx, sql`select id from payment_cards where owner_id=${owner.ownerId} and id=${terms.cardId} for share`);
      if (cards.length !== 1) subscriptionError();
      if (!id) {
        const [created] = await query<{ id: string }>(tx, sql`insert into card_subscriptions(owner_id,operation_key,name,merchant_keys,creation_payload) values(${owner.ownerId},${operationKey},${name},${JSON.stringify(merchantKeys)}::jsonb,${json}::jsonb) returning id`);
        id = created!.id;
      } else {
        await tx.execute(sql`update card_subscriptions set name=${name},merchant_keys=${JSON.stringify(merchantKeys)}::jsonb,revision=revision+1 where owner_id=${owner.ownerId} and id=${id}`);
      }
      await tx.execute(sql`insert into card_subscription_terms(owner_id,subscription_id,from_month,card_id,amount_cents,third_party_label,third_party_cents,active)
        values(${owner.ownerId},${id},${terms.fromMonth + "-01"},${terms.cardId},${terms.amountCents.toString()},${terms.thirdPartyLabel},${terms.thirdPartyCents.toString()},${terms.active})
        on conflict(owner_id,subscription_id,from_month) do update set card_id=excluded.card_id,amount_cents=excluded.amount_cents,third_party_label=excluded.third_party_label,third_party_cents=excluded.third_party_cents,active=excluded.active`);
      return id;
    });
  }
}
