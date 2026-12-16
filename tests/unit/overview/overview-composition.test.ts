import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { MonthOverview, MonthOverviewInput } from "@/modules/overview/domain/month-overview";
import type { MonthSetting } from "@/modules/overview/infrastructure/pg-month-settings";
import type { SheetStoredCell } from "@/modules/sheets/application/sheets-repository";
import type { SheetSyncService } from "@/modules/sheets/application/sheet-sync-service";
import { MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";
import { DomainError } from "@/shared/domain/domain-error";

const mocks = vi.hoisted(() => ({
  pool: vi.fn(), database: vi.fn(), budget: vi.fn(), bills: vi.fn(), settings: vi.fn(),
  sources: vi.fn(), bankSources: vi.fn(), source: vi.fn(), cells: vi.fn(), grant: vi.fn(),
  ensureYear: vi.fn(), edit: vi.fn(), statements: vi.fn(), previews: vi.fn(), calculate: vi.fn(),
  cards: vi.fn(), purchases: vi.fn(), planningSync: vi.fn(), planningOrigins: vi.fn(),
}));
vi.mock("pg", () => ({ Pool: class { constructor(options: unknown) { mocks.pool(options); } } }));
vi.mock("@/server/db/client", () => ({ createDatabase: mocks.database }));
vi.mock("@/modules/budget/infrastructure/pg-budget-repository", () => ({
  PgBudgetRepository: class { getMonth = mocks.budget; },
}));
vi.mock("@/modules/overview/infrastructure/pg-month-settings", () => ({
  PgMonthSettings: class { list = mocks.settings; },
}));
vi.mock("@/server/composition", () => ({ getFinanceServices: () => ({ bills: { list: mocks.bills } }) }));
vi.mock("@/server/sheets-composition", () => ({
  ensureSheetSources: mocks.sources,
  getSheetsRepository: () => ({ getSource: mocks.source, listCells: mocks.cells, getGrant: mocks.grant }),
  getSheetSyncService: () => ({ ensureYear: mocks.ensureYear, edit: mocks.edit }),
}));
vi.mock("@/server/bank-composition", () => ({
  ensureBankSources: mocks.bankSources,
  getBankRepository: () => ({ listStatements: mocks.statements, listOpenPreviews: mocks.previews }),
}));
vi.mock("@/modules/overview/domain/month-overview", () => ({ calculateMonthOverview: mocks.calculate }));
vi.mock("@/server/cards-composition", () => ({ getCardsWorkspace: mocks.cards }));
vi.mock("@/server/purchases-composition", () => ({ getPurchasesRepository: async () => ({ workspace: mocks.purchases }) }));
vi.mock("@/server/subscriptions-composition", () => ({ subscriptionWorkspace: async (_owner: unknown, purchases: unknown[]) => ({ subscriptions: [], occurrences: [], suggestions: [], purchases }) }));
vi.mock("@/server/installments-composition", () => ({ getInstallmentsRepository: async () => ({ workspace: async () => ({ totals: [] }) }) }));
vi.mock("@/server/planning-bills-composition", () => ({ getPlanningBillsRepository: async () => ({ needsReview: async () => false, sync: mocks.planningSync, listOrigins: mocks.planningOrigins }) }));

const context: OwnerContext = { ownerId: "overview-owner-ficticio" };
const sourceId = "00000000-0000-4000-8000-000000000007";
const month = "2027-01";
const today = "2027-01-03";
let composition: typeof import("@/server/overview-composition");

function cell(changes: Partial<SheetStoredCell> = {}): SheetStoredCell {
  return { sourceId, month, key: "cartao", label: "Cartão", kind: "expense", categoryId: "cartao",
    cell: "D2", amountCents: 1_000n, baseCents: 1_000n, remoteCents: 1_000n,
    writable: true, state: "synced", revision: 1, ...changes };
}
function overview(changes: Partial<MonthOverview> = {}): MonthOverview {
  return { month, unified: true, plannedRows: [], cardRows: [], cardTotalCents: 0n, cardNeedsReview: false,
    cardBasis: "sheet-fallback", cardExportEligible: false, notices: [],
    summary: { incomeCents: 0n, projectedExpenseCents: 0n, projectedSurplusCents: 0n, coverage: "incomplete" },
    ...changes };
}
function active(key = "agua", changes: Partial<MonthSetting> = {}): MonthSetting {
  return { key, amountCents: 2_000n, active: true, revision: 1, ...changes };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgresql://fictional:fictional@invalid.test/never-connected");
  mocks.database.mockReturnValue({});
  mocks.budget.mockResolvedValue({ incomeCents: 0n });
  mocks.bills.mockResolvedValue([]);
  mocks.purchases.mockImplementation(async (_owner: OwnerContext, selected: string) => ({ month: selected, directExpenses: [], purchases: [], targets: [], coverage: [], notices: [] }));
  mocks.cards.mockResolvedValue({ cards: [], invoices: [], linkedBillIds: [], notices: [], coverage: { confirmed: false, cardIds: [], revision: 0 } });
  mocks.settings.mockResolvedValue([]);
  mocks.planningOrigins.mockResolvedValue([]);
  mocks.sources.mockResolvedValue([{ id: sourceId, year: 2027 }]);
  mocks.bankSources.mockResolvedValue([]);
  mocks.source.mockResolvedValue({ id: sourceId, year: 2027 });
  mocks.cells.mockResolvedValue([cell()]);
  mocks.grant.mockResolvedValue({ refreshTokenCipher: "fictitious-cipher-never-opened" });
  mocks.ensureYear.mockResolvedValue({ activatedMonths: [] });
  mocks.statements.mockResolvedValue([]);
  mocks.previews.mockResolvedValue([]);
  mocks.calculate.mockImplementation((input: MonthOverviewInput) => overview({ month: input.month }));
  mocks.edit.mockResolvedValue(undefined);
  composition = await import("@/server/overview-composition");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("coordenação da leitura mensal", () => {
  it("inicializa somente mês ausente de uma fonte 2027 autorizada e relê suas células", async () => {
    const stored = cell({ key: "ganhos-extras", categoryId: "ganhos-extras", kind: "income", cell: "C2" });
    mocks.cells.mockResolvedValueOnce([]).mockResolvedValueOnce([stored]);
    await composition.getMonthOverview(context, month, today);
    expect(mocks.ensureYear).toHaveBeenCalledExactlyOnceWith(context, sourceId);
    expect(mocks.cells.mock.calls).toEqual([[context, sourceId, month], [context, sourceId, month]]);
    expect(mocks.calculate).toHaveBeenCalledWith(expect.objectContaining({ month, cells: [stored] }));
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it.each(["existing", "no-grant", "disabled", "no-source"] as const)("não inicializa quando %s", async (kind) => {
    if (kind !== "existing") mocks.cells.mockResolvedValue([]);
    if (kind === "no-grant") mocks.grant.mockResolvedValue(null);
    if (kind === "no-source") mocks.sources.mockResolvedValue([]);
    await composition.getMonthOverview(context, month, today, kind !== "disabled");
    expect(mocks.ensureYear).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();
    if (kind === "disabled" || kind === "existing" || kind === "no-source") expect(mocks.grant).not.toHaveBeenCalled();
  });

  it("mantém 2026 no fluxo manual sem fontes nem inicialização do novo planejamento", async () => {
    const historicBill = { id: "legacy-linked-bill" };
    mocks.bills.mockResolvedValue([historicBill]);
    mocks.cards.mockResolvedValue({ cards: [], invoices: [], linkedBillIds: [historicBill.id], notices: [], coverage: { confirmed: false, cardIds: [], revision: 0 } });
    const result = await composition.getMonthOverview(context, "2026-12", "2026-12-03");
    expect(result.bills).toEqual([historicBill]);
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(mocks.bankSources).not.toHaveBeenCalled();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(mocks.ensureYear).not.toHaveBeenCalled();
    expect(mocks.calculate).toHaveBeenCalledWith(expect.objectContaining({
      month: "2026-12", cells: [], sources: [], settings: [], statements: [], previews: [],
    }));
  });

  it("exibe o detalhe da fatura histórica sem alterar o orçamento manual nem carregar o planejamento", async () => {
    const historical = "2026-12";
    const { calculateMonthOverview } = await vi.importActual<typeof import("@/modules/overview/domain/month-overview")>("@/modules/overview/domain/month-overview");
    mocks.calculate.mockImplementation(calculateMonthOverview);
    mocks.budget.mockResolvedValue({ incomeCents: 100_000n });
    mocks.bills.mockResolvedValue([{ id: "rent", description: "Aluguel", categoryId: "moradia",
      dueDate: "2026-12-10", amountCents: 40_000n, paidCents: 0n }]);
    mocks.cards.mockResolvedValue({ cards: [{ id: "card", name: "Cartão fictício", sourceId: null, accountId: null }],
      invoices: [{ id: "bill", cardId: "card", apiBillId: null, month: historical, amountCents: 5000n }],
      linkedBillIds: [], notices: [], coverage: { confirmed: false, cardIds: [], revision: 0 } });
    mocks.purchases.mockResolvedValue({ month: historical, directExpenses: [], bankPurchases: [], purchases: [
      { id: "purchase", description: "Cinema", amountCents: 5000n, month: historical, kind: "purchase", status: "POSTED",
        origin: "manual", cardId: "card", invoiceId: "bill", apiBillId: null, installmentNumber: null, totalInstallments: null },
    ] });
    const view = await composition.getMonthOverview(context, historical, today);
    expect(view.monthlyCardDetails).toMatchObject([{ invoiceId: "bill", items: [{ label: "Cinema", amountCents: 5000n }] }]);
    expect(view).toMatchObject({ unified: false, cardBasis: "legacy", spendingReport: null,
      summary: { projectedExpenseCents: 40_000n, projectedSurplusCents: 60_000n } });
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(mocks.planningOrigins).not.toHaveBeenCalled();
    await composition.getMonthOverview(context, historical, today, false);
    expect(mocks.purchases).toHaveBeenCalledExactlyOnceWith(context, historical);
  });

  it("preserva células relidas e informa falha de importação sem expor payload", async () => {
    const preserved = cell({ amountCents: 1_234n });
    mocks.cells.mockResolvedValueOnce([]).mockResolvedValueOnce([preserved]);
    mocks.ensureYear.mockRejectedValue(new Error("private-provider-payload"));
    const result = await composition.getMonthOverview(context, month, today);
    expect(mocks.calculate).toHaveBeenCalledWith(expect.objectContaining({ cells: [preserved] }));
    expect(result.notices.join(" ")).toContain("dados já salvos foram preservados");
    expect(result.notices.join(" ")).not.toContain("private-provider-payload");
  });

  it("propaga contexto e mês a cada fonte, filtra ajustes inativos e agrega observações sem cache de proprietário", async () => {
    const second = { ownerId: "overview-outro-owner-ficticio" };
    const settings = [active("agua"), active("tv", { active: false })];
    const statementA = { id: "fatura-ficticia-a" };
    const statementB = { id: "fatura-ficticia-b" };
    const previewA = { id: "previa-ficticia-a" };
    mocks.settings.mockResolvedValue(settings);
    mocks.bankSources.mockResolvedValue([{ id: "nu" }, { id: "mp" }]);
    mocks.statements.mockImplementation(async (_owner: OwnerContext, id: string) => id === "nu" ? [statementA] : [statementB]);
    mocks.previews.mockImplementation(async (_owner: OwnerContext, id: string) => id === "nu" ? [previewA] : []);
    mocks.budget.mockImplementation(async (owner: OwnerContext) => ({ incomeCents: owner.ownerId === context.ownerId ? 111n : 222n }));
    await composition.getMonthOverview(context, month, today);
    await composition.getMonthOverview(second, month, today);
    expect(mocks.pool).toHaveBeenCalledTimes(1);
    expect(mocks.budget.mock.calls).toEqual([[context, month], [second, month]]);
    expect(mocks.bills.mock.calls).toEqual([[context, month, today], [second, month, today]]);
    expect(mocks.settings.mock.calls).toEqual([[context, month], [second, month]]);
    expect(mocks.sources.mock.calls).toEqual([[context], [second]]);
    expect(mocks.bankSources.mock.calls).toEqual([[context], [second]]);
    expect(mocks.cells.mock.calls).toEqual([[context, sourceId, month], [second, sourceId, month]]);
    expect(mocks.statements.mock.calls).toEqual([[context, "nu", month], [context, "mp", month], [second, "nu", month], [second, "mp", month]]);
    expect(mocks.previews.mock.calls).toEqual(mocks.statements.mock.calls);
    expect(mocks.calculate).toHaveBeenNthCalledWith(1, expect.objectContaining({
      manualIncomeCents: 111n, settings: [settings[0]], statements: [statementA, statementB], previews: [previewA],
    }));
    expect(mocks.calculate).toHaveBeenNthCalledWith(2, expect.objectContaining({ manualIncomeCents: 222n }));
  });
});

describe("coordenação das escritas absolutas", () => {
  it("não envia fonte histórica de 2026", async () => {
    mocks.source.mockResolvedValue({ id: sourceId, year: 2026 });
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({ written: 0, unchanged: 0, deferred: [] });
    expect(mocks.grant).not.toHaveBeenCalled();
    expect(mocks.cells).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();
    expect(mocks.pool).not.toHaveBeenCalled();
  });
  it("recusa fonte ausente do proprietário em vez de declarar envio concluído", async () => {
    mocks.source.mockResolvedValue(null);
    await expect(composition.syncOverviewToSheets(context, sourceId, today)).rejects.toMatchObject({ code: "sheet_source_missing" });
    expect(mocks.grant).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it("recusa ausência de consentimento antes de preparar qualquer escrita", async () => {
    mocks.grant.mockResolvedValue(null);
    await expect(composition.syncOverviewToSheets(context, sourceId, today))
      .rejects.toMatchObject({ code: "sheets_reauthorization_required" });
    expect(mocks.cells).not.toHaveBeenCalled();
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it.each([-1n, MAX_SHEET_WRITE_CENTS + 1n])("recusa total de API fora da precisão Sheets: %s", async (total) => {
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: total, cardExportEligible: true }));
    await expect(composition.syncOverviewToSheets(context, sourceId, today))
      .rejects.toMatchObject({ code: "sheet_projection_out_of_range" });
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it("atualiza as contas derivadas depois da escrita manual sem aguardar outro job", async () => {
    let stored = cell({ key: "agua", cell: "E2" });
    mocks.cells.mockImplementation(async () => [structuredClone(stored)]);
    mocks.settings.mockResolvedValue([active("agua")]);
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(await guard()).toBe(true);
      stored = { ...stored, amountCents: input.amountCents, revision: stored.revision + 1 };
    });
    const derived: bigint[] = [];
    mocks.planningSync.mockImplementation(async (owner: OwnerContext, source: string) => {
      expect(owner).toEqual(context); expect(source).toBe(sourceId);
      derived.push(stored.amountCents);
    });
    await composition.syncOverviewToSheets(context, sourceId, today);
    expect(derived).toEqual([2_000n]);
  });

  it("repete o alvo absoluto sem somar novamente o mesmo cartão", async () => {
    let stored = cell();
    mocks.cells.mockImplementation(async () => [structuredClone(stored)]);
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: 5_000n, cardExportEligible: true }));
    const writes: bigint[] = [];
    mocks.edit.mockImplementation(async (owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(owner).toEqual(context);
      expect(await guard()).toBe(true);
      writes.push(input.amountCents);
      stored = { ...stored, amountCents: input.amountCents, revision: stored.revision + 1 };
    });
    await composition.syncOverviewToSheets(context, sourceId, today);
    await composition.syncOverviewToSheets(context, sourceId, today);
    expect(writes).toEqual([5_000n]);
    expect(stored.amountCents).toBe(5_000n);
    expect(mocks.edit).toHaveBeenCalledWith(context,
      { sourceId, month, key: "cartao", amountCents: 5_000n, revision: 1, projectionBaselineCents: 1_000n }, expect.any(Function));
  });

  it.each(["revision", "active", "amount"] as const)("o guard recusa ajuste manual cujo %s mudou antes da lease", async (change) => {
    let current = active();
    mocks.cells.mockResolvedValue([cell({ key: "agua", categoryId: "agua", cell: "E2" })]);
    mocks.settings.mockImplementation(async () => [structuredClone(current)]);
    const writes: bigint[] = [];
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      current = { ...current, ...(change === "revision" ? { revision: 2 } : change === "active" ? { active: false } : { amountCents: 2_001n }) };
      if (!await guard()) throw new DomainError("sheet_stale_projection", "Projeção fictícia mudou.");
      writes.push(input.amountCents);
    });
    await expect(composition.syncOverviewToSheets(context, sourceId, today)).rejects.toMatchObject({ code: "sheet_stale_projection" });
    expect(writes).toEqual([]);
    expect(mocks.calculate).toHaveBeenCalledTimes(2);
  });

  it("recalcula o total atual de APIs e demais cartões antes de autorizar envio", async () => {
    let currentOther = active("other-cards", { amountCents: 1_000n });
    mocks.settings.mockImplementation(async () => [structuredClone(currentOther)]);
    mocks.calculate.mockImplementationOnce(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: 6_000n, cardExportEligible: true }))
      .mockImplementation(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: 7_000n, cardExportEligible: true }));
    const writes: bigint[] = [];
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      currentOther = { ...currentOther, amountCents: 2_000n, revision: 2 };
      if (!await guard()) throw new DomainError("sheet_stale_projection", "Projeção fictícia mudou.");
      writes.push(input.amountCents);
    });
    await expect(composition.syncOverviewToSheets(context, sourceId, today)).rejects.toMatchObject({ code: "sheet_stale_projection" });
    expect(writes).toEqual([]);
    expect(mocks.calculate).toHaveBeenLastCalledWith(expect.objectContaining({ settings: [currentOther] }));
  });

  it("recusa a projeção quando a base de APIs perde cobertura antes do envio, mesmo com valor igual", async () => {
    mocks.calculate.mockImplementationOnce(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: 6_000n, cardExportEligible: true }))
      .mockImplementation(() => overview({ cardBasis: "sheet-fallback", cardTotalCents: 6_000n }));
    const accepted: boolean[] = [];
    mocks.edit.mockImplementation(async (_owner: OwnerContext, _input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      accepted.push(await guard());
    });
    await composition.syncOverviewToSheets(context, sourceId, today);
    expect(accepted).toEqual([false]);
  });

  it.each(["pending", "conflict", "readonly"] as const)("preserva célula %s", async (state) => {
    mocks.cells.mockResolvedValue([cell(state === "readonly" ? { writable: false } : { state })]);
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "apis-and-other-cards", cardTotalCents: 5_000n, cardExportEligible: true }));
    const result = await composition.syncOverviewToSheets(context, sourceId, today);
    expect(mocks.edit).not.toHaveBeenCalled();
    expect(result).toEqual({ written: 0, unchanged: 0, deferred: [{ month, key: "cartao", reason: state }] });
  });
  it.each(["pending", "conflict", "readonly"] as const)("um valor igual ainda exige revisão quando a célula está %s", async state => {
    mocks.cells.mockResolvedValue([cell({ amountCents: 5_000n, ...(state === "readonly" ? { writable: false } : { state }) })]);
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "registered-cards", cardTotalCents: 5_000n, cardExportEligible: true }));
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({
      written: 0, unchanged: 0, deferred: [{ month, key: "cartao", reason: state }],
    });
    expect(mocks.edit).not.toHaveBeenCalled();
  });
  it("informa célula e mês ausentes sem criar valor sintético nem ativar o ano", async () => {
    mocks.settings.mockResolvedValue([active("agua")]);
    expect(await composition.syncOverviewToSheets(context, sourceId, today, month)).toEqual({
      written: 0, unchanged: 0, deferred: [{ month, key: "agua", reason: "missing-cell" }],
    });
    expect(await composition.syncOverviewToSheets(context, sourceId, today, "2027-02")).toEqual({
      written: 0, unchanged: 0, deferred: [{ month: "2027-02", key: "*", reason: "missing-month" }],
    });
    expect(mocks.edit).not.toHaveBeenCalled(); expect(mocks.ensureYear).not.toHaveBeenCalled();
  });
  it("um ano vazio informa os doze meses não ativados", async () => {
    mocks.cells.mockResolvedValue([]);
    const result = await composition.syncOverviewToSheets(context, sourceId, today);
    expect(result.written).toBe(0); expect(result.unchanged).toBe(0);
    expect(result.deferred).toHaveLength(12);
    expect(result.deferred[0]).toEqual({ month: "2027-01", key: "*", reason: "missing-month" });
    expect(result.deferred.at(-1)).toEqual({ month: "2027-12", key: "*", reason: "missing-month" });
    expect(mocks.edit).not.toHaveBeenCalled();
  });
  it("aplica somente o mês pedido e informa a escrita confirmada", async () => {
    const cells = [cell({ key: "agua", cell: "E2" }), cell({ month: "2027-02", key: "agua", cell: "E3" })];
    mocks.cells.mockImplementation(async (_owner, _source, selected) => cells.filter(value => selected === undefined || value.month === selected));
    mocks.settings.mockResolvedValue([active("agua")]);
    mocks.edit.mockImplementation(async (_owner: OwnerContext, _input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(await guard()).toBe(true);
    });
    expect(await composition.syncOverviewToSheets(context, sourceId, today, "2027-02")).toEqual({ written: 1, unchanged: 0, deferred: [] });
    expect(mocks.edit).toHaveBeenCalledExactlyOnceWith(context,
      { sourceId, month: "2027-02", key: "agua", amountCents: 2_000n, revision: 1 }, expect.any(Function));
    expect(mocks.calculate.mock.calls.every(([input]) => input.month === "2027-02")).toBe(true);
  });
  it("não confunde período de outra fonte nem mês inválido com uma consulta vazia", async () => {
    await expect(composition.syncOverviewToSheets(context, sourceId, today, "2028-01")).rejects.toMatchObject({ code: "sheet_month_mismatch" });
    await expect(composition.syncOverviewToSheets(context, sourceId, today, "2027-13")).rejects.toMatchObject({ code: "invalid_month" });
    expect(mocks.edit).not.toHaveBeenCalled();
  });
  it("exporta o piso pessoal elegível com cobertura parcial sem enviar o bruto do cartão", async () => {
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "sheet-fallback", cardTotalCents: 3_225n, cardExportEligible: true }));
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(input.amountCents).toBe(3_225n); expect(await guard()).toBe(true);
    });
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({ written: 1, unchanged: 0, deferred: [] });
  });
  it("cobertura não confirmada fica visível e não substitui a planilha", async () => {
    mocks.settings.mockResolvedValue([active("other-cards")]);
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({
      written: 0, unchanged: 0, deferred: [{ month, key: "cartao", reason: "coverage" }],
    });
    expect(mocks.edit).not.toHaveBeenCalled();
  });
  it("o total pessoal manual explícito prevalece sobre uma projeção automática inelegível", async () => {
    mocks.settings.mockResolvedValue([active("cartao", { amountCents: 2_500n })]);
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "manual-override", cardTotalCents: 4_000n, cardExportEligible: false }));
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(input.amountCents).toBe(2_500n); expect(await guard()).toBe(true);
    });
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({ written: 1, unchanged: 0, deferred: [] });
  });
  it("perda de elegibilidade antes da lease recusa envio mesmo quando o valor não mudou", async () => {
    mocks.calculate.mockImplementationOnce(() => overview({ cardBasis: "sheet-fallback", cardTotalCents: 3_225n, cardExportEligible: true }))
      .mockImplementation(() => overview({ cardBasis: "sheet-fallback", cardTotalCents: 3_225n, cardExportEligible: false }));
    mocks.edit.mockImplementation(async (_owner: OwnerContext, _input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      if (!await guard()) throw new DomainError("sheet_stale_projection", "Projeção fictícia mudou.");
    });
    await expect(composition.syncOverviewToSheets(context, sourceId, today)).rejects.toMatchObject({ code: "sheet_stale_projection" });
  });
  it("exportar e depois atribuir parte a terceiro pode reduzir a projeção sem transformar a primeira exportação em base manual", async () => {
    let stored = cell({ amountCents: 30000n, baseCents: 30000n, remoteCents: 30000n });
    let personal = 50000n;
    mocks.cells.mockImplementation(async () => [structuredClone(stored)]);
    mocks.calculate.mockImplementation((input: MonthOverviewInput) => {
      const baseline = input.cells.find(value => value.key === "cartao")!.amountCents;
      return overview({ cardTotalCents: baseline > personal ? baseline : personal, cardExportEligible: true });
    });
    const writes: bigint[] = [];
    mocks.edit.mockImplementation(async (_owner: OwnerContext, input: Parameters<SheetSyncService["edit"]>[1], guard: () => Promise<boolean>) => {
      expect(input.projectionBaselineCents).toBe(30000n); expect(await guard()).toBe(true);
      writes.push(input.amountCents);
      stored = { ...stored, amountCents: input.amountCents, baseCents: input.amountCents, remoteCents: input.amountCents,
        projectionBaselineCents: input.projectionBaselineCents, projectionWrittenCents: input.amountCents, revision: stored.revision + 1 };
    });
    await composition.syncOverviewToSheets(context, sourceId, today);
    personal = 35000n;
    await composition.syncOverviewToSheets(context, sourceId, today);
    expect(writes).toEqual([50000n, 35000n]);
    expect(stored).toMatchObject({ amountCents: 35000n, projectionBaselineCents: 30000n, projectionWrittenCents: 35000n });
    stored = { ...stored, amountCents: 70000n, baseCents: 70000n, remoteCents: 70000n };
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({ written: 0, unchanged: 1, deferred: [] });
    expect(writes).toEqual([50000n, 35000n]);
  });
  it("confirmar o mesmo total como manual remove a proveniência automática sem alterar o valor remoto", async () => {
    mocks.cells.mockResolvedValue([cell({ amountCents: 50000n, baseCents: 50000n, remoteCents: 50000n,
      projectionBaselineCents: 30000n, projectionWrittenCents: 50000n })]);
    mocks.settings.mockResolvedValue([active("cartao", { amountCents: 50000n })]);
    mocks.calculate.mockImplementation(() => overview({ cardBasis: "manual-override", cardTotalCents: 50000n, cardExportEligible: true }));
    expect(await composition.syncOverviewToSheets(context, sourceId, today)).toEqual({ written: 0, unchanged: 1, deferred: [] });
    expect(mocks.edit).toHaveBeenCalledExactlyOnceWith(context,
      { sourceId, month, key: "cartao", amountCents: 50000n, revision: 1 }, expect.any(Function));
  });
});
