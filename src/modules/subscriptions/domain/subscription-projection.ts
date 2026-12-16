import type { PersonalCardProjection } from "@/modules/overview/domain/personal-card-projection";
import type { SubscriptionOccurrence } from "./subscription";
type Commitment = { cardId: string; amountCents: bigint; needsReview: boolean };
type ProjectionInput = { occurrences: readonly SubscriptionOccurrence[]; projections: readonly PersonalCardProjection[]; installments: readonly Commitment[];
  composition: readonly { cardId: string; personalCents: bigint; complete: boolean }[] };
export function projectSubscriptionCommitments(input: ProjectionInput): { projections: PersonalCardProjection[]; commitments: Commitment[]; notices: string[] } {
  const projections = input.projections.map(row => ({ ...row }));
  const commitments = new Map(input.installments.map(row => [row.cardId, { ...row }]));
  const notices = new Set<string>();
  for (const cardId of new Set(input.occurrences.map(row => row.cardId))) {
    const occurrences = input.occurrences.filter(row => row.cardId === cardId);
    if (occurrences.some(row => row.state === "review")) notices.add("Uma assinatura tem cobrança ou divisão a conferir. A previsão incerta não foi acrescentada ao cartão.");
    const valid = occurrences.filter(row => row.state !== "review");
    const projection = projections.find(row => row.cardId === cardId);
    const missing = valid.filter(row => row.state === "expected").reduce((sum, row) => sum + row.personalCents, 0n);
    if (projection?.invoiceId !== null && projection?.invoiceId !== undefined) {
      if (missing > 0n) notices.add("Uma assinatura prevista não foi identificada na fatura fechada. O total oficial foi preservado; confira o mês de cobrança.");
      continue;
    }
    if (projection?.needsReview) { notices.add("Confira a composição do cartão antes de acrescentar assinaturas previstas."); continue; }
    const composition = input.composition.find(row => row.cardId === cardId);
    if (composition && !composition.complete) { notices.add("A composição do cartão está incompleta; assinaturas ainda não identificadas aguardam conferência."); continue; }
    const installment = commitments.get(cardId);
    const subscriptionTotal = valid.reduce((sum, row) => sum + row.personalCents, 0n);
    const detailedFloor = (composition?.personalCents ?? 0n) + missing;
    // A detailed net total already contains credits and observed installments.
    // Without identities proving an extra installment is absent, keep that net
    // composition and leave the existing installment floor to its own policy.
    const independentFloor = composition ? detailedFloor : (installment?.needsReview ? 0n : installment?.amountCents ?? 0n) + subscriptionTotal;
    const floor = independentFloor > detailedFloor ? independentFloor : detailedFloor;
    const total = projection && projection.amountCents > floor ? projection.amountCents : floor;
    const positive = total > 0n ? total : 0n;
    commitments.set(cardId, { cardId, amountCents: installment && installment.amountCents > positive ? installment.amountCents : positive, needsReview: installment?.needsReview ?? false });
    if (projection) projection.amountCents = total;
  }
  return { projections, commitments: [...commitments.values()], notices: [...notices] };
}
