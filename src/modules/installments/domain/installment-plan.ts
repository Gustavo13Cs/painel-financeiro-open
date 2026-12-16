import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";

export type InstallmentPlanInput = {
  cardId: string; description: string; categoryId: string; anchorMonth: string;
  anchorNumber: number; totalInstallments: number; installmentCents: bigint;
};
export type InstallmentIdentity = { sourceId: string; accountId: string; transactionId: string };
export type InstallmentResponsibility = { label: string; amountCents: bigint };
export type InstallmentResponsibilityRow = {
  planId: string; cardId: string; cardName: string; number: number; totalInstallments: number; month: string;
  grossCents: bigint; thirdPartyCents: bigint | null; personalCents: bigint | null;
  responsibleLabel: string | null; reference: boolean; needsReview: boolean;
};
export type InstallmentPlan = InstallmentPlanInput & {
  id: string; cardName: string; sourceId: string | null; accountId: string | null; transactionId: string | null;
  manualPurchaseId: string | null; manualOverride: boolean; active: boolean; revision: number; needsReview: boolean;
  /** Derived from published, unequivocal refund evidence for this exact reference. */
  anchorRefunded?: boolean;
  /** Last effective installment month across the full plan, before filtering the query window. */
  effectiveLastMonth?: string;
  /** Explicit withdrawal from bank previews; an inactive legacy projection can be only paused. */
  previewWithdrawn?: boolean;
  /** Local attribution only. It never changes the amount charged by the card or proves a transfer. */
  responsibility?: InstallmentResponsibility | null;
};
export type InstallmentObservation = InstallmentIdentity & {
  planId: string; installmentNumber: number; month: string | null; amountCents: bigint | null;
  current: boolean; needsReview: boolean; status: "POSTED" | "PENDING";
};
export type InstallmentForecast = {
  planId: string; cardId: string; cardName: string; description: string; categoryId: string;
  number: number; totalInstallments: number; month: string; amountCents: bigint;
  basis: "manual" | "observed" | "estimated"; observedPurchaseId: string | null;
  needsReview: boolean; status: "POSTED" | "PENDING" | null;
};
export type InstallmentCandidate = InstallmentIdentity & {
  cardId: string; cardName: string; description: string; categoryId: string;
  month: string; amountCents: bigint; installmentNumber: number; totalInstallments: number;
};
export type InstallmentWorkspace = {
  fromMonth: string; throughMonth: string; plans: InstallmentPlan[]; forecasts: InstallmentForecast[];
  totals: { month: string; cardId: string; cardName: string; amountCents: bigint; needsReview: boolean }[];
  candidates: InstallmentCandidate[]; notices: string[];
  /** Explicit withdrawal only: pending, future and undated references are not confirmed purchases. */
  dismissalCandidates?: InstallmentCandidate[];
  /** Includes the reference separately; forecasts/totals remain future-only gross planning inputs. */
  responsibilityRows?: InstallmentResponsibilityRow[];
};

export function installmentError(code = "installment_invalid_data"): never {
  const messages: Record<string, string> = {
    installment_invalid_data: "Confira o cartão, os valores e os meses do parcelamento.",
    installment_not_found: "Parcelamento ou lançamento não encontrado neste espaço.",
    installment_stale_revision: "O parcelamento mudou. Atualize a página antes de salvar.",
    installment_operation_conflict: "Este identificador já foi utilizado com outros dados.",
    installment_anchor_exists: "Esta compra já possui um plano de parcelas. Confira o plano existente.",
    installment_observation_conflict: "Este lançamento já está vinculado a outra parcela ou compra.",
    installment_observation_invalid: "O lançamento não tem dados suficientes para esta parcela. Confira cartão, número, valor e competência.",
    installment_responsibility_invalid: "Informe a pessoa responsável e uma parte maior que zero, até o valor de cada parcela. Para retirar a atribuição, use Remover responsável.",
  };
  throw new DomainError(code, messages[code] ?? messages.installment_invalid_data!);
}

export function installmentUuid(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) installmentError();
  return value.toLowerCase();
}
export function installmentRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value >= 2_147_483_647) installmentError();
  return value;
}

/** Civil month arithmetic, including years below 100, without a Date/timezone conversion. */
export function shiftInstallmentMonth(value: string, offset: number): string | null {
  parseYearMonth(value);
  if (!Number.isSafeInteger(offset)) installmentError();
  const absolute = (Number(value.slice(0, 4)) - 1) * 12 + Number(value.slice(5)) - 1 + offset;
  if (absolute < 0 || absolute >= 9999 * 12) return null;
  return `${String(Math.floor(absolute / 12) + 1).padStart(4, "0")}-${String(absolute % 12 + 1).padStart(2, "0")}`;
}

function validatePlan(input: InstallmentPlanInput, minimumInstallments: 1 | 2): InstallmentPlanInput {
  const cardId = installmentUuid(input.cardId), anchorMonth = parseYearMonth(input.anchorMonth);
  if (typeof input.description !== "string" || !input.description.trim() || input.description.trim().length > 160
    || /[\u0000-\u001f\u007f]/u.test(input.description) || !Object.hasOwn(CATEGORY_LABELS, input.categoryId)
    || !Number.isInteger(input.anchorNumber) || input.anchorNumber < 1 || input.anchorNumber > 1000
    || !Number.isInteger(input.totalInstallments) || input.totalInstallments < minimumInstallments || input.totalInstallments < input.anchorNumber || input.totalInstallments > 1000
    || typeof input.installmentCents !== "bigint" || input.installmentCents <= 0n || input.installmentCents > MAX_CENTS
    || shiftInstallmentMonth(anchorMonth, input.totalInstallments - input.anchorNumber) === null) installmentError();
  return { cardId, description: input.description.trim(), categoryId: input.categoryId, anchorMonth,
    anchorNumber: input.anchorNumber, totalInstallments: input.totalInstallments, installmentCents: input.installmentCents };
}
export function validateInstallmentPlan(input: InstallmentPlanInput): InstallmentPlanInput {
  return validatePlan(input, 2);
}

export function validateInstallmentResponsibility(input: InstallmentResponsibility | null, installmentCents: bigint): InstallmentResponsibility | null {
  if (input === null) return null;
  if (!input || typeof input.label !== "string" || !input.label.trim() || input.label.trim().length > 100
    || /[\u0000-\u001f\u007f]/u.test(input.label) || typeof input.amountCents !== "bigint"
    || input.amountCents <= 0n || input.amountCents > MAX_CENTS || input.amountCents > installmentCents) installmentError("installment_responsibility_invalid");
  return { label: input.label.trim(), amountCents: input.amountCents };
}

function responsibilityRow(plan: InstallmentPlan, number: number, month: string, grossCents: bigint, reference: boolean, observationNeedsReview = false): InstallmentResponsibilityRow {
  // A changed bank amount cannot silently shrink a local attribution or manufacture a negative personal part.
  const responsibility = plan.responsibility ?? null;
  if (responsibility) validateInstallmentResponsibility(responsibility, MAX_CENTS);
  const needsReview = plan.needsReview || observationNeedsReview || responsibility !== null && responsibility.amountCents > grossCents;
  const thirdPartyCents = needsReview ? null : responsibility?.amountCents ?? 0n;
  return { planId: plan.id, cardId: plan.cardId, cardName: plan.cardName, number, totalInstallments: plan.totalInstallments,
    month, grossCents, thirdPartyCents, personalCents: thirdPartyCents === null ? null : grossCents - thirdPartyCents,
    responsibleLabel: responsibility?.label ?? null, reference, needsReview };
}

/** Estimates are planning only: this function never creates a purchase, Bill or payment. */
export function projectInstallments(plans: readonly InstallmentPlan[], observations: readonly InstallmentObservation[],
  fromMonth: string, today: string, horizonMonths = 36): Omit<InstallmentWorkspace, "candidates"> {
  parseYearMonth(fromMonth); parseLocalDate(today);
  if (!Number.isInteger(horizonMonths) || horizonMonths < 1 || horizonMonths > 36 || plans.length > 1000 || observations.length > 10000) installmentError();
  const throughMonth = shiftInstallmentMonth(fromMonth, horizonMonths - 1) ?? "9999-12";
  const known = new Map<string, InstallmentObservation>();
  const identities = new Set<string>();
  for (const observation of observations) {
    const key = `${observation.planId}/${observation.installmentNumber}`;
    const identity = `${observation.sourceId}/${observation.accountId}/${observation.transactionId}`;
    if (known.has(key) || identities.has(identity)) installmentError("installment_observation_conflict");
    if (!Number.isInteger(observation.installmentNumber) || observation.installmentNumber < 1 || observation.installmentNumber > 1000
      || !["POSTED", "PENDING"].includes(observation.status) || typeof observation.current !== "boolean" || typeof observation.needsReview !== "boolean"
      || observation.amountCents !== null && (typeof observation.amountCents !== "bigint" || observation.amountCents <= 0n || observation.amountCents > MAX_CENTS)) installmentError();
    if (observation.month !== null) parseYearMonth(observation.month);
    known.set(key, observation); identities.add(identity);
  }
  const planIds = new Set<string>();
  const effectivePlans: InstallmentPlan[] = [];
  const forecasts: InstallmentForecast[] = [];
  const responsibilityRows: InstallmentResponsibilityRow[] = [];
  const notices = new Set<string>();
  for (const plan of plans) {
    // Older completed one-part plans have no future positions, but cannot break the workspace.
    validatePlan(plan, 1);
    if (planIds.has(plan.id) || typeof plan.active !== "boolean" || typeof plan.manualOverride !== "boolean" || typeof plan.needsReview !== "boolean"
      || plan.anchorRefunded !== undefined && typeof plan.anchorRefunded !== "boolean"
      || plan.previewWithdrawn !== undefined && typeof plan.previewWithdrawn !== "boolean") installmentError();
    planIds.add(plan.id);
    const effectivePlan = { ...plan, effectiveLastMonth: shiftInstallmentMonth(plan.anchorMonth, plan.totalInstallments - plan.anchorNumber)! };
    effectivePlans.push(effectivePlan);
    if (!plan.active) continue;
    if (plan.anchorRefunded) {
      notices.add("Uma referência estornada foi retirada das previsões. O plano e os lançamentos permanecem no histórico.");
      if (plan.needsReview) notices.add("O estorno já publicado permanece fora das previsões; a atualidade da fonte exige conferência.");
      continue;
    }
    if (plan.anchorMonth >= fromMonth && plan.anchorMonth <= throughMonth) {
      responsibilityRows.push(responsibilityRow(plan, plan.anchorNumber, plan.anchorMonth, plan.installmentCents, true));
    }
    let lastEffectiveMonth: string | undefined;
    for (let number = plan.anchorNumber + 1; number <= plan.totalInstallments; number++) {
      const expectedMonth = shiftInstallmentMonth(plan.anchorMonth, number - plan.anchorNumber)!;
      const observation = known.get(`${plan.id}/${number}`);
      const usable = observation !== undefined && observation.month !== null && observation.amountCents !== null && !observation.needsReview;
      const manual = plan.manualOverride || plan.sourceId === null;
      const selectedMonth = !manual && usable ? observation.month! : expectedMonth;
      if (lastEffectiveMonth === undefined || selectedMonth > lastEffectiveMonth) lastEffectiveMonth = selectedMonth;
      const amountCents = !manual && usable ? observation.amountCents! : plan.installmentCents;
      if (selectedMonth < fromMonth || selectedMonth > throughMonth) continue;
      const divergence = manual && usable && (observation.month !== expectedMonth || observation.amountCents !== plan.installmentCents);
      const needsReview = plan.needsReview || observation !== undefined && (!usable || !observation.current || divergence);
      if (divergence) notices.add("Uma parcela observada difere do plano manual. O ajuste foi preservado para sua conferência.");
      if (observation && !usable) notices.add("Há vínculos de parcelas sem valor ou competência confiáveis. A estimativa anterior foi preservada para revisão.");
      forecasts.push({ planId: plan.id, cardId: plan.cardId, cardName: plan.cardName, description: plan.description,
        categoryId: plan.categoryId, number, totalInstallments: plan.totalInstallments, month: selectedMonth, amountCents,
        basis: manual ? "manual" : usable ? "observed" : "estimated", observedPurchaseId: observation?.transactionId ?? null,
        needsReview, status: observation?.status ?? null });
      responsibilityRows.push(responsibilityRow(plan, number, selectedMonth, amountCents, false, needsReview));
    }
    effectivePlan.effectiveLastMonth = lastEffectiveMonth ?? plan.anchorMonth;
  }
  const totals = new Map<string, InstallmentWorkspace["totals"][number]>();
  for (const forecast of forecasts) {
    const key = `${forecast.month}/${forecast.cardId}`;
    const previous = totals.get(key);
    totals.set(key, { month: forecast.month, cardId: forecast.cardId, cardName: forecast.cardName,
      amountCents: (previous?.amountCents ?? 0n) + forecast.amountCents, needsReview: (previous?.needsReview ?? false) || forecast.needsReview });
  }
  if (forecasts.some(row => row.basis !== "observed")) notices.add("Parcelas futuras são estimativas de compromissos conhecidos, não o total oficial da fatura nem consumo realizado.");
  if (plans.some(plan => plan.needsReview)) notices.add("Há planos cuja âncora ou conexão mudou. Confira os dados antes de usar os totais projetados.");
  if (responsibilityRows.some(row => row.responsibleLabel !== null)) notices.add("A parte de terceiros é uma atribuição informada por você. A projeção pessoal exige dados e vínculos conferidos; isto não comprova recebimento nem reduz a fatura bruta ou o valor a pagar ao cartão.");
  if (responsibilityRows.some(row => row.needsReview)) notices.add("Há parcelas com valor, vínculo ou divisão a conferir. O valor bruto foi preservado; confirme os dados antes de usar a parte própria ou de terceiros.");
  return { fromMonth, throughMonth, plans: effectivePlans, forecasts: forecasts.sort((a, b) => a.month.localeCompare(b.month) || a.cardName.localeCompare(b.cardName) || a.planId.localeCompare(b.planId) || a.number - b.number),
    totals: [...totals.values()].sort((a, b) => a.month.localeCompare(b.month) || a.cardName.localeCompare(b.cardName)),
    responsibilityRows: responsibilityRows.sort((a, b) => a.month.localeCompare(b.month) || a.cardName.localeCompare(b.cardName) || a.planId.localeCompare(b.planId) || a.number - b.number), notices: [...notices] };
}
