"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { ensureBankSources, getBankRepository } from "@/server/bank-composition";
import { ensureSheetSources } from "@/server/sheets-composition";
import { syncOverviewToSheets } from "@/server/overview-composition";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { parseMoney } from "@/shared/money/money";

export type PreviewCheckState = { status: "idle" | "success" | "error"; message: string; values?: Record<string, string> };

export async function savePreviewCheckAction(_previous: PreviewCheckState, form: FormData): Promise<PreviewCheckState> {
  const owner = await requireOwnerContext();
  const values = Object.fromEntries(["sourceId", "accountId", "periodKey", "expectedVersion", "expectedFingerprint", "revision", "total", "checkedOn", "confirmed", "intent"]
    .map(key => [key, String(form.get(key) ?? "")]));
  try {
    const common = z.object({ sourceId: z.uuid(), accountId: z.uuid(), periodKey: z.string(),
      revision: z.coerce.number().int().nonnegative().max(2_147_483_646), intent: z.enum(["save", "remove"]) }).parse(values);
    const periodKey = parseYearMonth(common.periodKey);
    const source = (await ensureBankSources(owner)).find(candidate => candidate.id === common.sourceId);
    if (!source) throw new DomainError("bank_source_missing", "Esta conexão não está autorizada neste painel.");
    const repository = getBankRepository();
    if (common.intent === "remove") {
      if (common.revision < 1) throw new DomainError("bank_preview_check_invalid", "Atualize a página antes de remover a conferência.");
      await repository.removePreviewCheck(owner, { sourceId: common.sourceId, accountId: common.accountId, periodKey, revision: common.revision });
    } else {
      const checked = z.object({ expectedVersion: z.coerce.number().int().positive().max(2_147_483_647),
        expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/u), total: z.string().max(32), checkedOn: z.string(), confirmed: z.literal("on") }).parse(values);
      const totalCents = parseMoney(checked.total), checkedOn = parseLocalDate(checked.checkedOn);
      if (totalCents < 0n || checkedOn > todayInSaoPaulo()) {
        throw new DomainError("bank_preview_check_invalid", "Informe um total sem sinal negativo e uma data de conferência até hoje.");
      }
      if (source.lastError !== null || source.lastSuccessfulSync === null) {
        throw new DomainError("bank_preview_check_stale", "Consulte a conexão antes de conferir o total no aplicativo.");
      }
      await repository.setPreviewCheck(owner, { sourceId: common.sourceId, accountId: common.accountId, periodKey,
        revision: common.revision, totalCents, checkedOn, expectedVersion: checked.expectedVersion, expectedFingerprint: checked.expectedFingerprint });
    }
    let deferred = false;
    let written = 0;
    try {
      const sheet = (await ensureSheetSources(owner)).find(candidate => String(candidate.year) === periodKey.slice(0, 4));
      if (!sheet) deferred = true;
      else {
        const result = await syncOverviewToSheets(owner, sheet.id, todayInSaoPaulo(), periodKey);
        deferred = result.deferred.length > 0;
        written = result.written;
      }
    } catch { deferred = true; }
    const saved = common.intent === "remove" ? "Conferência removida" : "Total conferido salvo";
    const delivery = deferred ? "A projeção na planilha aguarda envio ou conferência em Planejamento."
      : written > 0 ? "A projeção também foi atualizada na planilha." : "Os dados recebidos da conexão foram preservados.";
    return { status: "success", message: `${saved}. ${delivery} Nenhuma compra ou pagamento foi registrado.` };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira o valor, a data e a confirmação do aplicativo. Se a prévia mudou, atualize a página."
      : "Não foi possível salvar a conferência agora. Atualize a página e tente novamente.", values };
  } finally {
    for (const path of ["/faturas", "/painel", "/contas", "/cartoes", "/planejamento", "/compras", "/analises", "/parcelas"]) revalidatePath(path);
  }
}
