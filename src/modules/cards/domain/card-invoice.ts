import { parseLocalDate } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

export function cardError(code: string): never {
  const messages: Record<string, string> = {
    card_invalid_data: "Confira os dados do cartão ou da fatura.",
    card_not_found: "Cartão não encontrado.", card_invoice_not_found: "Fatura não encontrada.",
    card_stale_revision: "Este registro mudou em outra tela. Atualize a página antes de salvar.",
    card_idempotency_conflict: "Este identificador já foi utilizado com outros dados.",
    card_invoice_exists: "Já existe uma fatura deste cartão neste mês. Confira o vínculo antes de continuar.",
    card_official_ambiguous: "Há mais de uma fatura oficial ou um vínculo divergente. Confira a conciliação.",
    card_official_unavailable: "Não há uma fatura oficial atual disponível para este vínculo.",
    card_payment_exceeds_balance: "O pagamento ultrapassa o saldo disponível da fatura.",
    card_payment_needs_review: "Confira o valor da fatura antes de registrar o pagamento.",
    card_bill_already_linked: "Esta conta ou fatura já possui outro vínculo.",
    card_bill_direct_purchase: "Uma compra sem cartão não pode ser vinculada a uma fatura. Registre o pagamento em Contas.",
    card_bill_not_found: "Conta manual não encontrada.",
    card_coverage_stale: "O cadastro ou a confirmação mudou. Atualize a página e confira os cartões.",
    card_bank_payment_invalid: "Não foi possível conferir o pagamento informado pela integração.",
    card_bank_payment_not_found: "Pagamento bancário não encontrado nas conexões autorizadas.",
    card_bank_payment_ambiguous: "Há mais de um pagamento equivalente. Escolha o recibo correspondente ou confira o vínculo.",
    card_bank_payment_wrong_card: "O pagamento e a fatura precisam pertencer ao mesmo cartão da integração.",
    card_bank_payment_manual_missing: "O recibo manual escolhido não corresponde ao pagamento desta fatura.",
    card_bank_payment_unavailable: "A correção deste pagamento não está disponível na consulta atual. Atualize os dados antes de aceitá-la ou registre sua confirmação manual.",
  };
  throw new DomainError(code, messages[code] ?? "Não foi possível conferir os dados dos cartões.");
}
export function cardUuid(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) cardError("card_invalid_data");
  return value.toLowerCase();
}
export function cardName(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100 || /[\u0000-\u001f\u007f]/u.test(value)) cardError("card_invalid_data");
  return value.trim();
}
export function cardCycleDay(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 31) cardError("card_invalid_data");
  return value;
}
export function cardRevision(value: number, allowZero = false): number {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > 2_147_483_646) cardError("card_invalid_data");
  return value;
}
export function cardAmount(value: bigint, positive = false): bigint {
  if (typeof value !== "bigint" || value < (positive ? 1n : 0n) || value > MAX_CENTS) cardError("card_invalid_data");
  return value;
}
export function invoiceBalance(amountCents: bigint, paidCents: bigint, dueDate: string, today: string, needsReview = false) {
  if (typeof amountCents !== "bigint" || amountCents < -MAX_CENTS - 1n || amountCents > MAX_CENTS) cardError("card_invalid_data");
  if (typeof paidCents !== "bigint" || paidCents < 0n) cardError("card_invalid_data");
  parseLocalDate(dueDate); parseLocalDate(today);
  const debt = amountCents > 0n ? amountCents : 0n;
  const remainingCents = debt > paidCents ? debt - paidCents : 0n;
  const overpaidCents = paidCents > debt ? paidCents - debt : 0n;
  const paymentStatus = needsReview || overpaidCents > 0n ? "review" as const
    : amountCents <= 0n ? "no-debt" as const : remainingCents === 0n ? "paid" as const
    : paidCents > 0n ? "partial" as const : "unpaid" as const;
  return { remainingCents, overpaidCents, paymentStatus, overdue: remainingCents > 0n && dueDate < today };
}
