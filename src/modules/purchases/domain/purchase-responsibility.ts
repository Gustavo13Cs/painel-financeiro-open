import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import type { CardResponsibilityTotal, PurchaseResponsibilityDecision, PurchaseResponsibilityView, PurchaseView } from "./purchase";

export type PurchaseResponsibilityBasis = {
  amountCents: string | null; month: string | null; billId: string | null; currency: string;
  kind: string; cardId: string | null; installmentNumber: number | null; totalInstallments: number | null;
};
export type StoredPurchaseResponsibility = {
  sourceId: string; accountId: string; transactionId: string; decision: PurchaseResponsibilityDecision;
  label: string | null; amountCents: bigint; basis: PurchaseResponsibilityBasis; revision: number;
};
export type PurchasePlanResponsibility = {
  sourceId: string; accountId: string; transactionId: string; planId: string; cardId: string;
  installmentNumber: number; totalInstallments: number; active: boolean; label: string | null; amountCents: bigint;
};

export function purchaseResponsibilityError(code = "purchase_responsibility_invalid"): never {
  const messages: Record<string, string> = {
    purchase_responsibility_invalid: "Escolha a responsabilidade e informe a pessoa e sua parte, até o valor bruto da compra.",
    purchase_responsibility_review: "O valor, o período ou a origem desta compra precisa de conferência antes de atribuir uma parte a terceiro.",
    purchase_responsibility_changed: "A compra mudou desde que você abriu o formulário. Atualize a tela e confira os dados antes de salvar.",
  };
  throw new DomainError(code, messages[code] ?? messages.purchase_responsibility_invalid!);
}

export function normalizePurchaseResponsibility(input: { decision: PurchaseResponsibilityDecision; label: string | null; amountCents: bigint }, gross: bigint | null) {
  if (!["own", "third-party", "inherit"].includes(input.decision)) purchaseResponsibilityError();
  if (input.decision !== "third-party") {
    if (input.label !== null || input.amountCents !== 0n) purchaseResponsibilityError();
    return { decision: input.decision, label: null, amountCents: 0n };
  }
  if (typeof input.label !== "string" || !input.label.trim() || input.label.trim().length > 100
    || /[\u0000-\u001f\u007f]/u.test(input.label) || typeof input.amountCents !== "bigint"
    || input.amountCents <= 0n || input.amountCents > MAX_CENTS || gross === null || input.amountCents > gross) purchaseResponsibilityError();
  return { decision: input.decision, label: input.label.trim(), amountCents: input.amountCents };
}

export function purchaseResponsibilityBasis(purchase: PurchaseView): PurchaseResponsibilityBasis {
  const bank = purchase.bankObservation;
  return { amountCents: bank?.amountCents?.toString() ?? null, month: bank?.month ?? null, billId: bank?.billId ?? null,
    currency: bank?.currency ?? "UNKNOWN", kind: bank?.kind ?? purchase.kind, cardId: purchase.cardId,
    installmentNumber: purchase.installmentNumber, totalInstallments: purchase.totalInstallments };
}

function sameBasis(first: PurchaseResponsibilityBasis, second: PurchaseResponsibilityBasis) {
  return Object.keys(second).every(key => first[key as keyof PurchaseResponsibilityBasis] === second[key as keyof PurchaseResponsibilityBasis]);
}
function identity(row: { sourceId: string | null; accountId: string | null; id?: string; transactionId?: string }) {
  return `${row.sourceId}/${row.accountId}/${row.transactionId ?? row.id}`;
}

/** A local attribution never edits an API amount or turns a pending purchase into spending. */
export function resolvePurchaseResponsibility(purchase: PurchaseView, stored: StoredPurchaseResponsibility | undefined,
  plans: readonly PurchasePlanResponsibility[], fingerprint: string): PurchaseResponsibilityView {
  const bank = purchase.bankObservation;
  const matches = plans.filter(plan => identity(plan) === identity(purchase) && plan.active);
  const plan = matches.length === 1 ? matches[0]! : undefined;
  const direct = stored !== undefined && stored.decision !== "inherit";
  const decision = stored?.decision ?? "inherit";
  const basis = direct ? "purchase" : plan?.label !== null && plan?.label !== undefined ? "plan" : "none";
  const amount = direct ? stored.amountCents : plan?.label ? plan.amountCents : 0n;
  const label = direct ? stored.label : plan?.label ?? null;
  const gross = bank?.amountCents ?? null;
  const hasAttribution = amount > 0n;
  const incompatibleOverride = bank !== undefined && (purchase.amountCents !== bank.amountCents || purchase.kind !== bank.kind || purchase.month !== bank.month);
  const invalidPlan = !direct && matches.length > 0 && (matches.length !== 1 || plan === undefined || plan.cardId !== purchase.cardId
    || plan.installmentNumber !== purchase.installmentNumber || plan.totalInstallments !== purchase.totalInstallments);
  const changed = direct && stored.decision === "third-party" && !sameBasis(stored.basis, purchaseResponsibilityBasis(purchase));
  const needsReview = hasAttribution && (bank === undefined || purchase.cardId === null || !bank.current || bank.currency !== "BRL" || bank.kind !== "purchase"
    || gross === null || gross <= 0n || bank.month === null || amount > gross || incompatibleOverride || changed || invalidPlan)
    || !direct && matches.length > 1;
  return { decision, basis, label, thirdPartyCents: amount, personalCents: gross === null || needsReview ? null : gross - amount,
    needsReview, revision: stored?.revision ?? 0, fingerprint, planId: direct ? null : plan?.planId ?? null };
}

/** Totals of known API rows only. Callers must prove membership in their gross invoice/projection before subtracting. */
export function calculateCardResponsibilities(purchases: readonly PurchaseView[], month: string): CardResponsibilityTotal[] {
  const totals = new Map<string, CardResponsibilityTotal>();
  const seen = new Set<string>();
  for (const purchase of purchases) {
    const bank = purchase.bankObservation;
    if (purchase.origin !== "api" || purchase.cardId === null || bank === undefined || bank.month !== month
      || !bank.current || bank.currency !== "BRL" || bank.kind === "payment" || bank.amountCents === null) continue;
    const key = identity(purchase);
    if (seen.has(key)) throw new DomainError("purchase_responsibility_duplicate", "Uma compra aparece mais de uma vez na composição da fatura.");
    seen.add(key);
    const total = totals.get(purchase.cardId) ?? { cardId: purchase.cardId, month, grossCents: 0n, thirdPartyCents: 0n,
      personalCents: 0n, needsReview: false, transactionIds: [] };
    const responsibility = purchase.responsibility;
    total.grossCents += bank.amountCents;
    const invalid = responsibility !== undefined && (responsibility.thirdPartyCents < 0n
      || responsibility.thirdPartyCents > 0n && (bank.kind !== "purchase" || responsibility.thirdPartyCents > bank.amountCents));
    if (responsibility && !responsibility.needsReview && !invalid) total.thirdPartyCents += responsibility.thirdPartyCents;
    total.needsReview ||= (responsibility?.needsReview ?? false) || invalid || bank.kind === "unknown";
    total.transactionIds.push(purchase.id);
    total.personalCents = total.needsReview ? null : total.grossCents - total.thirdPartyCents;
    totals.set(purchase.cardId, total);
  }
  return [...totals.values()].sort((a, b) => a.cardId.localeCompare(b.cardId));
}

export function personalSpendingAmount(purchase: PurchaseView): bigint | null {
  if (purchase.amountCents === null || purchase.responsibility?.needsReview) return null;
  const thirdParty = purchase.kind === "purchase" ? purchase.responsibility?.thirdPartyCents ?? 0n : 0n;
  return thirdParty < 0n || purchase.kind === "purchase" && thirdParty > purchase.amountCents ? null : purchase.amountCents - thirdParty;
}
