"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getMonthSettingsRepository, normalizeMonthSettingDescription, syncOverviewToSheets } from "@/server/overview-composition";
import { ensureSheetSources } from "@/server/sheets-composition";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import type { ActionState } from "./actions";

export async function saveMonthSettingAction(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = Object.fromEntries(["month", "key", "amount", "revision", "intent", "description"].map(key => [key, String(form.get(key) ?? "")]));
  try {
    const data = z.object({ month: z.string(), key: z.string(), amount: z.string().max(32), description: z.string(),
      revision: z.coerce.number().int().nonnegative(), intent: z.enum(["save", "remove"]) }).parse(values);
    await getMonthSettingsRepository().save(owner, { month: data.month, key: data.key,
      amountCents: data.intent === "remove" ? 0n : parseMoney(data.amount), revision: data.revision, active: data.intent === "save",
      description: data.intent === "remove" || !form.has("description") ? undefined : normalizeMonthSettingDescription(data.description) });
    let pending = false;
    let written = 0;
    try {
      const source = (await ensureSheetSources(owner)).find(entry => String(entry.year) === data.month.slice(0, 4));
      if (!source) pending = true;
      else {
        const delivery = await syncOverviewToSheets(owner, source.id, todayInSaoPaulo(), data.month);
        pending = delivery.deferred.length > 0;
        written = delivery.written;
      }
    } catch { pending = true; }
    revalidatePath("/painel"); revalidatePath("/contas"); revalidatePath("/planejamento");
    const message = pending
      ? `${data.intent === "remove" ? "Ajuste removido" : "Ajuste salvo"} no painel. Há valores aguardando envio ou conferência na planilha; abra Planejamento para revisar e sincronizar.`
      : data.intent === "remove" ? "Ajuste removido. O painel volta a seguir as fontes disponíveis."
      : written > 0 ? "Valor salvo no painel e atualizado na planilha."
      : "Valor salvo com prioridade manual; já coincide com a última consulta da planilha.";
    return { status: "success", message };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira o valor e atualize a página antes de salvar." : "Não foi possível salvar o ajuste. Tente novamente.", values };
  }
}
