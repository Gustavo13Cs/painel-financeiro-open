import "server-only";

import { z } from "zod";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { monthOf, parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { getBillStatus, normalizeBillPurchase, type BillStatus } from "../domain/bill";
import { billRepetitionDates, deriveBillSeriesKey, type BillRepetition } from "../domain/bill-repetition";
import {
  BILL_PLAN_KEYS,
  type BillPlanKey,
  type BillRecord,
  type BillsRepository,
  type CreateBillInput,
  type DeleteBillInput,
  type PayBillInput,
  type PayForecastInput,
  type UndoBillPaymentInput,
  type UpdateBillInput,
} from "./bills-repository";

export { BILL_PLAN_KEYS };
export type { BillPlanKey, CreateBillInput, DeleteBillInput, PayBillInput, PayForecastInput, UpdateBillInput };
export type CreateBillCommand = CreateBillInput & { repetition?: BillRepetition };

export const BILL_CATEGORY_IDS = [
  "moradia", "alimentacao", "transporte", "saude", "educacao", "lazer", "outros",
] as const;

export type BillView = BillRecord & BillStatus & { budgetMonth: string };

const idempotencyKeySchema = z.uuid();

export class BillsService {
  constructor(
    private readonly repository: BillsRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(context: OwnerContext, input: CreateBillCommand): Promise<void> {
    const { categoryId, amountCents, idempotencyKey, planKey } = input;
    const description = input.description.trim();
    if (!description || description.length > 160 || description.includes("\0")) {
      throw new DomainError("invalid_description", "Informe uma descrição válida para a conta.");
    }
    if (!BILL_CATEGORY_IDS.some((allowedCategory) => allowedCategory === categoryId)) {
      throw new DomainError("invalid_category", "Selecione uma categoria válida.");
    }
    if (planKey !== undefined && !BILL_PLAN_KEYS.some((allowedKey) => allowedKey === planKey)) {
      throw new DomainError("invalid_plan_key", "Selecione uma linha válida do planejamento.");
    }
    if (amountCents <= 0n || amountCents > MAX_CENTS) {
      throw new DomainError("invalid_money", "Informe um valor positivo para a conta dentro do limite permitido.");
    }
    if (idempotencyKey !== undefined && !idempotencyKeySchema.safeParse(idempotencyKey).success) {
      throw new DomainError("invalid_bill_key", "Identificador de cadastro de conta inválido.");
    }

    const dueDate = parseLocalDate(input.dueDate);
    if (planKey !== undefined && dueDate < "2027-01-01") {
      throw new DomainError("invalid_plan_key", "O vínculo com linhas da planilha está disponível a partir de janeiro de 2027.");
    }
    if (input.repetition !== undefined) {
      if (input.purchase !== undefined) {
        throw new DomainError("invalid_bill_repetition", "Uma compra sem cartão deve ser cadastrada uma única vez.");
      }
      if (idempotencyKey === undefined) {
        throw new DomainError("invalid_bill_key", "Reabra o formulário para cadastrar as contas mensais com segurança.");
      }
      const dates = billRepetitionDates(dueDate, input.repetition);
      const descriptionLimit = 160 - ` · parcela ${dates.length}/${dates.length}`.length;
      if (description.length > descriptionLimit) {
        throw new DomainError("invalid_description", `Use uma descrição de até ${descriptionLimit} caracteres para identificar cada parcela.`);
      }
      const rootKey = idempotencyKey.toLowerCase();
      const occurrences = dates.map((date, index): CreateBillInput => {
        const suffix = ` · parcela ${index + 1}/${dates.length}`;
        // Keep a stable root receipt so changing a series into a single bill also conflicts.
        const key = deriveBillSeriesKey(rootKey, index);
        return { description: `${description}${suffix}`, categoryId, amountCents,
          dueDate: date, idempotencyKey: key, ...(planKey ? { planKey } : {}) };
      });
      await this.repository.createBills(context, occurrences);
      return;
    }
    await this.repository.createBill(context, {
      description, categoryId, amountCents, dueDate, idempotencyKey,
      ...(input.purchase ? { purchase: normalizeBillPurchase(input.purchase, dueDate, todayInSaoPaulo(this.now())) } : {}),
      ...(planKey ? { planKey } : {}),
    });
  }

  async update(context: OwnerContext, input: UpdateBillInput): Promise<void> {
    if (!this.repository.updateBill) {
      throw new DomainError("bill_operation_unavailable", "Edição de conta indisponível.");
    }
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(input.billId)) {
      throw new DomainError("bill_not_found", "Conta não encontrada.");
    }
    const description = input.description.trim();
    if (!description || description.length > 160 || description.includes("\0") || /[\u0000-\u001f\u007f]/u.test(description)) {
      throw new DomainError("invalid_description", "Informe uma descrição válida para a conta.");
    }
    if (!BILL_CATEGORY_IDS.some((allowedCategory) => allowedCategory === input.categoryId)) {
      throw new DomainError("invalid_category", "Selecione uma categoria válida.");
    }
    if (input.planKey !== undefined && input.planKey !== null && !BILL_PLAN_KEYS.some((allowedKey) => allowedKey === input.planKey)) {
      throw new DomainError("invalid_plan_key", "Selecione uma linha válida do planejamento.");
    }
    if (input.amountCents <= 0n || input.amountCents > MAX_CENTS) {
      throw new DomainError("invalid_money", "Informe um valor positivo para a conta dentro do limite permitido.");
    }
    const dueDate = parseLocalDate(input.dueDate);
    if (input.planKey && dueDate < "2027-01-01") {
      throw new DomainError("invalid_plan_key", "O vínculo com linhas da planilha está disponível a partir de janeiro de 2027.");
    }
    if (input.purchase && input.applyToFutureSeries) {
      throw new DomainError("invalid_bill_repetition", "Uma compra sem cartão não tem próximas ocorrências.");
    }
    await this.repository.updateBill(context, {
      billId: input.billId.toLowerCase(),
      description,
      categoryId: input.categoryId,
      amountCents: input.amountCents,
      dueDate,
      ...(input.purchase ? { purchase: normalizeBillPurchase(input.purchase, dueDate, todayInSaoPaulo(this.now())) } : {}),
      ...(input.planKey !== undefined ? { planKey: input.planKey } : {}),
      ...(input.applyToFutureSeries ? { applyToFutureSeries: true } : {}),
    });
  }

  async delete(context: OwnerContext, input: DeleteBillInput): Promise<void> {
    if (!this.repository.deleteBill) {
      throw new DomainError("bill_operation_unavailable", "Exclusão de conta indisponível.");
    }
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(input.billId)) {
      throw new DomainError("bill_not_found", "Conta não encontrada.");
    }
    await this.repository.deleteBill(context, {
      billId: input.billId.toLowerCase(),
      ...(input.applyToFutureSeries ? { applyToFutureSeries: true } : {}),
    });
  }

  async list(context: OwnerContext, month: string, today: string): Promise<BillView[]> {
    const date = parseLocalDate(today);
    const bills = await this.repository.listBills(context, parseYearMonth(month), date);

    return bills.map((bill) => ({
      ...bill,
      ...getBillStatus(bill, date),
      budgetMonth: monthOf(bill.dueDate),
    }));
  }

  async pay(context: OwnerContext, input: PayBillInput): Promise<void> {
    const { billId, amountCents, idempotencyKey } = input;
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(billId)) {
      throw new DomainError("bill_not_found", "Conta não encontrada.");
    }
    if (amountCents <= 0n || amountCents > MAX_CENTS) {
      throw new DomainError("invalid_payment_amount", "Informe um valor positivo para o pagamento dentro do limite permitido.");
    }
    if (!idempotencyKey.trim() || idempotencyKey.includes("\0")) {
      throw new DomainError("invalid_payment_key", "Identificador de pagamento inválido.");
    }

    const paidOn = parseLocalDate(input.paidOn);
    const today = todayInSaoPaulo(this.now());
    if (paidOn > today) {
      throw new DomainError("payment_date_in_future", "A data do pagamento não pode ser futura.");
    }
    if (input.quick && (paidOn !== today || !idempotencyKeySchema.safeParse(idempotencyKey).success)) {
      throw new DomainError("invalid_quick_payment", "Atualize a página para registrar o pagamento de hoje.");
    }

    const paymentKey = idempotencyKeySchema.safeParse(idempotencyKey).success
      ? idempotencyKey.toLowerCase()
      : idempotencyKey;
    await this.repository.payBill(context, {
      billId: billId.toLowerCase(), amountCents, paidOn, idempotencyKey: paymentKey,
      ...(input.quick ? { quick: true } : {}),
    });
  }

  async payForecast(context: OwnerContext, input: PayForecastInput): Promise<{ billId: string }> {
    if (!this.repository.payForecast) {
      throw new DomainError("bill_operation_unavailable", "Pagamento rápido de previsão indisponível.");
    }
    if (!BILL_PLAN_KEYS.some((allowedKey) => allowedKey === input.planKey)) {
      throw new DomainError("invalid_plan_key", "Selecione uma linha válida do planejamento.");
    }
    const month = parseYearMonth(input.month);
    if (month < "2027-01") {
      throw new DomainError("invalid_plan_key", "O vínculo com linhas da planilha está disponível a partir de janeiro de 2027.");
    }
    if (input.amountCents <= 0n || input.amountCents > MAX_CENTS) {
      throw new DomainError("invalid_payment_amount", "Informe um valor positivo para o pagamento dentro do limite permitido.");
    }
    const paidOn = parseLocalDate(input.paidOn);
    const today = todayInSaoPaulo(this.now());
    if (paidOn !== today || !idempotencyKeySchema.safeParse(input.idempotencyKey).success) {
      throw new DomainError("invalid_quick_payment", "Atualize a página para registrar o pagamento de hoje.");
    }
    return this.repository.payForecast(context, {
      planKey: input.planKey,
      month,
      amountCents: input.amountCents,
      paidOn,
      idempotencyKey: input.idempotencyKey.toLowerCase(),
    });
  }

  async undoQuickPayment(context: OwnerContext, input: UndoBillPaymentInput): Promise<void> {
    if (!this.repository.undoQuickPayment || !z.uuid().safeParse(input.billId).success
      || !idempotencyKeySchema.safeParse(input.idempotencyKey).success) {
      throw new DomainError("invalid_quick_payment", "Não foi possível identificar o pagamento. Atualize a página.");
    }
    await this.repository.undoQuickPayment(context, {
      billId: input.billId.toLowerCase(), idempotencyKey: input.idempotencyKey.toLowerCase(),
    });
  }
}
