import type { OwnerContext } from "@/shared/auth/owner-context";
import type { BankStatement } from "../domain/bank-statement";
import type { BankOpenPreview, BankSnapshot } from "../domain/bank-open-preview";
import type { CancelledPreviewAdjustment } from "../domain/cancelled-preview";
import type { PreviewCheck } from "../domain/preview-check";

export type { BankStatement } from "../domain/bank-statement";
export type { BankPurchase } from "../domain/bank-purchase";
export type { BankOpenPreview, BankSnapshot, BankTransactionBillLink } from "../domain/bank-open-preview";

export type BankSource = {
  id: string;
  institution: "nubank" | "mercado-pago";
  itemId: string;
  lastSuccessfulSync: Date | null;
  lastAttempt: Date | null;
  lastError: string | null;
  lastCompletedVersion: number;
};

export type EnsureBankSourceInput = Pick<BankSource, "institution" | "itemId">;
export type StoredBankStatement = BankStatement & {
  sourceId: string;
  observedAt: Date;
  observedVersion: number;
};
export type StoredBankOpenPreview = BankOpenPreview & CancelledPreviewAdjustment & {
  sourceId: string;
  observedAt: Date;
  observedVersion: number;
  resolvedBillId: string | null;
  expectedClosingDate: string | null;
  receivedTransactionIds?: string[];
  checkFingerprint?: string;
  check?: PreviewCheck;
};
export type SetPreviewCheck = { sourceId: string; accountId: string; periodKey: string; totalCents: bigint;
  checkedOn: string; expectedFingerprint: string; expectedVersion: number; revision: number };
export interface BankPreviewChecksRepository {
  setPreviewCheck(context: OwnerContext, input: SetPreviewCheck): Promise<void>;
  removePreviewCheck(context: OwnerContext, input: Pick<SetPreviewCheck, "sourceId" | "accountId" | "periodKey" | "revision">): Promise<void>;
}
export type BankFence = { sourceId: string; version: number };

export interface BankRepository {
  ensureSource(context: OwnerContext, input: EnsureBankSourceInput): Promise<BankSource>;
  listSources(context: OwnerContext): Promise<BankSource[]>;
  getSource(context: OwnerContext, id: string): Promise<BankSource | null>;
  listStatements(context: OwnerContext, sourceId: string, month?: string): Promise<StoredBankStatement[]>;
  listOpenPreviews(context: OwnerContext, sourceId: string, month?: string): Promise<StoredBankOpenPreview[]>;
  setExpectedClosingDate(context: OwnerContext, sourceId: string, accountId: string, periodKey: string, date: string | null): Promise<void>;
  acquire(context: OwnerContext, sourceId: string): Promise<BankFence>;
  renew(context: OwnerContext, fence: BankFence): Promise<void>;
  finishFailure(context: OwnerContext, fence: BankFence, errorCode: string): Promise<void>;
  complete(context: OwnerContext, fence: BankFence, snapshot: BankStatement[] | BankSnapshot): Promise<void>;
}
