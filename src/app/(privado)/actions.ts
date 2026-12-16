"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getFinanceServices } from "@/server/composition";
import { deliverSalaryUpdates, ensureSheetSources, getSheetsRepository, getSheetSyncService, salarySourceIds } from "@/server/sheets-composition";
import { parseMoney } from "@/shared/money/money";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { BILL_CATEGORY_IDS, BILL_PLAN_KEYS, type BillPlanKey } from "@/modules/bills/application/bills-service";
import { billRepetitionDates, type BillRepetition } from "@/modules/bills/domain/bill-repetition";

export type ActionState = {
  status: "idle" | "success" | "error";
  message: string;
  values?: Record<string, string>;
};

export type DirectPurchaseState = ActionState & { billMonth?: string };

const text = z.string().trim().min(1, "Preencha os campos obrigatórios.");
const description = text.max(160, "Use uma descrição de até 160 caracteres.");
const operationKey = z.uuid(
  "Identidade da operação inválida. Reabra o formulário.",
);
const billSchema = z.object({
  description,
  categoryId: z.enum(BILL_CATEGORY_IDS),
  amount: text.max(32, "Confira o valor informado."),
  dueDate: text,
  idempotencyKey: operationKey,
});
const paymentSchema = z.object({
  billId: z.uuid("Conta inválida."),
  amount: text,
  paidOn: text,
  idempotencyKey: z.uuid("Identidade do pagamento inválida. Reabra a conta."),
});
const incomeSchema = z.object({
  description,
  amount: text.max(32, "Confira o valor informado."),
  month: text,
  idempotencyKey: operationKey,
  kind: z.enum(["manual", "extra"]).default("manual"),
});

function fields(form: FormData, names: string[]) {
  return Object.fromEntries(
    names.map((name) => [
      name,
      typeof form.get(name) === "string" ? String(form.get(name)) : "",
    ]),
  );
}

function failure(error: unknown, values: Record<string, string>): ActionState {
  if (error instanceof DomainError)
    return { status: "error", message: error.message, values };
  if (error instanceof z.ZodError)
    return {
      status: "error",
      message: error.issues[0]?.message ?? "Confira os campos informados.",
      values,
    };
  console.error("finance_command_failed");
  return {
    status: "error",
    message: "Não foi possível salvar. Tente novamente em instantes.",
    values,
  };
}

function refresh() {
  revalidatePath("/painel");
  revalidatePath("/contas");
  revalidatePath("/compras");
  revalidatePath("/planejamento");
  revalidatePath("/analises");
}

function purchaseFields(values: Record<string, string>) {
  return {
    purchaseDate: parseLocalDate(values.purchaseDate ?? ""),
    payee: values.payee?.trim() || null,
  };
}

export async function createDirectPurchaseAction(
  _previous: DirectPurchaseState,
  form: FormData,
): Promise<DirectPurchaseState> {
  const owner = await requireOwnerContext();
  const values = fields(form, [
    "description", "categoryId", "amount", "purchaseDate", "payee", "dueDate", "idempotencyKey",
  ]);
  try {
    const data = billSchema.parse(values);
    const dueDate = parseLocalDate(data.dueDate);
    await getFinanceServices().bills.create(owner, {
      description: data.description,
      categoryId: data.categoryId,
      amountCents: parseMoney(data.amount),
      purchase: purchaseFields(values),
      dueDate,
      idempotencyKey: data.idempotencyKey,
    });
    refresh();
    return { status: "success", message: "Compra registrada. Conta em aberto.", billMonth: dueDate.slice(0, 7) };
  } catch (error) {
    return failure(error, values);
  }
}

function parseOptionalPlanKey(raw: string): BillPlanKey | undefined {
  if (!raw) return undefined;
  return z.enum(BILL_PLAN_KEYS, "Selecione uma linha válida do planejamento.").parse(raw);
}

export async function createBillAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, [
    "description",
    "categoryId",
    "amount",
    "dueDate",
    "idempotencyKey",
    "repetition",
    "occurrenceCount",
    "untilMonth",
    "planKey",
  ]);
  try {
    const data = billSchema.parse(values);
    const dueDate = parseLocalDate(data.dueDate);
    const planKey = parseOptionalPlanKey(values.planKey ?? "");
    const repetitionMode = z.enum(["none", "count", "until"], "Selecione uma repetição válida.").parse(values.repetition || "none");
    const repetition: BillRepetition | undefined = repetitionMode === "count"
      ? { mode: "count", count: z.coerce.number().int().min(1, "Informe ao menos uma conta mensal.").max(60, "Cadastre no máximo 60 contas mensais.").parse(values.occurrenceCount) }
      : repetitionMode === "until" ? { mode: "until", untilMonth: parseYearMonth(values.untilMonth!) } : undefined;
    if (repetition) billRepetitionDates(dueDate, repetition);
    await getFinanceServices().bills.create(owner, {
      description: data.description,
      categoryId: data.categoryId,
      amountCents: parseMoney(data.amount),
      dueDate,
      idempotencyKey: data.idempotencyKey,
      ...(planKey ? { planKey } : {}),
      ...(repetition ? { repetition } : {}),
    });
    refresh();
    return { status: "success", message: repetition ? "Contas mensais cadastradas." : "Conta cadastrada." };
  } catch (error) {
    return failure(error, values);
  }
}

export async function updateBillAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, [
    "billId",
    "description",
    "categoryId",
    "amount",
    "dueDate",
    "planKeyMode",
    "applyToFutureSeries",
    "purchaseDate",
    "payee",
  ]);
  try {
    const billId = z.uuid("Conta inválida.").parse(values.billId);
    const parsed = z.object({
      description,
      categoryId: z.enum(BILL_CATEGORY_IDS),
      amount: text.max(32, "Confira o valor informado."),
      dueDate: text,
    }).parse(values);
    const mode = values.planKeyMode || "preserve";
    const planKey: BillPlanKey | null | undefined = mode === "preserve"
      ? undefined
      : mode === "none"
        ? null
        : z.enum(BILL_PLAN_KEYS, "Selecione uma linha válida do planejamento.").parse(mode);
    const applyToFutureSeries = values.applyToFutureSeries === "on";
    await getFinanceServices().bills.update(owner, {
      billId,
      description: parsed.description,
      categoryId: parsed.categoryId,
      amountCents: parseMoney(parsed.amount),
      dueDate: parseLocalDate(parsed.dueDate),
      ...(form.has("purchaseDate") ? { purchase: purchaseFields(values) } : {}),
      ...(planKey !== undefined ? { planKey } : {}),
      ...(applyToFutureSeries ? { applyToFutureSeries: true } : {}),
    });
    refresh();
    return {
      status: "success",
      message: applyToFutureSeries
        ? "Conta e próximas ocorrências em aberto atualizadas."
        : "Conta atualizada.",
    };
  } catch (error) {
    return failure(error, values);
  }
}

export async function deleteBillAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, ["billId", "confirmDelete", "applyToFutureSeries"]);
  try {
    const billId = z.uuid("Conta inválida.").parse(values.billId);
    if (values.confirmDelete !== "on") {
      throw new DomainError("bill_delete_unconfirmed", "Confirme a exclusão antes de remover a conta.");
    }
    const applyToFutureSeries = values.applyToFutureSeries === "on";
    await getFinanceServices().bills.delete(owner, {
      billId,
      ...(applyToFutureSeries ? { applyToFutureSeries: true } : {}),
    });
    refresh();
    return {
      status: "success",
      message: applyToFutureSeries
        ? "Conta e próximas ocorrências sem pagamento removidas."
        : "Conta removida.",
    };
  } catch (error) {
    return failure(error, values);
  }
}

export async function resolvePlanningBillReviewAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, ["billId", "choice"]);
  try {
    const billId = z.uuid("Conta inválida.").parse(values.billId);
    const choice = z.enum(["keep-bill", "use-sheet"], "Escolha como resolver a divergência.").parse(values.choice);
    const { getPlanningBillsRepository } = await import("@/server/planning-bills-composition");
    await (await getPlanningBillsRepository(owner)).resolveReview(owner, { billId, choice });
    refresh();
    return {
      status: "success",
      message: choice === "use-sheet"
        ? "Valor da conta atualizado conforme a planilha."
        : "Valor atual da conta confirmado e divergência encerrada.",
    };
  } catch (error) {
    return failure(error, values);
  }
}

export async function setSalaryAction(form: FormData): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, ["amount", "sourceId", "month", "revision", "scope", "fingerprint"]);
  let input;
  let scope;
  try {
    scope = z.enum(["month", "following"], { error: "Escolha os meses que deseja alterar." }).parse(values.scope || "month");
    const amount = text.max(32, "Confira o valor informado.").parse(values.amount);
    // Accept a pasted Brazilian amount with thousands separators only when unambiguous.
    const normalized = /^\d{1,3}(?:\.\d{3})+,\d{1,2}$/u.test(amount) ? amount.replaceAll(".", "") : amount;
    input = {
      sourceId: z.uuid("Planilha inválida.").parse(values.sourceId),
      month: parseYearMonth(text.parse(values.month)),
      revision: z.coerce.number().int().positive("Reabra o editor de salário.").parse(values.revision),
      amountCents: parseMoney(normalized),
    };
  } catch (error) {
    return failure(error, values);
  }
  try {
    if (scope === "following") {
      const sources = await ensureSheetSources(owner);
      const result = await getSheetsRepository().queueSalaryRange(owner, {
        ...input, sourceIds: salarySourceIds(sources, input.month), fingerprint: values.fingerprint ?? "",
      });
      if (result.changed) after(() => deliverSalaryUpdates(owner, result.updated));
      const changes = result.changed === 1 ? "1 mês" : `${result.changed} meses`;
      const message = result.changed
        ? `Salário atualizado em ${changes}. O envio à planilha será feito em segundo plano.`
        : "Todos os meses editáveis já tinham esse salário.";
      const skipped = result.skipped === 1 ? " 1 mês protegido ou em conflito ficou de fora."
        : result.skipped ? ` ${result.skipped} meses protegidos ou em conflito ficaram de fora.` : "";
      return { status: "success", message: message + skipped };
    }
    const state = await getSheetSyncService().setSalary(owner, input);
    if (state === "unchanged") return { status: "success", message: "O salário já tinha esse valor no painel." };
    if (state === "conflict") {
      return { status: "error", message: "O salário também mudou na planilha. Sua edição foi salva no painel. Revise os valores em Planejamento." };
    }
    return {
      status: "success",
      message: state === "pending"
        ? "Salário atualizado no painel. O envio à planilha está pendente."
        : "Salário atualizado no painel e na planilha.",
    };
  } catch (error) {
    return failure(error, values);
  } finally {
    refresh();
    revalidatePath("/integracoes");
  }
}

export async function addIncomeAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, [
    "description",
    "amount",
    "month",
    "idempotencyKey",
    "kind",
  ]);
  try {
    if (!values.kind) values.kind = "manual";
    const data = incomeSchema.parse(values);
    const month = parseYearMonth(data.month);
    if (data.kind === "extra") {
      if (month < "2027-01") throw new DomainError("extra_month_unsupported", "O registro de extras na planilha começa em janeiro de 2027.");
      const source = (await ensureSheetSources(owner)).find(entry => String(entry.year) === month.slice(0, 4));
      if (!source) throw new DomainError("sheet_source_missing", "Configure a planilha deste ano antes de registrar o extra.");
      const service = getSheetSyncService();
      await service.addExtra(owner, { sourceId: source.id, month, description: data.description,
        amountCents: parseMoney(data.amount), idempotencyKey: data.idempotencyKey });
      let pending = false;
      try { await service.sync(owner, source.id); } catch { pending = true; }
      refresh();
      return { status: "success", message: pending ? "Extra registrado uma vez. O envio à planilha está pendente; confira Planejamento." : "Extra registrado em Ganhos Extras e atualizado na planilha." };
    }
    await getFinanceServices().budget.addIncome(owner, {
      description: data.description,
      amountCents: parseMoney(data.amount),
      month,
      idempotencyKey: data.idempotencyKey,
    });
    refresh();
    return { status: "success", message: "Entrada registrada." };
  } catch (error) {
    return failure(error, values);
  }
}

export async function payBillAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const owner = await requireOwnerContext();
  const values = fields(form, ["billId", "amount", "paidOn", "idempotencyKey"]);
  try {
    const data = paymentSchema.parse(values);
    await getFinanceServices().bills.pay(owner, {
      billId: data.billId,
      amountCents: parseMoney(data.amount),
      paidOn: parseLocalDate(data.paidOn),
      idempotencyKey: data.idempotencyKey,
    });
    refresh();
    return { status: "success", message: "Pagamento registrado." };
  } catch (error) {
    return failure(error, values);
  }
}
