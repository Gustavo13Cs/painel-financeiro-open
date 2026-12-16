import type { InstallmentPlan, InstallmentWorkspace } from "@/modules/installments/domain/installment-plan";
import { shiftInstallmentMonth } from "@/modules/installments/domain/installment-plan";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";

type ForecastResponsibility = { planId: string; thirdPartyCents: bigint; needsReview: boolean };
type PlanProof = { plan: InstallmentPlan; anchor: PurchaseView | undefined; valid: boolean };
const identity = (purchase: PurchaseView) => `${purchase.sourceId}/${purchase.accountId}/${purchase.id}`;

function bankDate(purchase: PurchaseView | undefined): string | null {
  const date = purchase?.bankObservation?.purchaseDate;
  if (!date) return null;
  try { return parseLocalDate(date); } catch { return null; }
}

function compatible(purchase: PurchaseView): boolean {
  const bank = purchase.bankObservation;
  return purchase.origin === "api" && purchase.cardId !== null && purchase.sourceId !== null && purchase.accountId !== null
    && bank !== undefined && bank.current && bank.currency === "BRL" && bank.kind === "purchase"
    && bank.amountCents !== null && bank.amountCents > 0n && bank.month !== null
    && purchase.amountCents === bank.amountCents && purchase.month === bank.month && purchase.kind === bank.kind
    && purchase.status === bank.status;
}

function anchorProof(plan: InstallmentPlan, purchases: readonly PurchaseView[], today: string): PlanProof {
  const anchors = purchases.filter(purchase => purchase.origin === "api" && (plan.sourceId !== null
    ? purchase.sourceId === plan.sourceId && purchase.accountId === plan.accountId && purchase.id === plan.transactionId
    : plan.manualPurchaseId !== null && purchase.linkedManualId === plan.manualPurchaseId));
  const anchor = anchors.length === 1 ? anchors[0] : undefined;
  const date = bankDate(anchor);
  const valid = anchor !== undefined && compatible(anchor) && !anchor.needsReview && !plan.needsReview
    && anchor.cardId === plan.cardId && anchor.bankObservation!.month === plan.anchorMonth
    && anchor.bankObservation!.amountCents === plan.installmentCents && anchor.installmentNumber === plan.anchorNumber
    && anchor.totalInstallments === plan.totalInstallments && date !== null && date <= today;
  return { plan, anchor, valid };
}

/** A possible planning correspondence is deliberately weaker than a canonical purchase link. */
function corresponds(proof: PlanProof, purchase: PurchaseView, month: string): boolean {
  const { plan, anchor } = proof;
  const number = purchase.installmentNumber;
  if (purchase.cardId !== plan.cardId || number === null || number <= plan.anchorNumber || number > plan.totalInstallments
    || purchase.totalInstallments !== plan.totalInstallments || purchase.bankObservation?.month !== month
    || purchase.bankObservation.amountCents !== plan.installmentCents
    || shiftInstallmentMonth(plan.anchorMonth, number - plan.anchorNumber) !== month) return false;
  const sourceId = anchor?.sourceId ?? plan.sourceId, accountId = anchor?.accountId ?? plan.accountId;
  if (sourceId !== null && sourceId !== undefined && purchase.sourceId !== sourceId
    || accountId !== null && accountId !== undefined && purchase.accountId !== accountId) return false;
  const date = bankDate(anchor), candidateDate = bankDate(purchase);
  return date === null || candidateDate === null || date === candidateDate;
}

function pending(purchase: PurchaseView, month: string): boolean {
  return compatible(purchase) && purchase.bankObservation!.status === "PENDING" && purchase.bankObservation!.billId === null
    && purchase.bankObservation!.month === month && purchase.apiBillId === null && !purchase.needsReview;
}

/**
 * Future preview planning only. No returned row changes a purchase responsibility or creates a bank link.
 * Membership is supplied by the exact preview; an explicit decision or link always wins.
 */
export function forecastInstallmentResponsibilities(input: {
  workspace: InstallmentWorkspace; purchases: readonly PurchaseView[]; members: readonly PurchaseView[];
  month: string; today: string;
}): ReadonlyMap<string, ForecastResponsibility> {
  const result = new Map<string, ForecastResponsibility>();
  const month = parseYearMonth(input.month), today = parseLocalDate(input.today);
  if (month <= today.slice(0, 7)) return result;
  const memberCards = new Set(input.members.map(purchase => purchase.cardId));
  const proofs = input.workspace.plans.filter(plan => memberCards.has(plan.cardId) && plan.active && !plan.anchorRefunded && !plan.previewWithdrawn)
    .map(plan => anchorProof(plan, input.purchases, today));
  const pendingRows = input.purchases.filter(purchase => memberCards.has(purchase.cardId) && pending(purchase, month));
  const candidatesByPlan = new Map<PlanProof, PurchaseView[]>();
  const proofsByCandidate = new Map<string, PlanProof[]>();
  for (const proof of proofs) {
    const candidates = pendingRows.filter(purchase => corresponds(proof, purchase, month));
    candidatesByPlan.set(proof, candidates);
    for (const candidate of candidates) {
      const key = identity(candidate);
      proofsByCandidate.set(key, [...(proofsByCandidate.get(key) ?? []), proof]);
    }
  }
  for (const purchase of input.members) {
    const responsibility = purchase.responsibility;
    if (!pending(purchase, month) || responsibility?.basis === "plan" || responsibility?.decision === "own"
      || responsibility?.decision === "third-party" || responsibility?.needsReview || purchase.linkedManualId !== null) continue;
    const matches = proofsByCandidate.get(identity(purchase)) ?? [];
    if (!matches.some(proof => (proof.plan.responsibility?.amountCents ?? 0n) > 0n)) continue;
    const proof = matches.length === 1 ? matches[0] : undefined;
    const amount = proof?.plan.responsibility?.amountCents ?? 0n;
    const forecasts = proof ? input.workspace.forecasts.filter(row => row.planId === proof.plan.id && row.number === purchase.installmentNumber && row.month === month) : [];
    const candidates = proof ? candidatesByPlan.get(proof) ?? [] : [];
    const valid = proof?.valid === true && matches.length === 1 && candidates.length === 1 && identity(candidates[0]!) === identity(purchase)
      && corresponds(proof, purchase, month)
      && forecasts.length === 1 && !forecasts[0]!.needsReview && forecasts[0]!.observedPurchaseId === null
      && bankDate(purchase) !== null && amount > 0n && amount <= proof.plan.installmentCents;
    result.set(purchase.id, { planId: proof?.plan.id ?? "", thirdPartyCents: valid ? amount : 0n, needsReview: !valid });
  }
  return result;
}
