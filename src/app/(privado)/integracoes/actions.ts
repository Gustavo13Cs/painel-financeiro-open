"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { readAuthConfig } from "@/server/auth/config";
import { createSheetsIntent, hashSheetsIntent, SHEETS_INTENT_COOKIE } from "@/server/auth/google-consent-intent";
import { configuredSheetSources } from "@/modules/sheets/application/source-config";
import { getSheetSyncService, getSheetsRepository, sheetsEncryptionReady } from "@/server/sheets-composition";
import { DomainError } from "@/shared/domain/domain-error";
import { parseMoney } from "@/shared/money/money";
import { syncPlanningBillsForSource } from "@/server/planning-bills-composition";
import { getPlanningBillsRepository } from "@/server/planning-bills-composition";
import { syncOverviewToSheets } from "@/server/overview-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";

export type SheetsActionState = { status: "idle" | "success" | "error"; message: string };
const id = z.uuid();
const revision = z.coerce.number().int().positive();

export async function prepareGoogleConnection() {
  const owner = await requireOwnerContext();
  const config = readAuthConfig();
  if (!config || !sheetsEncryptionReady()) throw new Error("Configure a chave de integração no servidor.");
  if (configuredSheetSources().length === 0) throw new Error("Configure as fontes antes de autorizar.");
  const intent = createSheetsIntent(owner.ownerId, config.secret);
  await getSheetsRepository().beginGrantIntent(owner, hashSheetsIntent(intent), new Date(Date.now() + 600_000));
  (await cookies()).set(SHEETS_INTENT_COOKIE, intent, {
    httpOnly: true, sameSite: "lax", secure: process.env.NEXTAUTH_URL?.startsWith("https:"), path: "/", maxAge: 600,
  });
}

export async function disconnectSheetsAction(): Promise<void> {
  const owner = await requireOwnerContext();
  await getSheetsRepository().deleteGrant(owner);
  (await cookies()).delete(SHEETS_INTENT_COOKIE);
  revalidatePath("/integracoes");
  revalidatePath("/planejamento");
}

export async function syncSheetsAction(_previous: SheetsActionState, data: FormData): Promise<SheetsActionState> {
  const owner = await requireOwnerContext();
  try {
    const sourceId=id.parse(data.get("sourceId"));
    await getSheetSyncService().sync(owner, sourceId);
    await syncPlanningBillsForSource(owner,sourceId);
    const delivery = await syncOverviewToSheets(owner, sourceId, todayInSaoPaulo());
    return delivery.deferred.length > 0
      ? { status: "error", message: "Consulta concluída, mas há ajustes do painel aguardando envio ou conferência. Revise a cobertura dos cartões e os conflitos no planejamento antes de sincronizar novamente." }
      : { status: "success", message: "Consulta e envio dos ajustes concluídos. Confira os valores no planejamento." };
  } catch (error) { return safeFailure(error); }
  finally { refresh(); }
}

export async function activateSheetMonthAction(_previous: SheetsActionState, data: FormData): Promise<SheetsActionState> {
  const owner = await requireOwnerContext();
  try {
    await getSheetSyncService().activate(owner, id.parse(data.get("sourceId")), z.string().regex(/^\d{4}-\d{2}$/).parse(data.get("month")),
      z.string().regex(/^[a-f0-9]{64}$/).parse(data.get("fingerprint")));
    return { status: "success", message: "Mês ativado. Os valores passam a ser sincronizados automaticamente." };
  } catch (error) { return safeFailure(error); }
  finally { refresh(); }
}

export async function editSheetCellAction(_previous: SheetsActionState, data: FormData): Promise<SheetsActionState> {
  const owner = await requireOwnerContext();
  try {
    const input = { sourceId: id.parse(data.get("sourceId")), month: z.string().regex(/^\d{4}-\d{2}$/).parse(data.get("month")),
      key: z.string().min(1).max(30).parse(data.get("key")), revision: revision.parse(data.get("revision")) };
    if (data.get("choice") === "remote") {
      await getSheetSyncService().useRemote(owner, { ...input, remoteCents: BigInt(z.string().regex(/^\d{1,19}$/).parse(data.get("remoteCents"))) });
    } else {
      await getSheetSyncService().edit(owner, { ...input, amountCents: parseMoney(z.string().max(30).parse(data.get("amount"))),
        ...(data.get("choice") === "local" ? { overwriteRemoteCents: BigInt(z.string().regex(/^\d{1,19}$/).parse(data.get("remoteCents"))) } : {}),
      });
    }
    await syncPlanningBillsForSource(owner,input.sourceId);
    return { status: "success", message: "Valor conferido e sincronizado." };
  } catch (error) { return safeFailure(error); }
  finally { refresh(); }
}

export async function registerPlanningBillsAction(_previous: SheetsActionState, data: FormData): Promise<SheetsActionState> {
  const owner = await requireOwnerContext();
  try {
    const sourceId = id.parse(data.get("sourceId"));
    const dueDay = z.coerce.number().int().min(1).max(28).parse(data.get("dueDay"));
    const cells = await getSheetsRepository().listCells(owner, sourceId);
    const months = [...new Set(cells.map(cell => cell.month).filter(month => month >= "2027-01"))].sort();
    if (months.length === 0) {
      throw new DomainError("planning_bill_invalid", "Ative ao menos um mês de 2027 ou posterior antes de gerar as contas mensais.");
    }
    await (await getPlanningBillsRepository(owner)).register(owner, { sourceId, months, dueDay });
    return { status: "success", message: "Contas mensais da planilha geradas e conferidas sem duplicidade." };
  } catch (error) { return safeFailure(error); }
  finally { refresh(); }
}

function refresh() { revalidatePath("/integracoes"); revalidatePath("/planejamento"); revalidatePath("/painel"); revalidatePath("/contas"); }

function safeFailure(error: unknown): SheetsActionState {
  if (error instanceof DomainError) return { status: "error", message: error.message };
  if (error instanceof z.ZodError) return { status: "error", message: "Confira os campos e tente novamente." };
  console.error("[sheets] SHEETS_COMMAND_FAILED");
  return { status: "error", message: "Não foi possível concluir. Seus valores locais foram preservados. Tente sincronizar novamente." };
}
