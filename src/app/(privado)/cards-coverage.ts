import type { CardsWorkspace } from "@/modules/cards/application/cards-repository";

/** The stored confirmation remains available for auditing; a changed registry needs a new confirmation. */
export function cardCoverageConfirmed(workspace: Pick<CardsWorkspace, "cards" | "coverage">): boolean {
  const ids = new Set(workspace.coverage.cardIds);
  return workspace.coverage.confirmed && workspace.cards.length > 0
    && ids.size === workspace.coverage.cardIds.length && ids.size === workspace.cards.length
    && workspace.cards.every(card => ids.has(card.id));
}
