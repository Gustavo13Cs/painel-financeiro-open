import { describe, expect, it } from "vitest";
import { configuredSheetSources } from "@/modules/sheets/application/source-config";

const source = { spreadsheetId: "fictitious-spreadsheet-id-2027", year: 2027, sheetId: 10, tabTitle: "Gastos Mensais", label: "Planejamento fictício" };
describe("configuração privada das fontes", () => {
  it("não adivinha arquivos quando a configuração está ausente", () => { expect(configuredSheetSources({})).toEqual([]); });
  it("aceita até dez fontes anuais distintas e recusa duplicatas ou excesso", () => {
    expect(configuredSheetSources({ GOOGLE_SHEETS_SOURCES_JSON: JSON.stringify([source]) })).toEqual([source]);
    const multiYear = Array.from({ length: 10 }, (_, index) => ({
      ...source,
      spreadsheetId: `fictitious-spreadsheet-id-${2026 + index}`,
      year: 2026 + index,
      label: `Planejamento fictício ${2026 + index}`,
    }));
    expect(configuredSheetSources({ GOOGLE_SHEETS_SOURCES_JSON: JSON.stringify(multiYear) })).toEqual(multiYear);
    expect(() => configuredSheetSources({ GOOGLE_SHEETS_SOURCES_JSON: JSON.stringify([source, source]) })).toThrow();
    expect(() => configuredSheetSources({
      GOOGLE_SHEETS_SOURCES_JSON: JSON.stringify([...multiYear, { ...source, spreadsheetId: "fictitious-spreadsheet-id-2036", year: 2036 }]),
    })).toThrow();
  });
  it.each(["{}", "[]", "not json", JSON.stringify([{ ...source, extra: "untrusted" }]), JSON.stringify([{ ...source, tabTitle: "Other" }])])("recusa configuração inválida", (value) => {
    expect(() => configuredSheetSources({ GOOGLE_SHEETS_SOURCES_JSON: value })).toThrow();
  });
});
