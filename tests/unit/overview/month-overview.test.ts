import { describe, expect, it } from "vitest";
import { calculateMonthOverview, type MonthOverviewInput } from "@/modules/overview/domain/month-overview";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";

const month = "2027-01";
function input(changes: Partial<MonthOverviewInput> = {}): MonthOverviewInput {
  return {
    month, cells: SHEET_COLUMNS.map(column => ({
      month, key: column.key, label: column.label, categoryId: column.key, kind: column.kind, state: "synced",
      amountCents: column.key === "salario" ? 500_000n : column.key === "cartao" ? 200_000n : 10_000n,
    })), manualIncomeCents: 1_000n, manualBills: [], statements: [], previews: [], settings: [],
    sources: ["nubank", "mercado-pago"].map((institution, position) => ({ id: `source-${position}`,
      institution: institution as "nubank" | "mercado-pago", lastSuccessfulSync: new Date("2027-01-02T12:00:00Z"),
      lastError: null, lastCompletedVersion: 3 })), ...changes,
  };
}
function statement(position = 0, changes: Partial<MonthOverviewInput["statements"][number]> = {}): MonthOverviewInput["statements"][number] {
  return { sourceId: `source-${position}`, accountId: `account-${position}`, billId: `bill-${position}`,
    accountLabel: "Cartão fictício", totalCents: 30_000n + BigInt(position) * 10_000n,
    currency: "BRL", dueDate: `${month}-10`, closingDate: "2026-12-28", observedVersion: 3, ...changes };
}
function preview(position = 0, changes: Partial<MonthOverviewInput["previews"][number]> = {}): MonthOverviewInput["previews"][number] {
  return { sourceId: `source-${position}`, accountId: `account-${position}`, accountLabel: "Cartão fictício",
    totalCents: 12_345n, periodKey: month, observedVersion: 3, resolvedBillId: null, expectedClosingDate: `${month}-03`, ...changes };
}
function bill(changes: Partial<MonthOverviewInput["manualBills"][number]> = {}): MonthOverviewInput["manualBills"][number] {
  return { id: "manual-bill", description: "Água", categoryId: "agua", amountCents: 10_000n,
    dueDate: `${month}-10`, paidCents: 2_000n, ...changes };
}
const official = () => ({ statements: [statement(), statement(1)], settings: [{ key: "other-cards", amountCents: 0n }] });

describe("projeção unificada do mês", () => {
  it("usa receitas e despesas Sheets uma vez e mantém Cartão como provisão sem ratear APIs", () => {
    const result = calculateMonthOverview(input());
    expect(result.summary).toEqual({ incomeCents: 511_000n, projectedExpenseCents: 270_000n,
      projectedSurplusCents: 241_000n, coverage: "incomplete" });
    expect(result.cardTotalCents).toBe(200_000n);
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardNeedsReview).toBe(true);
    expect(result.plannedRows).toHaveLength(7);
    expect(result.plannedRows.every(row => !row.payable && row.dueDate === null && row.paidCents === null)).toBe(true);
    expect(result.notices.join(" ")).toContain("demais cartões");
  });

  it("conta despesa manual adicional mesmo com nome, categoria e valor iguais à planilha", () => {
    const result = calculateMonthOverview(input({ manualBills: [bill()] }));
    expect(result.plannedRows.filter(row => row.categoryId === "agua")).toHaveLength(2);
    expect(result.summary.projectedExpenseCents).toBe(280_000n);
    expect(result.plannedRows.find(row => row.manualBillId === "manual-bill"))
      .toMatchObject({ source: "manual", payable: true, dueDate: `${month}-10`, paidCents: 2_000n });
    expect(result.notices.join(" ")).toContain("despesas adicionais");
  });

  it("preserva contas anteriores em aberto na lista sem transferir a despesa para o mês atual", () => {
    const result = calculateMonthOverview(input({ manualBills: [bill({ dueDate: "2026-12-10" }),
      bill({ id: "paid-old", dueDate: "2026-12-10", paidCents: 10_000n }), bill({ id: "future", dueDate: "2027-02-10" })] }));
    expect(result.plannedRows.filter(row => row.manualBillId !== null)).toEqual([
      expect.objectContaining({ manualBillId: "manual-bill", includedInSummary: false, dueDate: "2026-12-10" }),
    ]);
    expect(result.summary.projectedExpenseCents).toBe(270_000n);
  });

  it("override manual por chave substitui valor Sheets, incluindo zero, sem inventar vencimento", () => {
    const result = calculateMonthOverview(input({ settings: [{ key: "agua", amountCents: 0n },
      { key: "salario", amountCents: 0n }, { key: "ganhos-extras", amountCents: 123n }, { key: "cartao", amountCents: 0n }] }));
    expect(result.summary).toEqual({ incomeCents: 1_123n, projectedExpenseCents: 60_000n,
      projectedSurplusCents: -58_877n, coverage: "complete" });
    expect(result.plannedRows.find(row => row.key === "agua"))
      .toMatchObject({ amountCents: 0n, source: "manual-override", dueDate: null, payable: false });
    expect(result.cardBasis).toBe("manual-override");
    expect(result.cardNeedsReview).toBe(false);
  });

  it("ambas APIs oficiais não substituem Cartão enquanto demais cartões não foi informado", () => {
    const result = calculateMonthOverview(input({ statements: official().statements }));
    expect(result.cardRows).toHaveLength(2);
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
    expect(result.cardTotalCents).toBe(200_000n);
    expect(result.cardNeedsReview).toBe(true);
  });

  it.each([0n, 5_000n])("substitui provisão por APIs oficiais mais montante explícito dos demais cartões: %s", amountCents => {
    const result = calculateMonthOverview(input({ ...official(), settings: [{ key: "other-cards", amountCents }] }));
    expect(result.cardBasis).toBe("apis-and-other-cards");
    expect(result.cardTotalCents).toBe(70_000n + amountCents);
    expect(result.summary.projectedExpenseCents).toBe(140_000n + amountCents);
    expect(result.summary.coverage).toBe("complete");
    expect(result.cardRows.every(row => row.includedInCardTotal)).toBe(true);
    expect(result.cardNeedsReview).toBe(false);
    expect(result.notices.join(" ")).toContain("cobertura esperada");
  });

  it("API negativa é crédito em cartões e não cria uma nova receita", () => {
    const result = calculateMonthOverview(input({ ...official(), statements: [statement(0, { totalCents: -1_000n }), statement(1)] }));
    expect(result.cardTotalCents).toBe(39_000n);
    expect(result.summary.incomeCents).toBe(511_000n);
    expect(result.summary.projectedExpenseCents).toBe(109_000n);
  });

  it("não reduz provisão com apenas uma instituição coberta", () => {
    const result = calculateMonthOverview(input({ ...official(), statements: [statement()] }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardTotalCents).toBe(200_000n);
    expect(result.cardNeedsReview).toBe(true);
  });

  it.each(["stale", "error", "never-synced"])("mantém fallback quando a fonte oficial não está atual: %s", state => {
    const original = input(official());
    const sources = original.sources.map((source, position) => position === 1 ? { ...source,
      lastError: state === "error" ? "bank_sync_failed" : null,
      lastSuccessfulSync: state === "never-synced" ? null : source.lastSuccessfulSync,
      lastCompletedVersion: state === "stale" ? 4 : source.lastCompletedVersion } : source);
    const result = calculateMonthOverview({ ...original, sources });
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardRows.find(row => row.institution === "mercado-pago")?.current).toBe(false);
  });

  it("prévia atual das duas fontes continua parcial e não substitui o total agregado", () => {
    const result = calculateMonthOverview(input({ ...official(), statements: [], previews: [preview(), preview(1)] }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardRows.every(row => row.kind === "preview" && row.needsReview && !row.includedInCardTotal)).toBe(true);
    expect(result.cardRows.every(row => row.dueDate === null && row.closingDate === null)).toBe(true);
    expect(result.summary.coverage).toBe("incomplete");
  });

  it("fatura e prévia sem vínculo da mesma conta exigem revisão e nunca são somadas", () => {
    const result = calculateMonthOverview(input({ ...official(), previews: [preview()] }));
    expect(result.cardRows.filter(row => row.accountId === "account-0").every(row => row.needsReview)).toBe(true);
    expect(result.cardTotalCents).toBe(200_000n);
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
    expect(result.notices.join(" ")).toContain("não foram somados");
  });

  it("ignora prévia já resolvida por vínculo oficial sem excluir a fatura publicada", () => {
    const result = calculateMonthOverview(input({ ...official(), previews: [preview(0, { resolvedBillId: "bill-0" })] }));
    expect(result.cardRows).toHaveLength(2);
    expect(result.cardRows.every(row => row.kind === "closed")).toBe(true);
    expect(result.cardTotalCents).toBe(70_000n);
  });

  it("prévia sem período confirmado permanece fora da soma mesmo com fechamento manual informado", () => {
    const result = calculateMonthOverview(input({ ...official(), previews: [preview(0, { periodKey: "unassigned", expectedClosingDate: "2026-12-02" })] }));
    expect(result.cardBasis).toBe("sheet-fallback");
    expect(result.cardRows.find(row => row.kind === "preview"))
      .toMatchObject({ dueDate: null, closingDate: null, expectedClosingDate: "2026-12-02", includedInCardTotal: false });
  });

  it("seleciona oficiais pelo vencimento e prévias pelo período, nunca pelo fechamento", () => {
    const result = calculateMonthOverview(input({ ...official(), statements: [statement(), statement(1, { dueDate: "2027-02-10", closingDate: "2027-01-02" })],
      previews: [preview(1, { periodKey: "2027-03" })] }));
    expect(result.cardRows).toHaveLength(1);
    expect(result.cardRows[0]?.closingDate).toBe("2026-12-28");
    expect(result.cardBasis).toBe("sheet-fallback");
  });

  it("override total vence mesmo com APIs incompletas e mantém breakdown não aditivo", () => {
    const result = calculateMonthOverview(input({ statements: [statement()], previews: [preview()],
      settings: [{ key: "cartao", amountCents: 99_999n }] }));
    expect(result.cardTotalCents).toBe(99_999n);
    expect(result.cardBasis).toBe("manual-override");
    expect(result.cardNeedsReview).toBe(false);
    expect(result.cardRows.every(row => !row.includedInCardTotal)).toBe(true);
  });

  it("observação de moeda ou fonte alheia impede declarar cobertura integral sem formatá-la em reais", () => {
    for (const extra of [statement(0, { billId: "usd", currency: "USD" }), statement(0, { billId: "other", sourceId: "retired-source" })]) {
      const result = calculateMonthOverview(input({ ...official(), statements: [...official().statements, extra] }));
      expect(result.cardRows).toHaveLength(2);
      expect(result.cardBasis).toBe("sheet-fallback");
    }
  });

  it("não usa estado de uma fonte substituída para rebaixar override explícito ou APIs prioritárias", () => {
    const original = input(official());
    const cells = original.cells.map(cell => ["agua", "cartao"].includes(cell.key) ? { ...cell, state: "conflict" as const } : cell);
    const result = calculateMonthOverview({ ...original, cells, settings: [...original.settings, { key: "agua", amountCents: 20n }] });
    expect(result.summary.coverage).toBe("complete");
    expect(result.cardBasis).toBe("apis-and-other-cards");
    const unresolved = calculateMonthOverview({ ...original, cells });
    expect(unresolved.summary.coverage).toBe("incomplete");
  });

  it("API substitui célula Cartão ausente, mas ausência de planejamento direto continua explícita", () => {
    const original = input(official());
    const withoutCard = calculateMonthOverview({ ...original, cells: original.cells.filter(cell => cell.key !== "cartao") });
    expect(withoutCard.cardTotalCents).toBe(70_000n);
    expect(withoutCard.summary.coverage).toBe("complete");
    const missingDirect = calculateMonthOverview({ ...original, cells: [] });
    expect(missingDirect.summary.coverage).toBe("incomplete");
    expect(missingDirect.notices.join(" ")).toContain("não foi ativado");
  });

  it("sem qualquer total de Cartão não apresenta zero como cobertura confirmada", () => {
    const original = input();
    const result = calculateMonthOverview({ ...original, cells: original.cells.filter(cell => cell.key !== "cartao") });
    expect(result.cardTotalCents).toBe(0n);
    expect(result.cardBasis).toBe("unavailable");
    expect(result.cardNeedsReview).toBe(true);
    expect(result.summary.coverage).toBe("incomplete");
  });

  it("antes de 2027 mantém somente o ledger manual e ignora as integrações", () => {
    const result = calculateMonthOverview(input({ month: "2026-12", manualIncomeCents: 50_000n,
      manualBills: [bill({ dueDate: "2026-12-10", paidCents: 10_000n })], ...official(),
      previews: [preview()], settings: [{ key: "cartao", amountCents: 999_999n }] }));
    expect(result.unified).toBe(false);
    expect(result.summary).toEqual({ incomeCents: 50_000n, projectedExpenseCents: 10_000n,
      projectedSurplusCents: 40_000n, coverage: "complete" });
    expect(result.plannedRows).toHaveLength(1);
    expect(result.cardRows).toEqual([]);
    expect(result.cardBasis).toBe("legacy");
  });

  it("preserva precisão acima de 2^53 e não altera objetos de entrada", () => {
    const original = input({ manualIncomeCents: 9_007_199_254_740_993n,
      settings: [{ key: "cartao", amountCents: 9_007_199_254_740_991n }], previews: [preview()] });
    const before = structuredClone(original);
    const result = calculateMonthOverview(original);
    expect(result.summary.projectedSurplusCents).toBe(440_002n);
    expect(original).toEqual(before);
  });

  it.each(["cells", "manualBills", "statements", "settings"] as const)("recusa identidade duplicada em %s em vez de contar duas vezes", field => {
    const original = input(official());
    const duplicate = field === "manualBills" ? [bill(), bill()] : [...original[field], original[field][0]!];
    expect(() => calculateMonthOverview({ ...original, [field]: duplicate })).toThrow(expect.objectContaining({ code: "overview_invalid_data" }));
  });

  it("valida data e saldo manual, montantes e chaves de override sem inferir correções", () => {
    for (const changes of [{ manualBills: [bill({ dueDate: "2027-02-29" })] }, { manualBills: [bill({ paidCents: 10_001n })] },
      { settings: [{ key: "unknown", amountCents: 1n }] }, { settings: [{ key: "cartao", amountCents: -1n }] }]) {
      expect(() => calculateMonthOverview(input(changes))).toThrow();
    }
  });
});
