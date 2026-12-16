"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { ensureBankSources, getBankRepository, getBankSyncService } from "@/server/bank-composition";
import { synchronizeCardObservations } from "@/server/cards-composition";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";

export type BankActionState = { status: "idle" | "success" | "error"; message: string };

const institutionNames = { nubank: "Nubank", "mercado-pago": "Mercado Pago" } as const;
const dateTime = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo",
});

export async function syncBankAction(_previous: BankActionState, data: FormData): Promise<BankActionState> {
  const owner = await requireOwnerContext();
  try {
    const target = z.union([z.uuid(), z.literal("all")]).parse(data.get("sourceId"));
    const sources = (await ensureBankSources(owner)).filter(source => target === "all" || source.id === target);
    if (!sources.length) return { status: "error", message: "Conexão indisponível. Confira a configuração em Integrações." };
    const service = getBankSyncService();
    const results = await Promise.all(sources.map(async source => {
      const name = institutionNames[source.institution];
      try {
        const result = await service.sync(owner, source.id, { force: true });
        if (result.status === "skipped") return { ok: false, message: `${name} — aguarde e tente novamente.` };
        const updated = result.sourceUpdatedAt
          ? `última atualização na Pluggy em ${dateTime.format(result.sourceUpdatedAt)}.`
          : "consulta concluída. A Pluggy não informou quando atualizou os dados.";
        const next = result.nextAutoSyncAt && result.nextAutoSyncAt.getTime() > Date.now()
          ? ` Próxima atualização prevista para ${dateTime.format(result.nextAutoSyncAt)}.` : "";
        return { ok: true, message: `${name} — ${updated}${next}` };
      } catch (error) {
        const reason = error instanceof DomainError ? error.message : "Não foi possível consultar agora. Tente novamente.";
        return { ok: false, message: `${name} — ${reason}` };
      }
    }));
    const details = results.map(result => result.message).join("\n");
    if (results.some(result => result.ok)) {
      try { await synchronizeCardObservations(owner); }
      catch {
        return { status: "error", message: `${details}\nDados recebidos, mas os totais dos cartões ainda precisam ser atualizados. Tente novamente.` };
      }
    }
    return { status: results.every(result => result.ok) ? "success" : "error",
      message: `Consulta do painel em ${dateTime.format(new Date())}.\n${details}` };
  } catch (error) {
    if (error instanceof DomainError) return { status: "error", message: error.message };
    if (error instanceof z.ZodError) return { status: "error", message: "Conexão inválida. Atualize a página e tente novamente." };
    console.error("[banks] BANK_SYNC_FAILED");
    return { status: "error", message: "Não foi possível consultar os cartões agora. Tente novamente." };
  } finally {
    for (const path of ["/faturas", "/integracoes", "/cartoes", "/contas", "/painel", "/compras", "/analises", "/parcelas"]) revalidatePath(path);
  }
}

export async function setExpectedClosingDateAction(_previous: BankActionState, data: FormData): Promise<BankActionState> {
  const owner = await requireOwnerContext();
  try {
    const sourceId = z.uuid().parse(data.get("sourceId"));
    const accountId = z.uuid().parse(data.get("accountId"));
    const periodKey = z.union([z.literal("unassigned"), z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u)]).parse(data.get("periodKey"));
    if (periodKey !== "unassigned") parseYearMonth(periodKey);
    const rawDate = z.union([z.literal(""), z.iso.date()]).parse(data.get("expectedClosingDate"));
    const date = rawDate === "" ? null : parseLocalDate(rawDate);
    await getBankRepository().setExpectedClosingDate(owner, sourceId, accountId, periodKey, date);
    return { status: "success", message: date === null ? "Previsão de fechamento removida." : "Previsão de fechamento salva." };
  } catch (error) {
    if (error instanceof DomainError) return { status: "error", message: error.message };
    if (error instanceof z.ZodError) return { status: "error", message: "Confira a data e a identificação da prévia antes de salvar." };
    console.error("[banks] EXPECTED_CLOSING_SAVE_FAILED");
    return { status: "error", message: "Não foi possível salvar a previsão agora. Tente novamente." };
  } finally { revalidatePath("/faturas"); revalidatePath("/integracoes"); }
}
