import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BankSource, StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";

const mocks = vi.hoisted(() => ({ form: vi.fn(() => null) }));
vi.mock("@/app/(privado)/faturas/preview-check-form", () => ({ PreviewCheckForm: mocks.form }));
import { PreviewTotal } from "@/app/(privado)/faturas/preview-check-control";

const source: BankSource = { id: "00000000-0000-4000-8000-000000000111", institution: "nubank",
  itemId: "00000000-0000-4000-8000-000000000112", lastAttempt: new Date(), lastSuccessfulSync: new Date(), lastError: null, lastCompletedVersion: 3 };
const preview: StoredBankOpenPreview = { sourceId: source.id, accountId: "00000000-0000-4000-8000-000000000222",
  accountLabel: "Cartão fictício", periodKey: "2027-01", totalCents: 20_000n, reportedTotal: "200.00", roundedToCents: false,
  transactionIds: ["00000000-0000-4000-8000-000000000333"], excludedPaymentCount: 0,
  observedAt: new Date(), observedVersion: 3, resolvedBillId: null, expectedClosingDate: null, checkFingerprint: "a".repeat(64),
  check: { totalCents: 23_456n, basisFingerprint: "a".repeat(64), checkedOn: "2027-01-10", revision: 2, current: true, matchedByApi: false } };
function render(changes: Partial<StoredBankOpenPreview> = {}, selectedSource = source) {
  return renderToStaticMarkup(createElement(PreviewTotal, { source: selectedSource, preview: { ...preview, ...changes } })).replaceAll("&nbsp;", " ");
}
beforeEach(() => mocks.form.mockClear());

describe("total conferido e parcial recebido na mesma prévia", () => {
  it("dá prioridade ao total conferido atual e mostra origem/diferença sem fabricar compra", () => {
    const markup = render();
    expect(markup).toContain("Total conferido no aplicativo");
    expect(markup).toMatch(/<strong>R\$\s234,56<\/strong>/u);
    expect(markup).toMatch(/Parcial recebido da conexão: R\$\s200,00/u);
    expect(markup).toMatch(/R\$\s34,56 a mais no aplicativo/u);
    expect(markup).toContain("A diferença não cria uma compra");
  });
  it("conserva o parcial bruto e a retirada local como informações distintas", () => {
    const markup = render({ originalTotalCents: 20_000n, originalReportedTotal: "200.00", totalCents: 18_000n,
      reportedTotal: "180.00", excludedCancelledCount: 1 });
    expect(markup).toMatch(/<strong>R\$\s234,56<\/strong>/u);
    expect(markup).toMatch(/Parcial recebido da conexão: R\$\s200,00/u);
    expect(markup).toMatch(/Após retiradas por cancelamento: R\$\s180,00 \(ajuste local\)/u);
  });
  it("fonte com erro não usa a conferência como total atual mesmo se um estado anterior disser current", () => {
    const markup = render({}, { ...source, lastError: "pluggy_unavailable" });
    expect(markup).toMatch(/<strong>R\$\s200,00<\/strong>/u);
    expect(markup).toContain("Último total conferido");
    expect(mocks.form).toHaveBeenCalledWith(expect.objectContaining({ canSave: false, hasCheck: true }), undefined);
  });
  it("mudança da prévia deixa o total manual no histórico e usa o novo parcial", () => {
    const markup = render({ totalCents: 25_000n, reportedTotal: "250.00", check: { ...preview.check!, current: false } });
    expect(markup).toMatch(/<strong>R\$\s250,00<\/strong>/u);
    expect(markup).toContain("A prévia mudou");
    expect(markup).not.toContain("Total conferido no aplicativo");
  });
  it("quando a API alcança o valor, mostra a coincidência sem manter uma substituição antiga", () => {
    const markup = render({ totalCents: 23_456n, reportedTotal: "234.56", check: { ...preview.check!, current: false, matchedByApi: true } });
    expect(markup).toMatch(/<strong>R\$\s234,56<\/strong>/u);
    expect(markup).toContain("A conexão já informa esse total");
  });
  it.each([{ periodKey: "unassigned" }, { resolvedBillId: "00000000-0000-4000-8000-000000000444" }, { observedVersion: 2 }])(
    "não oferece cadastro para prévia sem período, resolvida ou desatualizada: %o", changes => {
      render({ ...changes, check: undefined });
      expect(mocks.form).not.toHaveBeenCalled();
    },
  );
  it("zero conferido é um valor informado e não volta silenciosamente ao parcial", () => {
    expect(render({ check: { ...preview.check!, totalCents: 0n } })).toMatch(/<strong>R\$\s0,00<\/strong>/u);
  });
});
