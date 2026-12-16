import { describe, expect, it } from "vitest";
import { sheetProjectionBaseline } from "@/modules/sheets/domain/sheet-projection";

const exported = { key: "cartao", amountCents: 50000n, state: "synced", writable: true,
  projectionBaselineCents: 30000n, projectionWrittenCents: 50000n };
describe("base manual de uma projeção exportada", () => {
  it("usa o planejamento original em vez de realimentar o próprio valor exportado", () => {
    expect(sheetProjectionBaseline(exported)).toBe(30000n);
    expect(sheetProjectionBaseline({ key: "cartao", amountCents: 50000n, state: "synced" })).toBe(50000n);
  });
  it.each([{ state: "pending" }, { state: "conflict" }, { amountCents: 65000n }, { writable: false }, { key: "agua" },
    { projectionBaselineCents: null }, { projectionWrittenCents: null }, { projectionBaselineCents: -1n }])("não substitui um valor manual, incerto ou com recibo inválido: %o", change => {
    const cell = { ...exported, ...change };
    expect(sheetProjectionBaseline(cell)).toBe(cell.amountCents);
  });
  it("preserva centavos grandes sem conversão para ponto flutuante", () => {
    expect(sheetProjectionBaseline({ ...exported, projectionBaselineCents: 9007199254740993n,
      amountCents: 9007199254740994n, projectionWrittenCents: 9007199254740994n })).toBe(9007199254740993n);
  });
});
