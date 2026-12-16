import type { BankOpenPreview } from "./bank-open-preview";
import { observedAmount, reportedDecimalSign, sumObservedAmounts } from "./bank-statement";

export type CancelledPreviewReference = {
  sourceId: string; accountId: string; transactionId: string; observedVersion: number;
  reportedAmount: string | null; amountCents: bigint | null; currency: string; kind: string;
};

export type CancelledPreviewAdjustment = {
  excludedCancelledCount?: number;
  originalTotalCents?: bigint;
  originalReportedTotal?: string;
  cancelledAdjustmentNeedsReview?: boolean;
};

/** A read-only owner adjustment to the available partial, never an edit to a bank observation or official Bill. */
export function excludeCancelledPreviewReferences<T extends BankOpenPreview & { sourceId: string; observedVersion: number; resolvedBillId: string | null }>(
  preview: T, cancelled: readonly CancelledPreviewReference[], observations: readonly CancelledPreviewReference[],
): T & CancelledPreviewAdjustment {
  if (preview.resolvedBillId !== null) return preview;
  const included = new Set(preview.transactionIds);
  const references = new Map<string, CancelledPreviewReference>();
  for (const reference of cancelled) {
    if (reference.sourceId === preview.sourceId && reference.accountId === preview.accountId && included.has(reference.transactionId)) {
      references.set(reference.transactionId, reference);
    }
  }
  if (references.size === 0) return preview;
  const excluded = new Set<string>();
  const amounts = [preview.reportedTotal];
  try {
    const original = observedAmount(preview.reportedTotal);
    if (original.totalCents !== preview.totalCents || original.roundedToCents !== preview.roundedToCents) {
      return { ...preview, cancelledAdjustmentNeedsReview: true };
    }
    const members = new Map(observations.filter(row => row.sourceId === preview.sourceId && row.accountId === preview.accountId
      && row.observedVersion === preview.observedVersion && included.has(row.transactionId)).map(row => [row.transactionId, row]));
    const memberAmounts: string[] = [];
    for (const transactionId of included) {
      const member = members.get(transactionId);
      if (!member || member.currency !== "BRL" || member.kind !== "purchase" || member.reportedAmount === null
        || member.amountCents === null || reportedDecimalSign(member.reportedAmount) < 0
        || observedAmount(member.reportedAmount).totalCents !== member.amountCents) {
        return { ...preview, cancelledAdjustmentNeedsReview: true };
      }
      memberAmounts.push(member.reportedAmount);
    }
    // A credit may already offset the purchase. Without group identity, even an unrelated credit requires review.
    if (sumObservedAmounts(memberAmounts).reportedTotal !== sumObservedAmounts([preview.reportedTotal]).reportedTotal) {
      return { ...preview, cancelledAdjustmentNeedsReview: true };
    }
    for (const reference of references.values()) {
      if (reference.observedVersion !== preview.observedVersion || reference.currency !== "BRL" || reference.kind !== "purchase"
        || reference.reportedAmount === null || reference.amountCents === null || reportedDecimalSign(reference.reportedAmount) <= 0
        || observedAmount(reference.reportedAmount).totalCents !== reference.amountCents
        || reference.reportedAmount !== members.get(reference.transactionId)?.reportedAmount) {
        return { ...preview, cancelledAdjustmentNeedsReview: true };
      }
      excluded.add(reference.transactionId);
      amounts.push(`-${reference.reportedAmount}`);
    }
    return { ...preview, ...sumObservedAmounts(amounts), transactionIds: preview.transactionIds.filter(id => !excluded.has(id)),
      excludedCancelledCount: excluded.size, originalTotalCents: preview.totalCents, originalReportedTotal: preview.reportedTotal };
  } catch {
    // Missing precision or a changed snapshot cannot justify a made-up zero or a partially adjusted total.
    return { ...preview, cancelledAdjustmentNeedsReview: true };
  }
}
