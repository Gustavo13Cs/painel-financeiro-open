"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { saveProjectionSettlement } from "@/server/payment-projection-composition";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import type { ActionState } from "./actions";

const schema = z.object({
  key: z.string().min(1).max(200),
  month: z.string(),
  consideredPaid: z.enum(["true", "false"]),
  revision: z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)),
  fingerprint: z.string().min(1).max(200),
});

export async function saveProjectionSettlementAction(_previous: ActionState, form: FormData): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = Object.fromEntries(["key", "month", "revision", "fingerprint"].map(key => [key, String(form.get(key) ?? "")]));
  values.consideredPaid = form.has("consideredPaid") ? String(form.get("consideredPaid")) : "false";
  try {
    const data = schema.parse(values);
    await saveProjectionSettlement(owner, {
      key: data.key,
      month: parseYearMonth(data.month),
      consideredPaid: data.consideredPaid === "true",
      revision: data.revision,
      fingerprint: data.fingerprint,
    });
    revalidatePath("/painel");
    return {
      status: "success",
      message: data.consideredPaid === "true"
        ? "Pagamento previsto neste mês. A simulação foi atualizada; nenhum pagamento real foi registrado."
        : "Pagamento previsto para o próximo mês. A simulação foi atualizada; nenhum pagamento real foi registrado.",
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof DomainError ? error.message : error instanceof z.ZodError
        ? "Confira a seleção e atualize a página antes de salvar."
        : "Não foi possível atualizar a projeção. Tente novamente.",
      values,
    };
  }
}
