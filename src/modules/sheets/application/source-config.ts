import "server-only";

import { z } from "zod";
import { DomainError } from "@/shared/domain/domain-error";

const sourceSchema = z.object({
  spreadsheetId: z.string().regex(/^[a-zA-Z0-9_-]{20,160}$/),
  year: z.number().int().min(2000).max(2100),
  sheetId: z.number().int().nonnegative(),
  tabTitle: z.literal("Gastos Mensais"),
  label: z.string().trim().min(1).max(100),
}).strict();

export const MAX_SHEET_SOURCES = 10;

export function configuredSheetSources(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (!env.GOOGLE_SHEETS_SOURCES_JSON) return [];
  try {
    const sources = z.array(sourceSchema).min(1).max(MAX_SHEET_SOURCES).parse(JSON.parse(env.GOOGLE_SHEETS_SOURCES_JSON));
    if (new Set(sources.map((source) => source.year)).size !== sources.length
      || new Set(sources.map((source) => source.spreadsheetId)).size !== sources.length) throw new Error();
    return sources;
  } catch {
    throw new DomainError("sheets_config_invalid", "Confira a configuração privada das planilhas anuais.");
  }
}
