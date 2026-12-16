import { createHash } from "node:crypto";
import type { BankOpenPreview } from "./bank-open-preview";

export type PreviewCheck = { totalCents: bigint; basisFingerprint: string; checkedOn: string; revision: number; active?: boolean;
  current: boolean; matchedByApi: boolean };

/** Collection timestamps are immaterial; actual membership and value identify the checked aggregate. */
export function previewCheckFingerprint(preview: Pick<BankOpenPreview, "accountId" | "periodKey" | "totalCents" | "transactionIds">): string {
  return createHash("sha256").update(JSON.stringify({ accountId: preview.accountId, period: preview.periodKey,
    total: preview.totalCents.toString(), transactions: [...preview.transactionIds].sort() })).digest("hex");
}

export function attachPreviewCheck<T extends BankOpenPreview>(preview: T,
  check: Omit<PreviewCheck, "current" | "matchedByApi"> | undefined, sourceCurrent: boolean): T & { check?: PreviewCheck; receivedTransactionIds: string[]; checkFingerprint: string } {
  const fingerprint = previewCheckFingerprint(preview);
  return { ...preview, receivedTransactionIds: [...preview.transactionIds], checkFingerprint: fingerprint,
    ...(check ? { check: { ...check, current: check.active !== false && sourceCurrent && check.basisFingerprint === fingerprint,
      matchedByApi: check.active !== false && sourceCurrent && check.totalCents === preview.totalCents } } : {}) };
}
