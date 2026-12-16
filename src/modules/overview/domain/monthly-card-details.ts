import type { BankSource, StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";
import type { InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import type { SubscriptionOccurrence } from "@/modules/subscriptions/domain/subscription";
import type { RegisteredCardProjectionInput } from "./month-overview";

export type MonthlyCardItem = {
  key: string;
  label: string;
  kind: "purchase" | "refund" | "installment" | "subscription";
  state: "posted" | "pending" | "expected" | "review";
  amountCents: bigint | null;
  purchaseDate: string | null;
  installmentNumber: number | null;
  totalInstallments: number | null;
};

export type MonthlyCardDetail = {
  key: string;
  cardId: string | null;
  cardName: string;
  apiConnected?: boolean;
  invoiceId: string | null;
  previewCents: bigint | null;
  forecastCents: bigint | null;
  needsReview: boolean;
  items: MonthlyCardItem[];
};

type Preview = Pick<StoredBankOpenPreview, "sourceId" | "accountId" | "accountLabel" | "periodKey" | "resolvedBillId"
  | "observedVersion" | "totalCents" | "transactionIds" | "receivedTransactionIds" | "cancelledAdjustmentNeedsReview">
  & { check?: { totalCents: bigint; current: boolean; active?: boolean } };
type Purchase = Pick<PurchaseView, "id" | "origin" | "month" | "cardId" | "cardName" | "sourceId" | "accountId"
  | "description" | "amountCents" | "purchaseDate" | "kind" | "status" | "installmentNumber" | "totalInstallments"
  | "invoiceId" | "apiBillId" | "needsReview" | "linkedManualId" | "bankObservation" | "adjustment">;
type Occurrence = Pick<SubscriptionOccurrence, "subscriptionId" | "name" | "month" | "cardId" | "state" | "grossCents">
  & { purchaseIds: readonly string[] };
export type MonthlyCardDetailsInput = {
  month: string;
  cards: RegisteredCardProjectionInput["cards"];
  invoices: readonly Pick<RegisteredCardProjectionInput["invoices"][number], "id" | "cardId" | "apiBillId" | "month">[];
  sources: readonly Pick<BankSource, "id" | "lastCompletedVersion" | "lastError" | "lastSuccessfulSync">[];
  previews: readonly Preview[];
  purchases: readonly Purchase[];
  installments: Pick<InstallmentWorkspace, "forecasts" | "plans"> | null;
  subscriptions: readonly Occurrence[];
  commitments: readonly { cardId: string; amountCents: bigint; needsReview: boolean }[];
};

/** Display only. A purchase never supplies a balance, a new obligation or evidence of payment. */
export function monthlyCardDetails(input: MonthlyCardDetailsInput): MonthlyCardDetail[] {
  const { month } = input;
  const cards = new Map(input.cards.map(card => [card.id, card]));
  const byAccount = new Map(input.cards.filter(card => card.sourceId !== null)
    .map(card => [`${card.sourceId}/${card.accountId}`, card]));
  const invoices = new Map(input.invoices.filter(row => row.month === month).map(row => [row.cardId, row]));
  const groups = new Map<string, MonthlyCardDetail>();
  const withdrawn = new Set<string>();
  const bankItems = new Map<string, MonthlyCardItem>();
  const manualItems = new Map<string, MonthlyCardItem>();

  function group(cardId: string | null, invoiceId: string | null, account?: string, label?: string) {
    const key = invoiceId ? `invoice:${invoiceId}` : cardId ? `card:${cardId}` : `unbound:${account}`;
    let detail = groups.get(key);
    if (!detail) {
      const card = cardId ? cards.get(cardId) : undefined;
      detail = { key, cardId, cardName: card?.name ?? label ?? "Cartão a conferir",
        apiConnected: Boolean(card?.sourceId), invoiceId,
        previewCents: null, forecastCents: null, items: [],
        needsReview: !card || (invoiceId === null && invoices.has(card.id)) };
      groups.set(key, detail);
    }
    return detail;
  }

  for (const preview of input.previews) {
    if (preview.periodKey !== month || preview.resolvedBillId !== null) continue;
    const account = `${preview.sourceId}/${preview.accountId}`;
    const detail = group(byAccount.get(account)?.id ?? null, null, account, preview.accountLabel);
    const source = input.sources.find(row => row.id === preview.sourceId);
    const current = source?.lastError === null && source.lastSuccessfulSync !== null && source.lastCompletedVersion === preview.observedVersion;
    detail.needsReview ||= !current || preview.cancelledAdjustmentNeedsReview === true;
    detail.previewCents = current && preview.check?.current && preview.check.active !== false
      ? preview.check.totalCents : preview.totalCents;
    const included = new Set(preview.transactionIds);
    for (const id of preview.receivedTransactionIds ?? []) {
      if (!included.has(id)) withdrawn.add(`${account}/${id}`);
    }
  }

  for (const purchase of input.purchases) {
    if (purchase.month !== month || (purchase.kind !== "purchase" && purchase.kind !== "refund")) continue;
    const account = `${purchase.sourceId}/${purchase.accountId}`;
    const bank = purchase.origin === "api";
    if (bank && purchase.status === "PENDING" && !purchase.invoiceId && !purchase.apiBillId
      && withdrawn.has(`${account}/${purchase.id}`)) continue;
    const cardId = bank && byAccount.get(account)?.id !== purchase.cardId ? null : purchase.cardId;
    const invoice = cardId ? invoices.get(cardId) : undefined;
    const linked = invoice && invoice.id === purchase.invoiceId
      && (!bank || invoice.apiBillId !== null && invoice.apiBillId === purchase.apiBillId);
    const detail = group(cardId, linked ? invoice.id : null, account, purchase.cardName);
    const adjustedInReais = purchase.adjustment?.active && purchase.adjustment.amountCents != null
      && purchase.adjustment.month === month && purchase.adjustment.status === "POSTED"
      && purchase.adjustment.kind === purchase.kind;
    const foreign = purchase.bankObservation && purchase.bankObservation.currency !== "BRL" && !adjustedInReais;
    const review = purchase.needsReview || !cardId || foreign || purchase.amountCents === null
      || (!linked && (purchase.invoiceId !== null || purchase.apiBillId !== null));
    const item: MonthlyCardItem = {
      key: `${purchase.origin}:${account}/${purchase.id}`, label: purchase.description,
      kind: purchase.kind === "refund" ? "refund" : purchase.installmentNumber !== null ? "installment" : "purchase",
      state: review ? "review" : purchase.status === "PENDING" ? "pending" : "posted",
      amountCents: foreign ? null : purchase.amountCents, purchaseDate: purchase.purchaseDate,
      installmentNumber: purchase.installmentNumber, totalInstallments: purchase.totalInstallments,
    };
    detail.items.push(item);
    if (!cardId || purchase.kind !== "purchase") continue;
    if (bank) bankItems.set(`${cardId}/${purchase.id}`, item);
    const manualId = bank ? purchase.linkedManualId : purchase.id;
    if (manualId) manualItems.set(`${cardId}/${manualId}`, item);
  }

  // Only explicit identities replace a forecast. Equal descriptions or amounts prove nothing.
  function installment(planId: string, cardId: string, label: string, number: number, total: number,
    amountCents: bigint, review: boolean, observed?: MonthlyCardItem) {
    if (observed) {
      observed.kind = "installment";
      observed.installmentNumber ??= number;
      observed.totalInstallments ??= total;
      if (review || observed.installmentNumber !== number || observed.totalInstallments !== total) observed.state = "review";
      return;
    }
    group(cardId, null).items.push({ key: `installment:${planId}/${number}`, label, kind: "installment",
      state: review ? "review" : "expected", amountCents, purchaseDate: null, installmentNumber: number, totalInstallments: total });
  }
  for (const plan of input.installments?.plans ?? []) {
    if (plan.anchorMonth !== month || !plan.active || plan.anchorRefunded || plan.previewWithdrawn) continue;
    const observed = plan.transactionId !== null ? bankItems.get(`${plan.cardId}/${plan.transactionId}`)
      : manualItems.get(`${plan.cardId}/${plan.manualPurchaseId}`);
    installment(plan.id, plan.cardId, plan.description, plan.anchorNumber, plan.totalInstallments, plan.installmentCents, plan.needsReview, observed);
  }
  for (const row of input.installments?.forecasts ?? []) {
    if (row.month !== month) continue;
    installment(row.planId, row.cardId, row.description, row.number, row.totalInstallments, row.amountCents,
      row.needsReview, bankItems.get(`${row.cardId}/${row.observedPurchaseId}`));
  }
  for (const sub of input.subscriptions) {
    if (sub.month !== month) continue;
    const matches = sub.purchaseIds.flatMap(id => bankItems.get(`${sub.cardId}/${id}`) ?? []);
    const [observed] = matches;
    if (observed) {
      if (sub.state === "observed" && matches.length === 1) {
        observed.kind = "subscription";
        observed.label = sub.name;
      } else {
        for (const item of matches) item.state = "review";
      }
      continue;
    }
    group(sub.cardId, null).items.push({ key: `subscription:${sub.subscriptionId}`, label: sub.name, kind: "subscription",
      state: sub.state === "expected" ? "expected" : "review", amountCents: sub.grossCents,
      purchaseDate: null, installmentNumber: null, totalInstallments: null });
  }
  for (const commitment of input.commitments) {
    if (invoices.has(commitment.cardId)) continue;
    const detail = group(commitment.cardId, null);
    if (commitment.needsReview) detail.needsReview = true;
    else detail.forecastCents = commitment.amountCents;
  }
  for (const detail of groups.values()) detail.needsReview ||= detail.items.some(item => item.state === "review");
  return [...groups.values()];
}
