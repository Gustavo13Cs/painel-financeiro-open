"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getCardsRepository } from "@/server/cards-composition";
import { getSheetsRepository } from "@/server/sheets-composition";
import { syncOverviewToSheets } from "@/server/overview-composition";
import { parseMoney } from "@/shared/money/money";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import type { ActionState } from "../actions";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { CardsRepository } from "@/modules/cards/application/cards-repository";

const text = (form: FormData, key: string) => String(form.get(key) ?? "");
const uuid = (form: FormData, key: string) => z.uuid().parse(form.get(key));
const revision = (form: FormData) => z.coerce.number().int().nonnegative().parse(form.get("revision"));
const optionalDay = (form: FormData, key: string) => text(form, key) === "" ? null : z.coerce.number().int().min(1).max(31).parse(form.get(key));
const refresh = () => { for (const path of ["/cartoes", "/contas", "/painel", "/faturas", "/planejamento"]) revalidatePath(path); };

async function command(form: FormData, success: string, run: (repo: CardsRepository, owner: OwnerContext) => Promise<unknown>, project = false): Promise<ActionState> {
  const owner = await requireOwnerContext();
  try {
    await run(await getCardsRepository(owner), owner);
    let pending = false;
    if (project) {
      try {
        const month = text(form, "month");
        const source = (await getSheetsRepository().listSources(owner)).find(source => String(source.year) === month.slice(0, 4));
        if (source && month >= "2027-01") await syncOverviewToSheets(owner, source.id, todayInSaoPaulo(), month);
      } catch { pending = true; }
    }
    refresh();
    return { status: "success", message: success + (pending ? " O envio à planilha está pendente e será tentado novamente." : "") };
  } catch (error) {
    return { status: "error", message: error instanceof DomainError ? error.message : error instanceof z.ZodError
      ? "Confira os campos e atualize a tela se o registro mudou." : "Não foi possível salvar. Tente novamente em instantes.",
    values: Object.fromEntries(Array.from(form.entries()).filter(([key, value]) => !key.startsWith("$ACTION") && typeof value === "string") as [string, string][]) };
  }
}

export async function createCardAction(_state: ActionState, form: FormData) {
  return command(form, "Cartão cadastrado. Informe a fatura do mês para acompanhar os valores.", (repo, owner) => repo.createCard(owner, {
    name: z.string().trim().min(1).max(100).parse(form.get("name")), closingDay: optionalDay(form, "closingDay"),
    dueDay: optionalDay(form, "dueDay"), idempotencyKey: uuid(form, "idempotencyKey"),
  }));
}

export async function confirmInvoiceUnpaidAction(_state: ActionState, form: FormData) {
  return command(form, "Conferência registrada: esta fatura ainda não foi paga. Nenhum pagamento foi criado.", (repo, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("card_check_confirmation", "Confirme que você conferiu a situação desta fatura no aplicativo da instituição.");
    return repo.confirmUnpaid(owner, { invoiceId: uuid(form, "invoiceId"), revision: revision(form),
      checkRevision: z.coerce.number().int().nonnegative().parse(form.get("checkRevision")), confirmedOn: todayInSaoPaulo(), confirmed: true });
  });
}
export async function updateCardAction(_state: ActionState, form: FormData) {
  return command(form, "Cadastro do cartão atualizado. As datas oficiais das faturas foram preservadas.", (repo, owner) => repo.updateCard(owner, {
    cardId: uuid(form, "cardId"), name: z.string().trim().min(1).max(100).parse(form.get("name")),
    closingDay: optionalDay(form, "closingDay"), dueDay: optionalDay(form, "dueDay"), revision: revision(form),
  }));
}
export async function createManualInvoiceAction(_state: ActionState, form: FormData) {
  return command(form, "Fatura registrada uma única vez. Os pagamentos ficam separados da despesa.", (repo, owner) => repo.createManualInvoice(owner, {
    cardId: uuid(form, "cardId"), month: text(form, "month"), amountCents: parseMoney(text(form, "amount")),
    dueDate: text(form, "dueDate"), closingDate: text(form, "closingDate") || null, idempotencyKey: uuid(form, "idempotencyKey"),
  }), true);
}
export async function setInvoiceOverrideAction(_state: ActionState, form: FormData) {
  return command(form, "Ajuste da fatura salvo. O valor manual tem prioridade até ser removido.", (repo, owner) => repo.setInvoiceOverride(owner, {
    invoiceId: uuid(form, "invoiceId"), revision: revision(form), amountCents: z.enum(["save", "remove"]).parse(form.get("intent")) === "remove"
      ? null : parseMoney(text(form, "amount")),
  }), true);
}
export async function payCardInvoiceAction(_state: ActionState, form: FormData) {
  return command(form, "Pagamento registrado. O saldo da fatura foi atualizado sem criar outra despesa.", (repo, owner) => repo.pay(owner, {
    invoiceId: uuid(form, "invoiceId"), amountCents: parseMoney(text(form, "amount")), paidOn: text(form, "paidOn"), idempotencyKey: uuid(form, "idempotencyKey"),
  }));
}
export async function reconcileInvoiceBillAction(_state: ActionState, form: FormData) {
  return command(form, "Conta vinculada à fatura. Os pagamentos existentes foram preservados sem duplicação.", (repo, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("card_reconciliation_confirmation", "Confirme que a conta representa a própria fatura, e não uma compra individual.");
    return repo.reconcileBill(owner, { invoiceId: uuid(form, "invoiceId"), billId: uuid(form, "billId"), confirmed: true });
  }, true);
}
export async function confirmCardCoverageAction(_state: ActionState, form: FormData) {
  return command(form, "Cobertura dos cartões atualizada para o mês selecionado.", (repo, owner) => repo.confirmCoverage(owner, {
    month: text(form, "month"), confirmed: form.get("confirmed") === "on", revision: revision(form),
  }), true);
}
export async function linkOfficialInvoiceAction(_state: ActionState, form: FormData) {
  return command(form, "Fatura oficial vinculada. O valor manual e os pagamentos foram preservados.", (repo, owner) => repo.linkOfficial(owner, {
    invoiceId: uuid(form, "invoiceId"), billId: uuid(form, "billId"), revision: revision(form),
  }), true);
}

export async function resolveBankPaymentAction(_state: ActionState, form: FormData) {
  return command(form, "Conferência do pagamento salva. A decisão manual será preservada nas sincronizações.", (repo, owner) => {
    if (form.get("confirmed") !== "on") throw new DomainError("card_payment_confirmation", "Confirme a situação do pagamento antes de salvar.");
    return repo.resolveBankPayment(owner, { sourceId: uuid(form, "sourceId"), accountId: uuid(form, "accountId"), paymentId: text(form, "paymentId"),
      revision: revision(form), invoiceId: text(form, "invoiceId") ? uuid(form, "invoiceId") : null,
      decision: z.enum(["recognize", "ignore", "match_manual"]).parse(form.get("decision")),
      manualOperationKey: text(form, "manualOperationKey") || undefined });
  });
}
