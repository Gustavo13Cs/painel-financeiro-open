import { describe, expect, it } from "vitest";
import { excludeCancelledPreviewReferences, type CancelledPreviewReference } from "@/modules/banking/domain/cancelled-preview";
import type { StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const preview = (changes: Partial<StoredBankOpenPreview> = {}): StoredBankOpenPreview => ({
  sourceId: id(1), accountId: id(2), accountLabel: "Cartão fictício", periodKey: "2027-01",
  totalCents: 10_005n, reportedTotal: "100.05", roundedToCents: false, transactionIds: [id(3), id(4)], excludedPaymentCount: 0,
  observedAt: new Date("2026-12-01T12:00:00Z"), observedVersion: 4, resolvedBillId: null, expectedClosingDate: null, ...changes,
});
const reference = (changes: Partial<CancelledPreviewReference> = {}): CancelledPreviewReference => ({
  sourceId: id(1), accountId: id(2), transactionId: id(3), amountCents: 4_000n, reportedAmount: "40.00", currency: "BRL",
  kind: "purchase", observedVersion: 4, ...changes,
});
const observations = () => [reference(), reference({ transactionId: id(4), reportedAmount: "60.05", amountCents: 6_005n })];

describe("prévias ajustadas por referências canceladas explicitamente", () => {
  it("retira a identidade exata uma vez e mantém a entrada original intacta", () => {
    const original = preview();
    const adjusted = excludeCancelledPreviewReferences(original, [reference(), reference()], observations());
    expect(adjusted).toMatchObject({ totalCents: 6_005n, reportedTotal: "60.05", transactionIds: [id(4)], excludedCancelledCount: 1,
      originalTotalCents: 10_005n, originalReportedTotal: "100.05" });
    expect(original).toEqual(preview());
    expect(excludeCancelledPreviewReferences(adjusted, [reference()], observations())).toEqual(adjusted);
  });

  it("soma o decimal original antes de arredondar, inclusive meio centavo", () => {
    const adjusted = excludeCancelledPreviewReferences(preview({ totalCents: 1n, reportedTotal: "0.01", roundedToCents: false }),
      [reference({ amountCents: 1n, reportedAmount: "0.005" })], [reference({ amountCents: 1n, reportedAmount: "0.005" }), reference({ transactionId: id(4), amountCents: 1n, reportedAmount: "0.005" })]);
    expect(adjusted).toMatchObject({ totalCents: 1n, reportedTotal: "0.005", roundedToCents: true, excludedCancelledCount: 1 });
  });

  it("conserva uma prévia parcial zero quando todas as referências foram retiradas", () => {
    const adjusted = excludeCancelledPreviewReferences(preview({ totalCents: 4_000n, reportedTotal: "40", transactionIds: [id(3)] }), [reference()], [reference()]);
    expect(adjusted).toMatchObject({ totalCents: 0n, reportedTotal: "0", transactionIds: [], excludedCancelledCount: 1 });
  });

  it.each([reference({ sourceId: id(5) }), reference({ accountId: id(5) }), reference({ transactionId: id(5) })])(
    "não confunde fonte, conta ou outra transação", other => {
      const original = preview();
      expect(excludeCancelledPreviewReferences(original, [other], observations())).toEqual(original);
    },
  );

  it.each([reference({ observedVersion: 3 }), reference({ currency: "USD" }), reference({ kind: "refund" }),
    reference({ reportedAmount: null }), reference({ reportedAmount: "-40" }), reference({ reportedAmount: "NaN" }),
    reference({ amountCents: 3_999n }), reference({ reportedAmount: "1e-9999", amountCents: 0n })])(
    "preserva o parcial quando a referência cancelada não permite ajuste confiável", unreliable => {
      const original = preview();
      expect(excludeCancelledPreviewReferences(original, [unreliable], observations())).toEqual({ ...original, cancelledAdjustmentNeedsReview: true });
    },
  );

  it("não aplica uma exclusão parcial se outra referência exige revisão", () => {
    const original = preview();
    expect(excludeCancelledPreviewReferences(original, [reference(), reference({ transactionId: id(4), observedVersion: 3 })], observations()))
      .toEqual({ ...original, cancelledAdjustmentNeedsReview: true });
  });

  it("mantém uma prévia já vinculada a uma fatura oficial", () => {
    const original = preview({ resolvedBillId: id(9) });
    expect(excludeCancelledPreviewReferences(original, [reference()], observations())).toEqual(original);
  });

  it("não retira novamente uma compra quando a mesma prévia já contém crédito ou estorno", () => {
    const original = preview({ totalCents: 6_005n, reportedTotal: "60.05", transactionIds: [id(3), id(4), id(6)] });
    const context = [reference(), reference({ transactionId: id(4), reportedAmount: "-40.00", amountCents: -4_000n, kind: "refund" }),
      reference({ transactionId: id(6), reportedAmount: "60.05", amountCents: 6_005n })];
    expect(excludeCancelledPreviewReferences(original, [reference()], context)).toEqual({ ...original, cancelledAdjustmentNeedsReview: true });
  });

  it("precisa conhecer todos os IDs do parcial e seu valor decimal no mesmo snapshot", () => {
    const original = preview();
    for (const context of [[reference()], [reference(), reference({ transactionId: id(4), observedVersion: 3 })],
      [reference(), reference({ transactionId: id(4), reportedAmount: "60.051", amountCents: 6_005n })]]) {
      expect(excludeCancelledPreviewReferences(original, [reference()], context)).toEqual({ ...original, cancelledAdjustmentNeedsReview: true });
    }
  });
});
