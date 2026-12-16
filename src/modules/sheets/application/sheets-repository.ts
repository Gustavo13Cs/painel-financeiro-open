import type { OwnerContext } from "@/shared/auth/owner-context";
import type { SheetExtraInput, SheetExtraReceipt } from "../domain/sheet-extra";
export type { SheetExtraInput, SheetExtraReceipt } from "../domain/sheet-extra";

export type SheetSource = {
  id: string;
  spreadsheetId: string;
  year: number;
  sheetId: number;
  tabTitle: string;
  label: string;
  lastSuccessfulSync: Date | null;
  lastAttempt: Date | null;
  lastError: string | null;
};

export type EnsureSheetSourceInput = Pick<
  SheetSource,
  "spreadsheetId" | "year" | "sheetId" | "tabTitle" | "label"
>;

export type SheetStoredCell = {
  sourceId: string;
  month: string;
  key: string;
  label: string;
  kind: "income" | "expense";
  categoryId: string;
  cell: string;
  amountCents: bigint;
  baseCents: bigint;
  remoteCents: bigint;
  projectionBaselineCents?: bigint | null;
  projectionWrittenCents?: bigint | null;
  writable: boolean;
  state: "synced" | "pending" | "conflict";
  revision: number;
};

export type ReplaceSheetMonthCell = Omit<
  SheetStoredCell,
  "sourceId" | "month" | "revision"
>;

export type SheetGrant = { refreshTokenCipher: string; scope: string };
export type Fence = { sourceId: string; version: number };

export interface SheetsRepository {
  ensureSource(context: OwnerContext, input: EnsureSheetSourceInput): Promise<SheetSource>;
  listSources(context: OwnerContext): Promise<SheetSource[]>;
  getSource(context: OwnerContext, id: string): Promise<SheetSource | null>;
  getGrant(context: OwnerContext): Promise<SheetGrant | null>;
  beginGrantIntent(context: OwnerContext, tokenHash: string, expiresAt: Date): Promise<void>;
  saveGrant(context: OwnerContext, grant: SheetGrant, intentHash: string): Promise<void>;
  deleteGrant(context: OwnerContext): Promise<void>;
  listCells(context: OwnerContext, sourceId: string, month?: string): Promise<SheetStoredCell[]>;
  acquire(context: OwnerContext, sourceId: string): Promise<Fence>;
  renew(context: OwnerContext, fence: Fence): Promise<void>;
  finish(context: OwnerContext, fence: Fence, errorCode?: string): Promise<void>;
  release(context: OwnerContext, fence: Fence): Promise<void>;
  queueExtra(context: OwnerContext, fence: Fence, input: SheetExtraInput): Promise<SheetExtraReceipt>;
  replaceMonth(
    context: OwnerContext,
    fence: Fence,
    month: string,
    cells: ReplaceSheetMonthCell[],
    expectedEmpty: boolean,
  ): Promise<void>;
  saveCell(
    context: OwnerContext,
    fence: Fence,
    cell: SheetStoredCell,
    expectedRevision: number,
  ): Promise<void>;
}
