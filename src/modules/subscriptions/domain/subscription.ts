import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import { DomainError } from "@/shared/domain/domain-error";
import { parseYearMonth } from "@/shared/dates/calendar";
import { MAX_CENTS } from "@/shared/money/money";

export type SubscriptionTerms = { fromMonth: string; cardId: string; amountCents: bigint; thirdPartyLabel: string | null; thirdPartyCents: bigint; active: boolean };
export type Subscription = { id: string; name: string; merchantKeys: string[]; revision: number; terms: SubscriptionTerms[] };
export type SubscriptionOccurrence = { subscriptionId: string; name: string; month: string; cardId: string; grossCents: bigint; thirdPartyCents: bigint;
  personalCents: bigint; thirdPartyLabel: string | null; state: "expected" | "observed" | "review"; purchaseIds: string[]; priceChanged: boolean; paused?: boolean };
export type SubscriptionSuggestion = { name: string; merchantKeys: string[]; cardId: string; amountCents: bigint; observations: number; purchaseDate: string; month: string };

export function subscriptionError(message = "Confira o cartão, o valor e a divisão da assinatura."): never { throw new DomainError("subscription_invalid", message); }
export function merchantKey(name: string) { return name.trim().replace(/\s+/gu, " ").toUpperCase(); }
export function canonicalMerchantKey(name: string) { return merchantKey(name).replace(/\s*\*\s*/gu, "*"); }
export function validateSubscriptionName(name: string) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) subscriptionError();
  return name.trim();
}
export function validateMerchantKeys(keys: readonly string[]) {
  if (!Array.isArray(keys)) subscriptionError();
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of keys) {
    const normalized = merchantKey(validateSubscriptionName(raw));
    const canonical = canonicalMerchantKey(normalized);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    result.push(normalized);
  }
  if (result.length < 1 || result.length > 12) subscriptionError();
  return result;
}
export function validateSubscriptionTerms(input: SubscriptionTerms): SubscriptionTerms {
  parseYearMonth(input.fromMonth);
  if (!input.cardId || typeof input.active !== "boolean" || typeof input.amountCents !== "bigint" || input.amountCents <= 0n || input.amountCents > MAX_CENTS
    || typeof input.thirdPartyCents !== "bigint" || input.thirdPartyCents < 0n || input.thirdPartyCents > input.amountCents) subscriptionError();
  const label = input.thirdPartyLabel?.trim() || null;
  if ((input.thirdPartyCents > 0n) !== (label !== null) || label !== null && (label.length > 100 || /[\u0000-\u001f\u007f]/u.test(label))) subscriptionError();
  return { ...input, thirdPartyLabel: label };
}
export function effectiveSubscriptionTerms(subscription: Subscription, month: string) {
  parseYearMonth(month);
  return subscription.terms.filter(term => term.fromMonth <= month).sort((a, b) => b.fromMonth.localeCompare(a.fromMonth))[0];
}
function eligible(purchase: PurchaseView) {
  const bank = purchase.bankObservation;
  return purchase.origin === "api" && purchase.current && purchase.kind === "purchase" && purchase.totalInstallments === null
    && purchase.installmentNumber === null && purchase.cardId !== null && bank?.current === true && bank.kind === "purchase" && bank.currency === "BRL"
    && purchase.amountCents === bank.amountCents && purchase.month === bank.month;
}
function bankMerchant(purchase: PurchaseView) {
  return merchantKey(purchase.bankObservation && "description" in purchase.bankObservation ? purchase.bankObservation.description ?? "" : purchase.description);
}

const knownServices = [
  { name: "Spotify", merchantKeys: ["EBN*SPOTIFY", "DM*SPOTIFY", "SPOTIFY"] },
  { name: "TotalPass", merchantKeys: ["TOTALPASS", "TOTAL PASS", "TOTAL PASS PARTICIPACO", "TOTAL PASS PARTICIPACOES", "TOTALPASS PARTICIPACO", "TOTALPASS PARTICIPACOES"] },
  { name: "Gemini", merchantKeys: ["GOOGLE GEMINI", "MP*GOOGLE GEMINI", "EC*GOOGLE GEMINI"] },
  { name: "ChatGPT", merchantKeys: ["OPENAI *CHATGPT SUBSCR", "OPENAI*CHATGPT SUBSCR"] },
] as const;

export function recognizedMerchantKeys(subscription: Subscription, allSubscriptions: readonly Subscription[] = [subscription]): Set<string> {
  const own = new Set(subscription.merchantKeys.map(canonicalMerchantKey));
  const claimedByOthers = new Set(
    allSubscriptions
      .filter(other => other.id !== subscription.id)
      .flatMap(other => other.merchantKeys.map(canonicalMerchantKey)),
  );
  for (const service of knownServices) {
    const serviceKeys = service.merchantKeys.map(canonicalMerchantKey);
    if (serviceKeys.some(key => own.has(key)) && !serviceKeys.some(key => claimedByOthers.has(key))) {
      for (const key of serviceKeys) own.add(key);
    }
  }
  return own;
}

export function subscriptionOccurrences(subscriptions: readonly Subscription[], purchases: readonly PurchaseView[], month: string): SubscriptionOccurrence[] {
  parseYearMonth(month);
  const unique = [...new Map(purchases.map(purchase => [`${purchase.sourceId}/${purchase.accountId}/${purchase.id}`, purchase])).values()];
  const occurrences = subscriptions.flatMap(subscription => {
    const terms = effectiveSubscriptionTerms(subscription, month);
    if (!terms) return [];
    const keys = recognizedMerchantKeys(subscription, subscriptions);
    const matches = unique.filter(purchase => purchase.origin === "api" && purchase.current && purchase.bankObservation?.current && purchase.bankObservation.kind === "purchase"
      && purchase.bankObservation.month === month && keys.has(canonicalMerchantKey(bankMerchant(purchase))));
    if (!terms.active && matches.length === 0) return [];
    const purchase = matches.length === 1 && matches[0]!.cardId === terms.cardId && eligible(matches[0]!) ? matches[0] : undefined;
    const responsibility = purchase?.responsibility;
    const direct = responsibility?.basis === "purchase";
    const gross = purchase?.bankObservation?.amountCents ?? terms.amountCents;
    const third = direct ? responsibility.thirdPartyCents : terms.thirdPartyCents;
    const review = matches.length > 0 && (!purchase || purchase.bankObservation?.amountCents === null || gross <= 0n || third > gross || responsibility?.needsReview === true);
    return [{ subscriptionId: subscription.id, name: subscription.name, month, cardId: terms.cardId, grossCents: gross,
      thirdPartyCents: third, personalCents: gross >= third ? gross - third : gross, thirdPartyLabel: direct ? responsibility.label : terms.thirdPartyLabel,
      state: review ? "review" as const : purchase ? "observed" as const : "expected" as const,
      purchaseIds: matches.map(row => row.id), priceChanged: purchase !== undefined && gross !== terms.amountCents, paused: !terms.active }];
  });
  const used = new Map<string, number>();
  for (const occurrence of occurrences) for (const id of occurrence.purchaseIds) used.set(id, (used.get(id) ?? 0) + 1);
  return occurrences.map(occurrence => occurrence.purchaseIds.some(id => used.get(id)! > 1) ? { ...occurrence, state: "review" } : occurrence);
}

export function discoverSubscriptions(purchases: readonly PurchaseView[]): SubscriptionSuggestion[] {
  return knownServices.flatMap(service => {
    const matches = purchases.filter(purchase => eligible(purchase) && purchase.amountCents !== null && purchase.amountCents > 0n
      && purchase.month !== null && purchase.purchaseDate !== null
      && service.merchantKeys.some(key => canonicalMerchantKey(key) === canonicalMerchantKey(bankMerchant(purchase))))
      .sort((a, b) => b.purchaseDate!.localeCompare(a.purchaseDate!) || b.month!.localeCompare(a.month!));
    const latest = matches[0];
    if (!latest || matches.some(other => other.purchaseDate === latest.purchaseDate && other.cardId !== latest.cardId)) return [];
    return [{ name: service.name, merchantKeys: [...service.merchantKeys], cardId: latest.cardId!, amountCents: latest.amountCents!,
      observations: new Set(matches.map(row => `${row.sourceId}/${row.accountId}/${row.id}`)).size, purchaseDate: latest.purchaseDate!, month: latest.month! }];
  });
}

export function inheritSubscriptionResponsibilities(purchases: readonly PurchaseView[], occurrences: readonly SubscriptionOccurrence[]): PurchaseView[] {
  return purchases.map(purchase => {
    const occurrence = occurrences.find(row => row.state === "observed" && row.cardId === purchase.cardId && row.purchaseIds.includes(purchase.id));
    if (!occurrence || purchase.responsibility?.basis === "purchase" || !purchase.responsibility) return purchase;
    return { ...purchase, responsibility: { ...purchase.responsibility, basis: "subscription", label: occurrence.thirdPartyLabel,
      thirdPartyCents: occurrence.thirdPartyCents, personalCents: occurrence.personalCents, needsReview: false } };
  });
}
