import "server-only";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import type { StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";
import type { RegisteredCardProjectionInput } from "@/modules/overview/domain/month-overview";
import { personalSpendingAmount } from "@/modules/purchases/domain/purchase-responsibility";
import type { InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import { forecastInstallmentResponsibilities } from "@/modules/overview/domain/installment-forecast-responsibility";

/** Only exact preview members can prove which subscription forecasts are still missing. */
export function subscriptionPreviewComposition(month: string, cards: RegisteredCardProjectionInput["cards"], previews: readonly StoredBankOpenPreview[], purchases: readonly PurchaseView[],
  planning: { installments: InstallmentWorkspace | null; today: string }) {
  return cards.flatMap(card => {
    const matches = previews.filter(preview => preview.sourceId === card.sourceId && preview.accountId === card.accountId && preview.periodKey === month && preview.resolvedBillId === null);
    if (matches.length !== 1) return [];
    const preview = matches[0]!;
    const ids = [...new Set(preview.transactionIds)];
    const members = purchases.filter(purchase => ids.includes(purchase.id) && purchase.sourceId === card.sourceId
      && purchase.accountId === card.accountId && purchase.cardId === card.id);
    const forecasts = planning.installments ? forecastInstallmentResponsibilities({ workspace: planning.installments,
      purchases, members, month, today: planning.today }) : new Map<string, never>();
    let personalCents = 0n, complete = true;
    for (const id of ids) {
      const rows = purchases.filter(purchase => purchase.id === id && purchase.sourceId === card.sourceId && purchase.accountId === card.accountId && purchase.cardId === card.id);
      const row = rows.length === 1 ? rows[0] : undefined;
      if (!row || !row.bankObservation?.current || row.bankObservation.month !== month || row.bankObservation.currency !== "BRL" || row.bankObservation.kind === "unknown"
        || row.amountCents !== row.bankObservation.amountCents || row.month !== row.bankObservation.month || row.kind !== row.bankObservation.kind) { complete = false; continue; }
      if (row.kind === "payment") continue;
      const amount = personalSpendingAmount(row);
      const forecast = forecasts.get(id);
      if (amount === null || forecast?.needsReview) complete = false;
      // Reuse the exact-series planning division used by the card projection.
      // Otherwise an inherited third-party installment becomes personal again
      // when an expected subscription raises the detailed floor.
      else personalCents += amount - (forecast?.thirdPartyCents ?? 0n);
    }
    return [{ cardId: card.id, personalCents, complete }];
  });
}
