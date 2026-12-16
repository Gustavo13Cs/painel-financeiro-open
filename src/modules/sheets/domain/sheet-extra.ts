import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_SHEET_WRITE_CENTS } from "./sheet-plan";

export type SheetExtraInput = {
  sourceId: string;
  month: string;
  description: string;
  amountCents: bigint;
  idempotencyKey: string;
};

export type SheetExtraReceipt = SheetExtraInput & {
  id: string;
  targetCents: bigint;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateSheetExtra(input: SheetExtraInput): SheetExtraInput {
  if (typeof input.sourceId !== "string" || !uuid.test(input.sourceId)
    || typeof input.idempotencyKey !== "string" || !uuid.test(input.idempotencyKey)
    || typeof input.description !== "string" || input.description.trim().length === 0
    || input.description.trim().length > 160 || /[\u0000-\u001f\u007f]/u.test(input.description)
    || typeof input.amountCents !== "bigint" || input.amountCents <= 0n
    || input.amountCents > MAX_SHEET_WRITE_CENTS) {
    throw new DomainError("sheet_extra_invalid", "Informe uma descrição e um valor positivo dentro da precisão aceita pelo Google Sheets.");
  }
  const month = parseYearMonth(input.month);
  if (Number(month.slice(0, 4)) < 2027) {
    throw new DomainError("sheet_extra_month_readonly", "Entradas extras estão disponíveis a partir de 2027.");
  }
  return { ...input, sourceId: input.sourceId.toLowerCase(), idempotencyKey: input.idempotencyKey.toLowerCase(),
    description: input.description.trim(), month };
}
