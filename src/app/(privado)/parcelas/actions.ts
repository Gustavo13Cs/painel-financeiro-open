"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getInstallmentsRepository } from "@/server/installments-composition";
import type { InstallmentsRepository } from "@/modules/installments/application/installments-repository";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import { deliverResponsibilityToSheets } from "@/server/responsibility-sheet-delivery";
import type { ActionState } from "../actions";

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const uuid = (form: FormData, key: string) => z.uuid().parse(form.get(key));
const revision = (form: FormData) => z.coerce.number().int().positive().parse(form.get("revision"));
function fields(form: FormData) {
  return { cardId: uuid(form, "cardId"), description: text(form, "description"), categoryId: text(form, "categoryId"),
    anchorMonth: text(form, "anchorMonth"), anchorNumber: z.coerce.number().int().min(1).max(1000).parse(form.get("anchorNumber")),
    totalInstallments: z.coerce.number().int().min(1).max(1000).parse(form.get("totalInstallments")), installmentCents: parseMoney(text(form, "amount")) };
}
async function command(form: FormData, message: string, run: (repository: InstallmentsRepository, owner: OwnerContext) => Promise<unknown>): Promise<ActionState> {
  const owner = await requireOwnerContext();
  try {
    const saved=await run(await getInstallmentsRepository(owner), owner);
    const createdId=typeof saved==="object"&&saved!==null&&"id"in saved&&typeof saved.id==="string"?saved.id:undefined;
    const planId=text(form,"id")||createdId;
    const pending=planId?await deliverResponsibilityToSheets(owner,undefined,planId):false;
    for (const path of ["/parcelas", "/compras", "/cartoes", "/faturas", "/painel", "/analises", "/planejamento"]) revalidatePath(path);
    return { status: "success", message:pending?`${message} Salvo no painel; envio à planilha pendente.`:message };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira os campos do parcelamento." : "Não foi possível salvar agora. Tente novamente.",
    values: Object.fromEntries(Array.from(form.entries()).filter(([key, value]) => !key.startsWith("$ACTION") && typeof value === "string") as [string, string][]) };
  }
}
export async function createInstallmentAction(_state: ActionState, form: FormData) {
  return command(form, "Parcelamento confirmado. As próximas parcelas foram projetadas sem criar outra compra.", (repository, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("installment_confirmation", "Confirme que os dados representam uma única compra parcelada.");
    return repository.create(owner, { ...fields(form), operationKey: uuid(form, "operationKey"), confirmed: true,
      observation: text(form, "sourceId") ? { sourceId: uuid(form, "sourceId"), accountId: uuid(form, "accountId"), transactionId: uuid(form, "transactionId") } : null,
      manualPurchaseId: text(form, "manualPurchaseId") ? uuid(form, "manualPurchaseId") : null });
  });
}
export async function dismissInstallmentAction(_state: ActionState, form: FormData) {
  return command(form, "Compra retirada das previsões. Os lançamentos e o histórico foram preservados.", (repository, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("installment_confirmation", "Confirme que esta compra foi cancelada ou estornada e deve sair das previsões.");
    return repository.create(owner, { ...fields(form), operationKey: uuid(form, "operationKey"), confirmed: true, active: false,
      observation: { sourceId: uuid(form, "sourceId"), accountId: uuid(form, "accountId"), transactionId: uuid(form, "transactionId") } });
  });
}
export async function updateInstallmentAction(_state: ActionState, form: FormData) {
  return command(form, "Plano atualizado. O ajuste manual tem prioridade nas próximas sincronizações.", (repository, owner) => repository.update(owner, { ...fields(form), id: uuid(form, "id"), revision: revision(form) }));
}
export async function setInstallmentResponsibilityAction(_state: ActionState, form: FormData) {
  return command(form, "Responsabilidade atualizada. A parte pessoal pode ajustar o orçamento; o total bruto do cartão foi preservado e nenhum recebimento foi registrado.", (repository, owner) => {
    const removing = z.enum(["save", "remove"]).parse(form.get("intent")) === "remove";
    return repository.setResponsibility(owner, { id: uuid(form, "id"), revision: revision(form),
      responsibility: removing ? null : { label: text(form, "responsibleLabel"), amountCents: parseMoney(text(form, "thirdPartyAmount")) } });
  });
}
export async function activateInstallmentAction(_state: ActionState, form: FormData) {
  return command(form, "Situação do plano atualizada. Os lançamentos já observados foram preservados.", (repository, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("installment_confirmation", "Confirme a mudança nas previsões deste parcelamento.");
    const active = z.enum(["true", "false"]).parse(form.get("active")) === "true";
    return repository.setActive(owner, {
      id: uuid(form, "id"), revision: revision(form), active, cancelled: !active,
    });
  });
}
export async function linkInstallmentAction(_state: ActionState, form: FormData) {
  return command(form, "Lançamento associado à parcela. A observação substitui sua estimativa, sem somar novamente.", (repository, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("installment_confirmation", "Confirme que o lançamento pertence a esta compra parcelada.");
    const [sourceId, accountId, transactionId, number] = text(form, "observation").split("/");
    return repository.linkObservation(owner, { id: uuid(form, "id"), revision: revision(form), sourceId: z.uuid().parse(sourceId), accountId: z.uuid().parse(accountId),
      transactionId: z.uuid().parse(transactionId), installmentNumber: z.coerce.number().int().min(1).max(1000).parse(number), confirmed: true });
  });
}
