"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getPurchasesRepository } from "@/server/purchases-composition";
import type { PurchasesRepository, ManualPurchaseInput } from "@/modules/purchases/application/purchases-repository";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { ActionState } from "../actions";

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const uuid = (form: FormData, key: string) => z.uuid().parse(form.get(key));
const revision = (form: FormData) => z.coerce.number().int().nonnegative().parse(form.get("revision"));
const category = (value: string) => z.enum(Object.keys(CATEGORY_LABELS) as [string, ...string[]]).parse(value);
const status = z.enum(["POSTED", "PENDING"]);
const kind = z.enum(["purchase", "refund", "payment", "unknown"]);
const identifier = (form: FormData) => ({ sourceId: uuid(form, "sourceId"), accountId: uuid(form, "accountId"), transactionId: uuid(form, "id") });

async function command(form: FormData, success: string, run: (repo: PurchasesRepository, owner: OwnerContext) => Promise<unknown>): Promise<ActionState> {
  const owner = await requireOwnerContext();
  try {
    await run(await getPurchasesRepository(owner), owner);
    for (const path of ["/compras", "/analises", "/painel", "/contas"]) revalidatePath(path);
    return { status: "success", message: success };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira os campos e atualize a tela se o lançamento mudou." : "Não foi possível salvar. Tente novamente em instantes.",
    values: Object.fromEntries(Array.from(form.entries()).filter(([key, value]) => !key.startsWith("$ACTION") && typeof value === "string") as [string, string][]) };
  }
}

function manualInput(form: FormData): ManualPurchaseInput {
  return { cardId: uuid(form, "cardId"), description: text(form, "description"), amountCents: parseMoney(text(form, "amount")),
    categoryId: category(text(form, "categoryId")), purchaseDate: text(form, "purchaseDate"), month: text(form, "month"),
    status: status.parse(form.get("status")), kind: z.enum(["purchase", "refund"]).parse(form.get("kind")) };
}

export async function createPurchaseAction(_state: ActionState, form: FormData) {
  return command(form, "Compra registrada. O detalhe não é somado novamente à fatura.", (repo, owner) => repo.createManual(owner, {
    ...manualInput(form), idempotencyKey: uuid(form, "idempotencyKey"),
  }));
}
export async function editPurchaseAction(_state: ActionState, form: FormData) {
  return command(form, "Compra manual atualizada.", (repo, owner) => repo.editManual(owner, {
    ...manualInput(form), id: uuid(form, "id"), revision: revision(form),
  }));
}
export async function setPurchaseAdjustmentAction(_state: ActionState, form: FormData) {
  return command(form, "Ajustes salvos. Os campos informados têm prioridade sobre a integração.", (repo, owner) => {
    const active = z.enum(["save", "remove"]).parse(form.get("intent")) !== "remove";
    const adjustedKind = text(form, "kind");
    const amount = text(form, "amount");
    // The form accepts a magnitude. A refund is a credit; unknown directions require classification first.
    if (active && amount !== "" && adjustedKind !== "purchase" && adjustedKind !== "refund" && adjustedKind !== "payment") {
      throw new DomainError("purchase_amount_direction", "Ao ajustar o valor, informe também se é compra, estorno ou pagamento.");
    }
    return repo.setAdjustment(owner, { ...identifier(form), revision: revision(form), active,
      categoryId: active && text(form, "categoryId") ? category(text(form, "categoryId")) : null,
      amountCents: active && amount !== "" ? parseMoney(amount) * (adjustedKind === "refund" || adjustedKind === "payment" ? -1n : 1n) : null,
      month: active ? text(form, "month") || null : null,
      status: active && text(form, "status") ? status.parse(form.get("status")) : null,
      kind: active && adjustedKind ? kind.parse(adjustedKind) : null,
    });
  });
}
export async function linkManualPurchaseAction(_state: ActionState, form: FormData) {
  return command(form, "Compra conciliada. O registro manual e a integração contam uma única vez.", (repo, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("purchase_link_confirmation", "Confirme que os registros representam a mesma compra.");
    return repo.linkManual(owner, { ...identifier(form), manualId: uuid(form, "manualId"), revision: revision(form), confirmed: true });
  });
}
