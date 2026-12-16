import { describe, expect, it } from "vitest";
import { attachPreviewCheck, previewCheckFingerprint } from "@/modules/banking/domain/preview-check";

const preview = { accountId: "fictitious-account", accountLabel: "Cartão fictício", periodKey: "2027-01", totalCents: 12000n,
  reportedTotal: "120.00", roundedToCents: false, transactionIds: ["a", "b"], excludedPaymentCount: 1 };
const check = { totalCents: 13000n, basisFingerprint: previewCheckFingerprint(preview), checkedOn: "2026-12-01", revision: 1 };
describe("conferência de total aberto", () => {
  it("mantém base material estável quando muda só a ordem de recebimento", () => {
    expect(previewCheckFingerprint({ ...preview, transactionIds: ["b", "a"] })).toBe(check.basisFingerprint);
    expect(attachPreviewCheck(preview, check, true).check).toMatchObject({ current: true, matchedByApi: false });
  });
  it("mudança de valor, membros, conta ou período exige nova conferência", () => {
    for (const changes of [{ totalCents: 12001n }, { transactionIds: ["a", "c"] }, { accountId: "outro" }, { periodKey: "2027-02" }]) {
      expect(attachPreviewCheck({ ...preview, ...changes }, check, true).check?.current).toBe(false);
    }
    expect(attachPreviewCheck(preview, check, false).check?.current).toBe(false);
  });
  it("API que alcança o total confirmado passa a mostrar o próprio retorno", () => {
    expect(attachPreviewCheck({ ...preview, totalCents: 13000n }, check, true).check).toMatchObject({ current: false, matchedByApi: true });
  });
  it("conferência removida mantém histórico sem substituir a API", () => {
    expect(attachPreviewCheck(preview, { ...check, active: false, revision: 2 }, true).check)
      .toMatchObject({ active: false, revision: 2, current: false, matchedByApi: false });
  });
});
