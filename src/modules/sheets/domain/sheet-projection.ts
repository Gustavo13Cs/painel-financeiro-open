export type SheetProjectionFields = {
  projectionBaselineCents?: bigint | null;
  projectionWrittenCents?: bigint | null;
};

/** An exported projection is not a new manual planning input. */
export function sheetProjectionBaseline(cell: SheetProjectionFields & {
  key: string; amountCents: bigint; state: string; writable?: boolean;
}): bigint {
  return cell.key === "cartao" && cell.state === "synced" && cell.writable !== false
    && typeof cell.projectionBaselineCents === "bigint" && cell.projectionBaselineCents >= 0n
    && typeof cell.projectionWrittenCents === "bigint" && cell.projectionWrittenCents >= 0n
    && cell.amountCents === cell.projectionWrittenCents
    ? cell.projectionBaselineCents : cell.amountCents;
}
