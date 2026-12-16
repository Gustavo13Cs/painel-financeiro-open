import "server-only";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { PgSubscriptionsRepository } from "@/modules/subscriptions/infrastructure/pg-subscriptions-repository";
import { canonicalMerchantKey, discoverSubscriptions, recognizedMerchantKeys, subscriptionOccurrences } from "@/modules/subscriptions/domain/subscription";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";

let repository: PgSubscriptionsRepository | undefined;
export function getSubscriptionsRepository() {
  if (!repository) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    repository = new PgSubscriptionsRepository(createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })));
  }
  return repository;
}
export async function subscriptionWorkspace(owner: OwnerContext, purchases: readonly PurchaseView[], month: string) {
  const subscriptions = await getSubscriptionsRepository().list(owner);
  const occurrences = subscriptionOccurrences(subscriptions, purchases, month);
  const registered = new Set(subscriptions.flatMap(subscription => [...recognizedMerchantKeys(subscription, subscriptions)]));
  const suggestions = discoverSubscriptions(purchases).filter(suggestion => !suggestion.merchantKeys.some(key => registered.has(canonicalMerchantKey(key))));
  return { subscriptions, occurrences, suggestions, purchases: [...purchases] };
}
