import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import type { StoredBankOpenPreview, StoredBankStatement, BankSource } from "@/modules/banking/application/bank-repository";
import type { RegisteredCardProjectionInput } from "./month-overview";
import type { InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import { forecastInstallmentResponsibilities } from "./installment-forecast-responsibility";

export type PersonalCardProjection = {
  cardId: string; amountCents: bigint; thirdPartyCents: bigint;
  invoiceId: string | null; needsReview: boolean;
  /** Planning-only inheritance; it is not a canonical responsibility on the bank purchase. */
  forecastThirdPartyCents?: bigint;
};

/** A decision on an explicitly linked purchase also wins over its installment forecast. */
export function personalInstallmentCommitments(workspace: InstallmentWorkspace | null, purchases: readonly PurchaseView[],
  registry: RegisteredCardProjectionInput, month: string): { cardId: string; amountCents: bigint; needsReview: boolean }[] {
  if (!workspace) return [];
  if (workspace.responsibilityRows === undefined) return workspace.totals.filter(row => row.month === month);
  const totals = new Map<string, { cardId: string; amountCents: bigint; needsReview: boolean }>();
  for (const row of workspace.responsibilityRows) {
    if (row.month !== month || row.reference) continue;
    const forecast = workspace.forecasts.find(forecast => forecast.planId === row.planId && forecast.number === row.number && forecast.month === month);
    const card = registry.cards.find(card => card.id === row.cardId);
    const matches = forecast?.observedPurchaseId == null || card?.sourceId == null ? [] : purchases.filter(purchase => purchase.origin === "api"
      && purchase.cardId === row.cardId && purchase.sourceId === card.sourceId && purchase.accountId === card.accountId
      && purchase.id === forecast.observedPurchaseId);
    const purchase = matches.length === 1 ? matches[0] : undefined;
    const responsibility = purchase?.responsibility;
    const mismatch = matches.length > 1 || purchase !== undefined && (purchase.bankObservation?.month !== month
      || purchase.installmentNumber !== row.number || purchase.totalInstallments !== row.totalInstallments);
    const personal = responsibility?.personalCents ?? row.personalCents;
    const needsReview = row.needsReview || mismatch || responsibility?.needsReview === true || personal === null;
    const total = totals.get(row.cardId) ?? { cardId: row.cardId, amountCents: 0n, needsReview: false };
    total.amountCents += personal ?? row.grossCents;
    total.needsReview ||= needsReview;
    totals.set(row.cardId, total);
  }
  return [...totals.values()];
}

/** Subtract only decisions for exact members of the selected bank aggregate. */
export function personalCardProjections(input: {
  month: string; registry: RegisteredCardProjectionInput; sources: readonly BankSource[];
  previews: readonly StoredBankOpenPreview[]; statements: readonly StoredBankStatement[];
  purchases: readonly PurchaseView[];
  installments?: InstallmentWorkspace | null; today?: string;
}): PersonalCardProjection[] {
  const result: PersonalCardProjection[] = [];
  for (const card of input.registry.cards) {
    if (card.sourceId === null || card.accountId === null) continue;
    const source = input.sources.find(row => row.id === card.sourceId);
    if (!source || source.lastError !== null || source.lastSuccessfulSync === null || source.lastCompletedVersion < 1) continue;
    const previews = input.previews.filter(row => row.sourceId === card.sourceId && row.accountId === card.accountId
      && row.periodKey === input.month && row.resolvedBillId === null && row.observedVersion === source.lastCompletedVersion);
    const statements = input.statements.filter(row => row.sourceId === card.sourceId && row.accountId === card.accountId
      && row.dueDate.slice(0, 7) === input.month && row.observedVersion === source.lastCompletedVersion);
    // An unresolved preview and closed bill cannot be combined or selected by name.
    if (previews.length + statements.length !== 1) continue;
    let gross: bigint; let invoiceId: string | null = null; let members: PurchaseView[]; let aggregateNeedsReview = false;
    let checkedBelowRaw = false; const withdrawn = new Set<string>();
    if (previews.length === 1) {
      const preview = previews[0]!;
      const checked = preview.check?.current === true;
      gross = checked ? preview.check!.totalCents : preview.totalCents;
      const ids = new Set(checked ? preview.receivedTransactionIds ?? preview.transactionIds : preview.transactionIds);
      aggregateNeedsReview = !checked && preview.cancelledAdjustmentNeedsReview === true;
      if (checked) {
        checkedBelowRaw = gross < (preview.originalTotalCents ?? preview.totalCents);
        for (const id of preview.receivedTransactionIds ?? preview.transactionIds) if (!preview.transactionIds.includes(id)) withdrawn.add(id);
      }
      members = input.purchases.filter(purchase => ids.has(purchase.id));
    } else {
      const statement = statements[0]!;
      if (statement.currency !== "BRL") continue;
      const invoices = input.registry.invoices.filter(row => row.cardId === card.id && row.month === input.month
        && row.apiBillId === statement.billId && row.amountCents === statement.totalCents && !row.needsReview && row.current);
      if (invoices.length !== 1) continue;
      invoiceId = invoices[0]!.id; gross = statement.totalCents;
      members = input.purchases.filter(purchase => purchase.bankObservation?.billId === statement.billId);
    }
    members = members.filter(purchase => purchase.origin === "api" && purchase.cardId === card.id
      && purchase.sourceId === card.sourceId && purchase.accountId === card.accountId);
    const forecasts = previews.length === 1 && input.installments && input.today
      ? forecastInstallmentResponsibilities({ workspace: input.installments, purchases: input.purchases, members, month: input.month, today: input.today })
      : new Map<string, never>();
    let thirdPartyCents = 0n; let forecastThirdPartyCents = 0n; let needsReview = aggregateNeedsReview;
    const seen = new Set<string>();
    for (const purchase of members) {
      if (seen.has(purchase.id)) { needsReview = true; continue; }
      seen.add(purchase.id);
      const responsibility = purchase.responsibility;
      if (responsibility?.needsReview) { needsReview = true; continue; }
      const forecast = forecasts.get(purchase.id);
      if (forecast?.needsReview) { needsReview = true; continue; }
      const thirdParty = responsibility?.thirdPartyCents || forecast?.thirdPartyCents || 0n;
      if (thirdParty === 0n) continue;
      // A lower checked total may already exclude this purchase. A total alone cannot prove its membership.
      if (checkedBelowRaw || withdrawn.has(purchase.id)) { needsReview = true; continue; }
      const bank = purchase.bankObservation;
      if (!bank?.current || bank.currency !== "BRL" || bank.kind !== "purchase"
        || bank.month !== input.month || bank.amountCents === null || thirdParty < 0n
        || thirdParty > bank.amountCents) { needsReview = true; continue; }
      thirdPartyCents += thirdParty;
      forecastThirdPartyCents += forecast?.thirdPartyCents ?? 0n;
    }
    if (thirdPartyCents > 0n && (gross < 0n || thirdPartyCents > gross)) needsReview = true;
    result.push({ cardId: card.id, amountCents: needsReview ? gross : gross - thirdPartyCents,
      thirdPartyCents: needsReview ? 0n : thirdPartyCents, invoiceId, needsReview,
      ...(!needsReview && forecastThirdPartyCents > 0n ? { forecastThirdPartyCents } : {}) });
  }
  return result;
}
