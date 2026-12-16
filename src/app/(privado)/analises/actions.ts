"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getPurchasesRepository } from "@/server/purchases-composition";
import type { PurchasesRepository } from "@/modules/purchases/application/purchases-repository";
import { CATEGORY_LABELS, EXPENSE_PLAN_KEYS } from "@/modules/purchases/domain/purchase";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { ActionState } from "../actions";

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const revision = (form: FormData) => z.coerce.number().int().nonnegative().parse(form.get("revision"));
const key = (form: FormData) => z.enum(EXPENSE_PLAN_KEYS).parse(form.get("key"));
async function command(form: FormData, success: string, run: (repo: PurchasesRepository, owner: OwnerContext) => Promise<unknown>): Promise<ActionState> {
  const owner = await requireOwnerContext();
  try {
    await run(await getPurchasesRepository(owner), owner);
    for (const path of ["/compras", "/analises", "/painel", "/contas"]) revalidatePath(path);
    return { status: "success", message: success };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira os campos e atualize a tela se os dados mudaram." : "Não foi possível salvar. Tente novamente em instantes.",
    values: Object.fromEntries(Array.from(form.entries()).filter(([name, value]) => !name.startsWith("$ACTION") && typeof value === "string") as [string, string][]) };
  }
}
export async function saveBudgetTargetAction(_state: ActionState, form: FormData) {
  return command(form, "Orçamento de comparação atualizado. O valor permanece separado do gasto realizado.", (repo, owner) => {
    const active = z.enum(["save", "remove"]).parse(form.get("intent")) !== "remove";
    return repo.setBudgetTarget(owner, { month: text(form, "month"), key: key(form), active,
      amountCents: active ? parseMoney(text(form, "amount")) : 0n, revision: revision(form) });
  });
}
export async function setDirectExpenseAction(_state: ActionState, form: FormData) {
  return command(form, "Conferência da conta atualizada. Pagamento e consumo continuam separados.", (repo, owner) => repo.setBillDetail(owner, {
    billId: z.uuid().parse(form.get("billId")), planKey: text(form, "planKey") || null,
    categoryId: z.enum(Object.keys(CATEGORY_LABELS) as [string, ...string[]]).parse(form.get("categoryId")),
    confirmed: form.get("confirmed") === "on", revision: revision(form),
  }));
}
export async function confirmExpenseCoverageAction(_state: ActionState, form: FormData) {
  return command(form, "Conferência da cobertura mensal atualizada.", (repo, owner) => repo.setCoverage(owner, {
    month: text(form, "month"), key: key(form), confirmed: form.get("intent") !== "remove" && form.get("confirmed") === "on",
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).parse(form.get("fingerprint")), revision: revision(form),
  }));
}
