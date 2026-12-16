"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getSubscriptionsRepository } from "@/server/subscriptions-composition";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import { deliverResponsibilityToSheets } from "@/server/responsibility-sheet-delivery";
import type { ActionState } from "../../actions";

export async function saveSubscriptionAction(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const text = (key: string) => String(form.get(key) ?? "");
  try {
    const id = text("id") || undefined;
    const active = z.enum(["active", "paused"]).parse(text("state")) === "active";
    const thirdPartyCents = text("thirdPartyAmount").trim() ? parseMoney(text("thirdPartyAmount")) : 0n;
    await getSubscriptionsRepository().save(owner, { id, operationKey: z.uuid().parse(text("operationKey")), revision: z.coerce.number().int().nonnegative().parse(text("revision")),
      name: text("name"), merchantKeys: text("merchantKeys").split(/\r?\n/u).filter(key => key.trim()),
      terms: { fromMonth: text("fromMonth"), cardId: z.uuid().parse(text("cardId")), amountCents: parseMoney(text("amount")),
        thirdPartyLabel: thirdPartyCents > 0n ? text("thirdPartyLabel") : null, thirdPartyCents, active } });
    const pending = await deliverResponsibilityToSheets(owner, text("fromMonth"));
    for (const path of ["/cartoes", "/cartoes/assinaturas", "/painel", "/contas", "/compras", "/faturas", "/analises", "/planejamento"]) revalidatePath(path);
    return { status: "success", message: "Assinatura salva. A previsão mensal e a divisão já estão no painel." + (pending ? " O envio à planilha está pendente." : "") };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : "Não foi possível salvar. Confira os campos e tente novamente.",
      values: Object.fromEntries([...form.entries()].filter(([key, value]) => !key.startsWith("$ACTION") && typeof value === "string") as [string, string][]) };
  }
}
