import { describe, expect, it, vi } from "vitest";

import { SheetSyncService, type SheetGateway } from "@/modules/sheets/application/sheet-sync-service";
import type {
  Fence, ReplaceSheetMonthCell, SheetGrant,
  SheetSource, SheetStoredCell, SheetsRepository,
} from "@/modules/sheets/application/sheets-repository";
import { MAX_SHEET_WRITE_CENTS, parseSheetPlan, SHEET_COLUMNS, type SheetCell, type SheetGrid } from "@/modules/sheets/domain/sheet-plan";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import { sheetProjectionBaseline } from "@/modules/sheets/domain/sheet-projection";

const owner: OwnerContext = { ownerId: "proprietario-ficticio-a" };
const otherOwner: OwnerContext = { ownerId: "proprietario-ficticio-b" };
const sourceId = "00000000-0000-4000-8000-000000000007";
const month = "2027-01";

function money(amount: bigint, formula?: string): SheetCell {
  return {
    formattedValue: formatMoney(amount),
    userEnteredValue: formula ? { formulaValue: formula } : { numberValue: 0 },
  };
}

function gridFixture(): SheetGrid {
  const monthNames = [
    "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
    "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
  ];
  const text = (formattedValue: string): SheetCell => ({
    formattedValue, userEnteredValue: { stringValue: formattedValue },
  });
  return {
    sheetId: 7,
    title: "Plano fictício",
    rows: [
      ["Meses", ...SHEET_COLUMNS.map(({ label }) => label), "Total de Gastos", "Saldo do Mês"].map(text),
      ...monthNames.map((label, index) => [
        text(label), money(500_000n), money(10_000n),
        ...Array.from({ length: 8 }, () => money(1_000n)),
        money(8_000n, `=SUM(D${index + 2}:K${index + 2})`),
        money(502_000n, `=B${index + 2}+C${index + 2}-L${index + 2}`),
      ]),
    ],
  };
}

class FakeSheetGateway implements SheetGateway {
  grid = gridFixture();
  private amounts = new Map<string, bigint>();

  constructor() {
    for (const entry of parseSheetPlan(this.grid, 2027)) {
      for (const cell of entry.cells) this.amounts.set(cell.cell, cell.amountCents);
    }
  }

  read = vi.fn<SheetGateway["read"]>(async () => structuredClone(this.grid));
  writeCell = vi.fn<SheetGateway["writeCell"]>(async (_source, cell, amount) => {
    this.setAmount(cell, amount);
  });

  setAmount(coordinate: string, amount: bigint, formula?: string) {
    const row = Number(coordinate.slice(1));
    const column = coordinate.charCodeAt(0) - 65;
    this.amounts.set(coordinate, amount);
    this.grid.rows[row - 1]![column] = money(amount, formula);
    let income = 0n;
    let expense = 0n;
    for (const entry of SHEET_COLUMNS) {
      const value = this.amounts.get(`${String.fromCharCode(64 + entry.column)}${row}`)!;
      if (entry.kind === "income") income += value;
      else expense += value;
    }
    this.grid.rows[row - 1]![11] = money(expense, `=SUM(D${row}:K${row})`);
    this.grid.rows[row - 1]![12] = money(income - expense, `=B${row}+C${row}-L${row}`);
  }
}

/** A detached repository double: reads return copies, writes require owner,
 * active lease and matching revision, as the persistence contract requires. */
class MemorySheetsRepository implements SheetsRepository {
  readonly source: SheetSource = {
    id: sourceId, spreadsheetId: "planilha-ficticia", year: 2027, sheetId: 7,
    tabTitle: "Plano fictício", label: "Planejamento fictício",
    lastSuccessfulSync: null, lastAttempt: null, lastError: null,
  };
  readonly cells = new Map<string, SheetStoredCell>();
  private grants = new Map<string, SheetGrant>();
  private version = 0;
  activeVersion: number | null = null;
  finishFailure: Error | null = null;

  private owns(context: OwnerContext, id: string) {
    return context.ownerId === owner.ownerId && id === sourceId;
  }

  private assertFence(context: OwnerContext, fence: Fence) {
    if (!this.owns(context, fence.sourceId) || fence.version !== this.activeVersion) {
      throw new DomainError("sheet_lease_lost", "A execução perdeu a autorização de escrita.");
    }
  }

  private key(cell: Pick<SheetStoredCell, "month" | "key">) {
    return `${cell.month}/${cell.key}`;
  }

  seed(cell: SheetStoredCell) { this.cells.set(this.key(cell), structuredClone(cell)); }
  current(key = "cartao") { return structuredClone(this.cells.get(`${month}/${key}`)!); }

  ensureSource = vi.fn<SheetsRepository["ensureSource"]>(async (context) => {
    if (!this.owns(context, sourceId)) throw new DomainError("sheet_source_missing", "Origem indisponível.");
    return structuredClone(this.source);
  });
  listSources = vi.fn(async (context: OwnerContext) => this.owns(context, sourceId) ? [structuredClone(this.source)] : []);
  getSource = vi.fn(async (context: OwnerContext, id: string) => this.owns(context, id) ? structuredClone(this.source) : null);
  getGrant = vi.fn(async (context: OwnerContext) => this.grants.get(context.ownerId) ?? null);
  beginGrantIntent = vi.fn(async () => {});
  saveGrant = vi.fn(async (context: OwnerContext, grant: SheetGrant) => { this.grants.set(context.ownerId, grant); });
  deleteGrant = vi.fn(async (context: OwnerContext) => { this.grants.delete(context.ownerId); });
  listCells = vi.fn(async (context: OwnerContext, id: string, selectedMonth?: string) => {
    if (!this.owns(context, id)) return [];
    return Array.from(this.cells.values())
      .filter((cell) => !selectedMonth || cell.month === selectedMonth).map((cell) => structuredClone(cell));
  });
  acquire = vi.fn(async (context: OwnerContext, id: string): Promise<Fence> => {
    if (!this.owns(context, id)) throw new DomainError("sheet_source_missing", "Origem indisponível.");
    if (this.activeVersion !== null) throw new DomainError("sheet_busy", "Execução em andamento.");
    this.activeVersion = ++this.version;
    return { sourceId: id, version: this.activeVersion };
  });
  renew = vi.fn(async (context: OwnerContext, fence: Fence) => { this.assertFence(context, fence); });
  release = vi.fn(async (context: OwnerContext, fence: Fence) => {
    this.assertFence(context, fence);
    this.activeVersion = null;
  });
  queueExtra = vi.fn<SheetsRepository["queueExtra"]>(async () => { throw new Error("Configure the fictitious receipt."); });
  finish = vi.fn(async (context: OwnerContext, fence: Fence, errorCode?: string) => {
    this.assertFence(context, fence);
    if (this.finishFailure) throw this.finishFailure;
    this.source.lastError = errorCode ?? null;
    if (!errorCode) this.source.lastSuccessfulSync = new Date("2027-01-01T00:00:00Z");
    this.activeVersion = null;
  });
  replaceMonth = vi.fn(async (
    context: OwnerContext, fence: Fence, selectedMonth: string,
    cells: ReplaceSheetMonthCell[], expectedEmpty: boolean,
  ) => {
    this.assertFence(context, fence);
    if (expectedEmpty && Array.from(this.cells.values()).some((cell) => cell.month === selectedMonth)) {
      throw new DomainError("sheet_month_already_active", "O mês já está ativo.");
    }
    for (const [key, cell] of this.cells) if (cell.month === selectedMonth) this.cells.delete(key);
    for (const cell of cells) this.seed({ ...cell, sourceId: fence.sourceId, month: selectedMonth, revision: 1 });
  });
  saveCell = vi.fn(async (
    context: OwnerContext, fence: Fence, cell: SheetStoredCell, expectedRevision: number,
  ) => {
    this.assertFence(context, fence);
    const previous = this.cells.get(this.key(cell));
    if (cell.sourceId !== fence.sourceId || !previous || previous.revision !== expectedRevision) {
      throw new DomainError("sheet_stale_edit", "O valor mudou.");
    }
    this.seed({ ...cell, revision: previous.revision + 1 });
  });
}

function setup(overrides?: Partial<SheetStoredCell>) {
  const repository = new MemorySheetsRepository();
  const gateway = new FakeSheetGateway();
  const clientFactory = vi.fn(async () => gateway);
  const service = new SheetSyncService(repository, clientFactory);
  if (overrides) {
    repository.seed({
      sourceId, month, key: "cartao", label: "Cartão", kind: "expense",
      categoryId: "cartao", cell: "D2", amountCents: 1_000n,
      baseCents: 1_000n, remoteCents: 1_000n, writable: true,
      state: "synced", revision: 1, ...overrides,
    });
  }
  const edit = (extra?: Partial<Parameters<SheetSyncService["edit"]>[1]>) => service.edit(owner, {
    sourceId, month, key: "cartao", amountCents: 1_500n, revision: 1, ...extra,
  });
  return { repository, gateway, clientFactory, service, edit };
}

describe("SheetSyncService: origem da projeção de Cartão", () => {
  function projectedSetup() {
    const state = setup({ amountCents: 30000n, baseCents: 30000n, remoteCents: 30000n });
    state.gateway.setAmount("D2", 30000n);
    const current = async () => (await state.repository.listCells(owner, sourceId, month))[0]!;
    const derived = async (amountCents: bigint) => {
      const cell = await current();
      await state.service.edit(owner, { sourceId, month, key: "cartao", amountCents, revision: cell.revision,
        projectionBaselineCents: sheetProjectionBaseline(cell) });
    };
    return { ...state, current, derived };
  }
  it("grava base e alvo sob a mesma lease antes do Google e permite reduzir o piso sem realimentação", async () => {
    const { repository, gateway, current, derived } = projectedSetup();
    gateway.writeCell.mockImplementation(async (_source, coordinate, amount) => {
      expect(await current()).toMatchObject({ state: "pending", projectionBaselineCents: 30000n, projectionWrittenCents: amount });
      expect(repository.activeVersion).not.toBeNull();
      gateway.setAmount(coordinate, amount);
    });
    await derived(50000n);
    expect(await current()).toMatchObject({ state: "synced", amountCents: 50000n, projectionBaselineCents: 30000n, projectionWrittenCents: 50000n });
    expect(sheetProjectionBaseline(await current())).toBe(30000n);
    await derived(35000n);
    expect(await current()).toMatchObject({ amountCents: 35000n, projectionBaselineCents: 30000n, projectionWrittenCents: 35000n });
    expect(gateway.writeCell.mock.calls.map(call => call[2])).toEqual([50000n, 35000n]);
  });
  it("edição manual explícita limpa o recibo mesmo mantendo o valor exportado", async () => {
    const { service, current, derived } = projectedSetup();
    await derived(50000n);
    await service.edit(owner, { sourceId, month, key: "cartao", amountCents: 50000n, revision: (await current()).revision });
    expect(await current()).toMatchObject({ amountCents: 50000n, projectionBaselineCents: null, projectionWrittenCents: null });
    expect(sheetProjectionBaseline(await current())).toBe(50000n);
  });
  it("mudança externa se torna a nova base manual e não é removida como se fosse projeção", async () => {
    const { service, gateway, current, derived } = projectedSetup();
    await derived(50000n);
    gateway.setAmount("D2", 60000n);
    await service.sync(owner, sourceId);
    expect(await current()).toMatchObject({ amountCents: 60000n, state: "synced", projectionBaselineCents: null, projectionWrittenCents: null });
    expect(sheetProjectionBaseline(await current())).toBe(60000n);
    await derived(65000n);
    expect(await current()).toMatchObject({ projectionBaselineCents: 60000n, projectionWrittenCents: 65000n });
  });
  it("uma fórmula externa com o mesmo valor também deixa de ser tratada como exportação", async () => {
    const { service, gateway, current, derived } = projectedSetup();
    await derived(50000n);
    gateway.setAmount("D2", 50000n, "=500");
    await service.sync(owner, sourceId);
    expect(await current()).toMatchObject({ amountCents: 50000n, writable: false, projectionBaselineCents: null, projectionWrittenCents: null });
    expect(sheetProjectionBaseline(await current())).toBe(50000n);
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
  });
  it("falha após a escrita mantém o recibo pendente para recuperação idempotente sem outro envio", async () => {
    const { service, gateway, current, derived } = projectedSetup();
    gateway.writeCell.mockImplementationOnce(async (_source, coordinate, amount) => {
      gateway.setAmount(coordinate, amount); throw new Error("fictitious-network-failure-after-delivery");
    });
    await expect(derived(50000n)).rejects.toThrow("fictitious-network-failure-after-delivery");
    expect(await current()).toMatchObject({ state: "pending", projectionBaselineCents: 30000n, projectionWrittenCents: 50000n });
    await service.sync(owner, sourceId);
    expect(await current()).toMatchObject({ state: "synced", projectionBaselineCents: 30000n, projectionWrittenCents: 50000n });
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
    expect(sheetProjectionBaseline(await current())).toBe(30000n);
  });
  it("aceitar explicitamente o remoto remove a origem automática", async () => {
    const { service, current, derived } = projectedSetup();
    await derived(50000n);
    await service.useRemote(owner, { sourceId, month, key: "cartao", revision: (await current()).revision, remoteCents: 50000n });
    expect(await current()).toMatchObject({ projectionBaselineCents: null, projectionWrittenCents: null });
  });
  it("uma fatura com cobertura completa pode substituir a provisão por valor menor, preservando a base original", async () => {
    const { service, current } = projectedSetup();
    await service.edit(owner, { sourceId, month, key: "cartao", amountCents: 25000n, revision: 1,
      projectionBaselineCents: 30000n }, async () => true);
    expect(await current()).toMatchObject({ state: "synced", amountCents: 25000n, projectionBaselineCents: 30000n, projectionWrittenCents: 25000n });
    expect(sheetProjectionBaseline(await current())).toBe(30000n);
  });
  it("recusa base forjada ou proveniência em outra coluna", async () => {
    const { service, gateway, current } = projectedSetup();
    for (const changes of [{ projectionBaselineCents: 0n }, { key: "agua" }]) {
      await expect(service.edit(owner, { sourceId, month, key: "cartao", amountCents: 50000n,
        revision: 1, projectionBaselineCents: 30000n, ...changes })).rejects.toMatchObject({ code: "sheet_stale_projection" });
    }
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(await current()).toMatchObject({ amountCents: 30000n, revision: 1 });
  });
});

function salarySetup(overrides?: Partial<SheetStoredCell>) {
  return setup({
    key: "salario", categoryId: "salario", label: "Salário", kind: "income", cell: "B2",
    amountCents: 500_000n, baseCents: 500_000n, remoteCents: 500_000n, ...overrides,
  });
}

describe("SheetSyncService.setSalary", () => {
  const input = { sourceId, month, revision: 1, amountCents: 543_210n };

  it("substitui só o salário do mês escolhido e preserva extras pendentes, outros meses e fórmulas", async () => {
    const { service, repository, gateway } = salarySetup();
    const january = repository.current("salario");
    const february = { ...january, month: "2027-02", cell: "B3" };
    const extras: SheetStoredCell = { ...february, key: "ganhos-extras", label: "Ganhos Extras", categoryId: "ganhos-extras",
      cell: "C3", amountCents: 20_000n, baseCents: 10_000n, remoteCents: 10_000n, state: "pending" };
    repository.seed(february);
    repository.seed(extras);
    expect(await service.setSalary(owner, { ...input, month: february.month })).toBe("synced");
    expect(gateway.writeCell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sourceId }), "B3", input.amountCents);
    expect(repository.cells.get("2027-02/salario")).toMatchObject({
      state: "synced", amountCents: input.amountCents, remoteCents: input.amountCents, baseCents: input.amountCents,
    });
    expect(repository.cells.get("2027-02/ganhos-extras")).toEqual(extras);
    expect(repository.current("salario")).toEqual(january);
    expect(parseSheetPlan(gateway.grid, 2027)[1]).toMatchObject({ incomeCents: 553_210n, expenseCents: 8_000n });
    expect(gateway.grid.rows[2]![12]!.userEnteredValue?.formulaValue).toBe("=B3+C3-L3");
    expect(repository.activeVersion).toBeNull();
  });

  it("não declara envio à planilha ao salvar sem alterações", async () => {
    const { service, repository, clientFactory } = salarySetup();
    expect(await service.setSalary(owner, { ...input, amountCents: 500_000n })).toBe("unchanged");
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("salva antes de obter autorização e permite corrigir o valor pendente com a revisão atual", async () => {
    const { service, repository, clientFactory, gateway } = salarySetup();
    clientFactory.mockRejectedValueOnce(new DomainError("sheets_reauthorization_required", "Conexão fictícia ausente."));
    expect(await service.setSalary(owner, input)).toBe("pending");
    expect(repository.saveCell.mock.invocationCallOrder[0]).toBeLessThan(clientFactory.mock.invocationCallOrder[0]!);
    const pending = repository.current("salario");
    expect(pending).toMatchObject({ state: "pending", amountCents: input.amountCents, baseCents: 500_000n, revision: 2 });
    expect(repository.activeVersion).toBeNull();
    expect(repository.source.lastSuccessfulSync).toBeNull();
    expect(gateway.read).not.toHaveBeenCalled();
    await expect(service.setSalary(owner, input)).rejects.toBeInstanceOf(DomainError);
    expect(repository.current("salario")).toEqual(pending);
    expect(await service.setSalary(owner, { ...input, amountCents: 0n, revision: pending.revision })).toBe("synced");
    expect(gateway.writeCell).toHaveBeenCalledExactlyOnceWith(expect.any(Object), "B2", 0n);
    expect(repository.current("salario")).toMatchObject({ state: "synced", amountCents: 0n });
    expect(repository.activeVersion).toBeNull();
  });

  it("recupera uma entrega sem resposta na próxima sincronização sem escrever novamente", async () => {
    const { service, repository, gateway } = salarySetup();
    gateway.writeCell.mockImplementationOnce(async (_source, cell, amount) => {
      gateway.setAmount(cell, amount);
      throw new Error("Falha fictícia depois do envio");
    });
    expect(await service.setSalary(owner, input)).toBe("pending");
    expect(repository.current("salario")).toMatchObject({ state: "pending", amountCents: input.amountCents, baseCents: 500_000n });
    expect(repository.activeVersion).toBeNull();
    await service.sync(owner, sourceId);
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
    expect(repository.current("salario")).toMatchObject({ state: "synced", baseCents: input.amountCents });
  });

  it("preserva os dois valores em conflito e exige revisão antes de aceitar outra alteração", async () => {
    const { service, repository, gateway } = salarySetup();
    gateway.setAmount("B2", 550_000n);
    expect(await service.setSalary(owner, input)).toBe("conflict");
    const conflict = repository.current("salario");
    expect(conflict).toMatchObject({ state: "conflict", amountCents: input.amountCents, remoteCents: 550_000n, baseCents: 500_000n });
    await expect(service.setSalary(owner, { ...input, revision: conflict.revision, amountCents: 510_000n })).rejects.toBeInstanceOf(DomainError);
    expect(repository.current("salario")).toEqual(conflict);
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("preserva a edição local se a célula virou fórmula no Google", async () => {
    const { service, repository, gateway } = salarySetup();
    gateway.setAmount("B2", 500_000n, "=5000");
    expect(await service.setSalary(owner, input)).toBe("conflict");
    expect(repository.current("salario")).toMatchObject({ state: "conflict", writable: false, amountCents: input.amountCents });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("exige revisão se a volta ao salário original coincidir com outra edição no Google", async () => {
    const { service, repository, gateway } = salarySetup({ amountCents: 520_000n, state: "pending" });
    gateway.setAmount("B2", 530_000n);
    expect(await service.setSalary(owner, { ...input, amountCents: 500_000n })).toBe("conflict");
    expect(repository.current("salario")).toMatchObject({ amountCents: 500_000n, remoteCents: 530_000n });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("recusa fórmula conhecida, salário ausente, ano histórico, origem indevida e valores fora do limite", async () => {
    const { service, repository, clientFactory } = salarySetup();
    for (const amountCents of [-1n, MAX_SHEET_WRITE_CENTS + 1n]) {
      await expect(service.setSalary(owner, { ...input, amountCents })).rejects.toBeInstanceOf(DomainError);
    }
    await expect(service.setSalary(otherOwner, input)).rejects.toBeInstanceOf(DomainError);
    await expect(service.setSalary(owner, { ...input, month: "2027-02" })).rejects.toBeInstanceOf(DomainError);
    repository.seed({ ...repository.current("salario"), writable: false });
    await expect(service.setSalary(owner, input)).rejects.toBeInstanceOf(DomainError);
    repository.source.year = 2026;
    repository.seed({ ...repository.current("salario"), month: "2026-01", writable: true });
    await expect(service.setSalary(owner, { ...input, month: "2026-01" })).rejects.toBeInstanceOf(DomainError);
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("propaga a falha ao persistir sem enviar o valor nem deixar a origem bloqueada", async () => {
    const { service, repository, clientFactory } = salarySetup();
    const failure = new DomainError("sheet_revision_conflict", "Revisão fictícia desatualizada.");
    repository.saveCell.mockRejectedValueOnce(failure);
    await expect(service.setSalary(owner, input)).rejects.toBe(failure);
    expect(repository.current("salario")).toMatchObject({ state: "synced", amountCents: 500_000n });
    expect(clientFactory).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });
});

describe("SheetSyncService.syncPendingSalaries", () => {
  it("envia apenas salários pendentes dos meses escolhidos, sem declarar sincronização anual", async () => {
    const { service, repository, gateway } = salarySetup({ state: "pending", amountCents: 510_000n });
    const january = repository.current("salario");
    const extras = { ...january, key: "ganhos-extras", categoryId: "ganhos-extras", label: "Ganhos Extras",
      cell: "C2", amountCents: 20_000n, baseCents: 10_000n, remoteCents: 10_000n };
    const february = { ...january, month: "2027-02", cell: "B3" };
    repository.seed(extras);
    repository.seed(february);
    repository.seed({ ...january, month: "2027-03", cell: "B4", amountCents: 520_000n });
    await service.syncPendingSalaries(owner, sourceId, [month, "2027-03", month]);
    expect(gateway.writeCell.mock.calls.map(([, cell, amount]) => [cell, amount])).toEqual([
      ["B2", 510_000n], ["B4", 520_000n],
    ]);
    expect(repository.current("salario")).toMatchObject({ state: "synced", baseCents: 510_000n });
    expect(repository.cells.get("2027-03/salario")).toMatchObject({ state: "synced", baseCents: 520_000n });
    expect(repository.current("ganhos-extras")).toEqual(extras);
    expect(repository.cells.get("2027-02/salario")).toEqual(february);
    expect(repository.finish).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("dispensa credenciais e rede sem salários pendentes elegíveis", async () => {
    const { service, repository, clientFactory, gateway } = salarySetup();
    const salary = repository.current("salario");
    repository.seed({ ...salary, month: "2027-02", cell: "B3", state: "conflict" });
    repository.seed({ ...salary, month: "2027-03", cell: "C4", state: "pending" });
    repository.seed({ ...salary, month: "2027-04", cell: "B5", state: "pending", writable: false });
    await service.syncPendingSalaries(owner, sourceId, []);
    await service.syncPendingSalaries(owner, sourceId, [month, "2027-02", "2027-03", "2027-04"]);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(gateway.read).not.toHaveBeenCalled();
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(repository.activeVersion).toBeNull();
  });

  it("preserva o conflito remoto e continua com os outros salários do lote", async () => {
    const { service, repository, gateway } = salarySetup({ state: "pending", amountCents: 510_000n });
    repository.seed({ ...repository.current("salario"), month: "2027-02", cell: "B3" });
    gateway.setAmount("B2", 525_000n);
    await service.syncPendingSalaries(owner, sourceId, [month, "2027-02"]);
    expect(repository.current("salario")).toMatchObject({ state: "conflict", amountCents: 510_000n, remoteCents: 525_000n });
    expect(gateway.writeCell).toHaveBeenCalledExactlyOnceWith(expect.any(Object), "B3", 510_000n);
    expect(repository.activeVersion).toBeNull();
  });

  it("propaga falha de envio e libera a fonte para a próxima tentativa com o valor atual", async () => {
    const { service, repository, gateway } = salarySetup({ state: "pending", amountCents: 510_000n });
    const network = new Error("Rede fictícia indisponível");
    gateway.writeCell.mockRejectedValueOnce(network);
    await expect(service.syncPendingSalaries(owner, sourceId, [month])).rejects.toBe(network);
    expect(repository.current("salario")).toMatchObject({ state: "pending", amountCents: 510_000n });
    expect(repository.activeVersion).toBeNull();
    repository.seed({ ...repository.current("salario"), amountCents: 520_000n, revision: 2 });
    await service.syncPendingSalaries(owner, sourceId, [month]);
    expect(gateway.writeCell).toHaveBeenLastCalledWith(expect.any(Object), "B2", 520_000n);
    expect(repository.current("salario")).toMatchObject({ state: "synced", amountCents: 520_000n });
  });

  it("valida proprietário, ano e todos os meses antes de iniciar o envio", async () => {
    const { service, repository, clientFactory } = salarySetup({ state: "pending", amountCents: 510_000n });
    await expect(service.syncPendingSalaries(otherOwner, sourceId, [month])).rejects.toMatchObject({ code: "sheet_source_missing" });
    await expect(service.syncPendingSalaries(owner, sourceId, [month, "2028-01"])).rejects.toMatchObject({ code: "sheet_month_mismatch" });
    await expect(service.syncPendingSalaries(owner, sourceId, ["2027-13"])).rejects.toMatchObject({ code: "invalid_month" });
    repository.source.year = 2026;
    await expect(service.syncPendingSalaries(owner, sourceId, ["2026-01"])).rejects.toMatchObject({ code: "sheet_month_readonly" });
    expect(repository.acquire).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
  });
});

describe("SheetSyncService: entradas extras e ano novo", () => {
  it("enfileira uma entrada extra sem OAuth nem leitura/escrita de rede", async () => {
    const { service, repository, clientFactory, gateway } = setup();
    const input = { sourceId, month, description: "Serviço fictício", amountCents: 12_345n,
      idempotencyKey: "00000000-0000-4000-8000-000000000123" };
    repository.queueExtra.mockResolvedValue({ ...input, id: "00000000-0000-4000-8000-000000000124", targetCents: 22_345n });
    const receipt = await service.addExtra(owner, input);
    expect(receipt.targetCents).toBe(22_345n);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(gateway.read).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.finish).not.toHaveBeenCalled();
    expect(repository.source.lastSuccessfulSync).toBeNull();
    expect(repository.activeVersion).toBeNull();
    expect(repository.queueExtra).toHaveBeenCalledWith(owner, expect.objectContaining({ sourceId }), input);
  });

  it("libera a lease após falha de persistência sem declarar sincronização", async () => {
    const { service, repository, clientFactory } = setup();
    repository.queueExtra.mockRejectedValue(new DomainError("sheet_extra_conflict", "Conflito fictício."));
    await expect(service.addExtra(owner, { sourceId, month, description: "Fictício", amountCents: 1n,
      idempotencyKey: "00000000-0000-4000-8000-000000000123" })).rejects.toMatchObject({ code: "sheet_extra_conflict" });
    expect(repository.activeVersion).toBeNull();
    expect(repository.source.lastSuccessfulSync).toBeNull();
    expect(repository.finish).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it.each(["addExtra", "ensureYear"] as const)("recusa fonte não autorizada em %s", async (operation) => {
    const { repository, clientFactory } = setup();
    const service = new SheetSyncService(repository, clientFactory, () => false);
    const call = operation === "addExtra"
      ? service.addExtra(owner, { sourceId, month, description: "Fictício", amountCents: 1n,
        idempotencyKey: "00000000-0000-4000-8000-000000000123" })
      : service.ensureYear(owner, sourceId);
    await expect(call).rejects.toMatchObject({ code: "sheet_source_missing" });
    expect(repository.acquire).not.toHaveBeenCalled();
    expect(repository.queueExtra).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("recusa ativação de 2026 antes de obter OAuth ou lease", async () => {
    const { service, repository, clientFactory } = setup();
    repository.source.year = 2026;
    await expect(service.ensureYear(owner, sourceId)).rejects.toMatchObject({ code: "sheet_extra_month_readonly" });
    expect(repository.acquire).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    expect(repository.replaceMonth).not.toHaveBeenCalled();
  });

  it("ativa os doze meses de 2027 com uma única leitura, preservando mês já ajustado", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "pending" });
    const before = repository.current();
    await service.ensureYear(owner, sourceId);
    expect(gateway.read).toHaveBeenCalledTimes(1);
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.replaceMonth).toHaveBeenCalledTimes(11);
    expect(repository.current()).toEqual(before);
    expect(repository.cells.size).toBe(111);
  });

  it("não altera nenhum mês quando o snapshot completo é inválido", async () => {
    const { service, repository, gateway } = setup({ state: "pending", amountCents: 1_500n });
    const before = repository.current();
    gateway.grid.rows[12]![11] = money(9_999n);
    await expect(service.ensureYear(owner, sourceId)).rejects.toMatchObject({ code: "sheet_totals_mismatch" });
    expect(gateway.read).toHaveBeenCalledTimes(1);
    expect(repository.replaceMonth).not.toHaveBeenCalled();
    expect(repository.current()).toEqual(before);
  });

  it("não reativa meses existentes em uma segunda chamada", async () => {
    const { service, repository, gateway } = setup();
    expect((await service.ensureYear(owner, sourceId)).activatedMonths).toHaveLength(12);
    const before = structuredClone(Array.from(repository.cells.entries()));
    repository.replaceMonth.mockClear();
    gateway.read.mockClear();
    expect((await service.ensureYear(owner, sourceId)).activatedMonths).toEqual([]);
    expect(gateway.read).toHaveBeenCalledTimes(1);
    expect(repository.replaceMonth).not.toHaveBeenCalled();
    expect(Array.from(repository.cells.entries())).toEqual(before);
  });
});

describe("SheetSyncService: prévia e ativação", () => {
  it("apresenta uma prévia sem gravar valores locais nem remotos", async () => {
    const { service, gateway, repository, clientFactory } = setup();
    const preview = await service.preview(owner, sourceId, month);
    expect(preview).toMatchObject({ month, row: 2, incomeCents: 510_000n, expenseCents: 8_000n });
    expect(preview.cells).toHaveLength(10);
    expect(clientFactory).toHaveBeenCalledWith(owner);
    expect(repository.acquire).not.toHaveBeenCalled();
    expect(repository.cells.size).toBe(0);
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("ativa somente o mês cuja prévia foi confirmada e registra a base remota", async () => {
    const { service, gateway, repository } = setup();
    const preview = await service.preview(owner, sourceId, month);
    await service.activate(owner, sourceId, month, preview.fingerprint);
    expect(repository.cells.size).toBe(10);
    expect(repository.current()).toMatchObject({
      sourceId, month, cell: "D2", amountCents: 1_000n, baseCents: 1_000n,
      remoteCents: 1_000n, state: "synced",
    });
    expect(repository.replaceMonth).toHaveBeenCalledWith(owner, expect.any(Object), month, expect.any(Array), true);
    expect(repository.finish).toHaveBeenLastCalledWith(owner, expect.any(Object));
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("recusa prévia expirada sem importar ou sobrescrever valores", async () => {
    const { service, gateway, repository } = setup();
    const preview = await service.preview(owner, sourceId, month);
    gateway.setAmount("D2", 1_001n);
    await expect(service.activate(owner, sourceId, month, preview.fingerprint))
      .rejects.toMatchObject({ code: "sheet_preview_expired" });
    expect(repository.cells.size).toBe(0);
    expect(repository.replaceMonth).not.toHaveBeenCalled();
    expect(repository.finish).toHaveBeenLastCalledWith(owner, expect.any(Object), "sheet_preview_expired");
  });

  it("não reativa sobre ajustes locais de um mês existente", async () => {
    const { service, repository } = setup({ amountCents: 1_500n, state: "pending" });
    const before = repository.current();
    const preview = await service.preview(owner, sourceId, month);
    await expect(service.activate(owner, sourceId, month, preview.fingerprint))
      .rejects.toMatchObject({ code: "sheet_month_already_active" });
    expect(repository.current()).toEqual(before);
  });

  it.each(["preview", "activate", "sync", "edit", "useRemote"] as const)(
    "isola o proprietário antes de acessar Google ou adquirir lease em %s", async (operation) => {
      const { service, repository, gateway, clientFactory } = setup({});
      const before = repository.current();
      const actions = {
        preview: () => service.preview(otherOwner, sourceId, month),
        activate: () => service.activate(otherOwner, sourceId, month, "hash-ficticio"),
        sync: () => service.sync(otherOwner, sourceId),
        edit: () => service.edit(otherOwner, { sourceId, month, key: "cartao", amountCents: 1_500n, revision: 1 }),
        useRemote: () => service.useRemote(otherOwner, { sourceId, month, key: "cartao", remoteCents: 1_000n, revision: 1 }),
      };
      await expect(actions[operation]()).rejects.toMatchObject({ code: "sheet_source_missing" });
      expect(repository.current()).toEqual(before);
      expect(repository.acquire).not.toHaveBeenCalled();
      expect(clientFactory).not.toHaveBeenCalled();
      expect(gateway.read).not.toHaveBeenCalled();
      expect(gateway.writeCell).not.toHaveBeenCalled();
    },
  );

  it.each(["preview", "activate", "sync", "edit", "useRemote"] as const)(
    "recusa fonte retirada da configuração antes de acessar Google em %s", async (operation) => {
      const { repository, gateway, clientFactory } = setup({});
      const allowed = vi.fn(() => false);
      const service = new SheetSyncService(repository, clientFactory, allowed);
      const actions = {
        preview: () => service.preview(owner, sourceId, month),
        activate: () => service.activate(owner, sourceId, month, "hash-ficticio"),
        sync: () => service.sync(owner, sourceId),
        edit: () => service.edit(owner, { sourceId, month, key: "cartao", amountCents: 1_500n, revision: 1 }),
        useRemote: () => service.useRemote(owner, { sourceId, month, key: "cartao", remoteCents: 1_000n, revision: 1 }),
      };
      await expect(actions[operation]()).rejects.toMatchObject({ code: "sheet_source_missing" });
      expect(allowed).toHaveBeenCalledWith(expect.objectContaining({ id: sourceId }));
      expect(repository.acquire).not.toHaveBeenCalled();
      expect(clientFactory).not.toHaveBeenCalled();
      expect(gateway.read).not.toHaveBeenCalled();
      expect(gateway.writeCell).not.toHaveBeenCalled();
    },
  );

  it("recusa um mês de outro ano antes de consultar o Google", async () => {
    const { service, gateway } = setup();
    await expect(service.preview(owner, sourceId, "2028-01"))
      .rejects.toMatchObject({ code: "sheet_month_mismatch" });
    expect(gateway.read).not.toHaveBeenCalled();
  });
});

describe("SheetSyncService: conciliação e escrita", () => {
  it("recusa projeção obsoleta dentro da lease antes de ler ou salvar qualquer célula", async () => {
    const { service, repository, gateway } = setup({});
    const before = repository.current();
    const guard = vi.fn(async () => {
      expect(repository.activeVersion).not.toBeNull();
      return false;
    });
    await expect(service.edit(owner, { sourceId, month, key: "cartao", amountCents: 1_500n, revision: 1 }, guard))
      .rejects.toMatchObject({ code: "sheet_stale_projection" });
    expect(guard).toHaveBeenCalledTimes(1);
    expect(gateway.read).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(repository.current()).toEqual(before);
    expect(repository.activeVersion).toBeNull();
  });

  it("puxa uma alteração remota quando a versão local não foi editada", async () => {
    const { service, repository, gateway } = setup({});
    gateway.setAmount("D2", 1_250n);
    await service.sync(owner, sourceId);
    expect(repository.current()).toMatchObject({
      amountCents: 1_250n, baseCents: 1_250n, remoteCents: 1_250n, state: "synced",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("não regrava nem aumenta revisão quando local, remoto e base já coincidem", async () => {
    const { service, repository, gateway } = setup({});
    const before = repository.current();
    await service.sync(owner, sourceId);
    expect(repository.current()).toEqual(before);
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("persiste a edição pendente antes de escrever e confirma somente após ler de volta", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.writeCell.mockImplementationOnce(async (_source, cell, amount) => {
      expect(repository.current()).toMatchObject({ amountCents: 1_500n, state: "pending", baseCents: 1_000n });
      gateway.setAmount(cell, amount);
    });
    await edit();
    expect(gateway.writeCell).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: sourceId, spreadsheetId: "planilha-ficticia", sheetId: 7 }), "D2", 1_500n,
    );
    expect(gateway.read).toHaveBeenCalledTimes(3);
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_500n, remoteCents: 1_500n, state: "synced", revision: 3,
    });
  });

  it("preserva as duas alterações concorrentes e não escreve no remoto", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.setAmount("D2", 1_800n);
    await expect(edit()).rejects.toMatchObject({ code: "sheet_edit_conflict" });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_800n, state: "conflict",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(parseSheetPlan(gateway.grid, 2027)[0]!.cells[2]!.amountCents).toBe(1_800n);
  });

  it("sinaliza conflito durante sync em vez de finalizar como sucesso", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "pending" });
    gateway.setAmount("D2", 1_800n);
    await expect(service.sync(owner, sourceId)).rejects.toMatchObject({ code: expect.stringContaining("conflict") });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_800n, state: "conflict",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.source.lastSuccessfulSync).toBeNull();
    expect(repository.finish).toHaveBeenLastCalledWith(owner, expect.any(Object), expect.stringContaining("conflict"));
  });

  it("concilia as outras células antes de sinalizar os conflitos do lote", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "pending" });
    repository.seed({ ...repository.current(), key: "agua", label: "Água", categoryId: "agua",
      cell: "E2", amountCents: 1_000n, state: "synced" });
    gateway.setAmount("D2", 1_800n);
    gateway.setAmount("E2", 1_250n);
    await expect(service.sync(owner, sourceId)).rejects.toMatchObject({ code: "sheet_sync_conflicts" });
    expect(repository.current()).toMatchObject({ amountCents: 1_500n, remoteCents: 1_800n, state: "conflict" });
    expect(repository.current("agua")).toMatchObject({
      amountCents: 1_250n, baseCents: 1_250n, remoteCents: 1_250n, state: "synced",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.source.lastSuccessfulSync).toBeNull();
  });

  it("retoma após resposta de escrita perdida sem aplicar a mesma edição duas vezes", async () => {
    const { service, repository, gateway, edit } = setup({});
    const lostResponse = new Error("Resposta fictícia perdida após a escrita");
    gateway.writeCell.mockImplementationOnce(async (_source, cell, amount) => {
      gateway.setAmount(cell, amount);
      throw lostResponse;
    });
    await expect(edit()).rejects.toBe(lostResponse);
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_000n, state: "pending",
    });
    expect(repository.source.lastError).toBe("sheets_sync_failed");
    await service.sync(owner, sourceId);
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_500n, remoteCents: 1_500n, state: "synced",
    });
    expect(repository.source.lastError).toBeNull();
  });

  it("mantém a edição pendente quando a rede falha antes de escrever", async () => {
    const { service, repository, gateway, edit } = setup({});
    const network = new DomainError("sheets_unavailable", "Rede fictícia indisponível");
    gateway.writeCell.mockRejectedValueOnce(network);
    await expect(edit()).rejects.toBe(network);
    expect(repository.current()).toMatchObject({ amountCents: 1_500n, baseCents: 1_000n, state: "pending" });
    expect(repository.finish).toHaveBeenLastCalledWith(owner, expect.any(Object), "sheets_unavailable");
    await service.sync(owner, sourceId);
    expect(gateway.writeCell).toHaveBeenCalledTimes(2);
    expect(repository.current()).toMatchObject({ amountCents: 1_500n, baseCents: 1_500n, state: "synced" });
  });

  it("preserva conflito quando a releitura após escrita retorna outro valor", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.writeCell.mockImplementationOnce(async (_source, cell) => gateway.setAmount(cell, 1_800n));
    await expect(edit()).rejects.toMatchObject({ code: "sheet_write_conflict" });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_800n, state: "conflict",
    });
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
    expect(repository.source.lastSuccessfulSync).toBeNull();
  });

  it("sinaliza mudança concorrente na releitura anterior à escrita", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.read.mockImplementationOnce(async () => structuredClone(gateway.grid));
    gateway.read.mockImplementationOnce(async () => {
      gateway.setAmount("D2", 1_800n);
      return structuredClone(gateway.grid);
    });
    await expect(edit()).rejects.toMatchObject({ code: expect.stringContaining("conflict") });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_800n, state: "conflict",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.source.lastSuccessfulSync).toBeNull();
  });

  it("recusa edição de fórmula sem sobrescrever a fórmula nem o valor local", async () => {
    const { repository, gateway, edit } = setup({});
    const before = repository.current();
    gateway.setAmount("D2", 1_000n, "=SUM(OutraAba!A1:A2)");
    await expect(edit()).rejects.toMatchObject({ code: "sheet_cell_readonly" });
    expect(repository.current()).toEqual(before);
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(gateway.grid.rows[1]![3]!.userEnteredValue?.formulaValue).toBe("=SUM(OutraAba!A1:A2)");
  });

  it("não sobrescreve fórmula inserida na releitura imediatamente anterior à escrita", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.read.mockImplementationOnce(async () => structuredClone(gateway.grid));
    gateway.read.mockImplementationOnce(async () => {
      gateway.setAmount("D2", 1_000n, "=SUM(OutraAba!A1:A2)");
      return structuredClone(gateway.grid);
    });
    await expect(edit()).rejects.toMatchObject({ code: "sheet_edit_conflict" });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_000n, state: "conflict", writable: false,
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.source.lastSuccessfulSync).toBeNull();
  });

  it("marca conflito se o valor lido de volta coincide mas a célula virou fórmula", async () => {
    const { repository, gateway, edit } = setup({});
    gateway.writeCell.mockImplementationOnce(async (_source, cell, amount) => {
      gateway.setAmount(cell, amount, "=SUM(OutraAba!A1:A2)");
    });
    await expect(edit()).rejects.toMatchObject({ code: "sheet_write_conflict" });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_500n, state: "conflict", writable: false,
    });
  });

  it("puxa o cache de fórmula e comunica que a célula ficou somente leitura", async () => {
    const { service, repository, gateway } = setup({});
    gateway.setAmount("D2", 1_250n, "=SUM(OutraAba!A1:A2)");
    await service.sync(owner, sourceId);
    expect(repository.current()).toMatchObject({
      amountCents: 1_250n, baseCents: 1_250n, remoteCents: 1_250n, writable: false, state: "synced",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("preserva edição local e sinaliza conflito se o remoto virou fórmula", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "pending" });
    gateway.setAmount("D2", 1_000n, "=SUM(OutraAba!A1:A2)");
    await expect(service.sync(owner, sourceId)).rejects.toMatchObject({ code: expect.stringContaining("conflict") });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_000n, state: "conflict", writable: false,
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("não resolve conflito silenciosamente quando o remoto volta à base", async () => {
    const { service, repository, gateway } = setup({
      amountCents: 1_500n, remoteCents: 1_800n, state: "conflict",
    });
    await expect(service.sync(owner, sourceId)).rejects.toMatchObject({ code: expect.stringContaining("conflict") });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_000n, remoteCents: 1_000n, state: "conflict",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("aceita explicitamente o remoto sem enviar o valor local antigo", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "conflict" });
    gateway.setAmount("D2", 1_800n);
    await service.useRemote(owner, { sourceId, month, key: "cartao", revision: 1, remoteCents: 1_800n });
    expect(repository.current()).toMatchObject({
      amountCents: 1_800n, baseCents: 1_800n, remoteCents: 1_800n, state: "synced",
    });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("exige que a confirmação de sobrescrita corresponda ao remoto atual", async () => {
    const { repository, gateway, edit } = setup({ amountCents: 1_500n, state: "conflict" });
    const before = repository.current();
    gateway.setAmount("D2", 1_900n);
    await expect(edit({ overwriteRemoteCents: 1_800n }))
      .rejects.toMatchObject({ code: "sheet_stale_conflict" });
    expect(repository.current()).toEqual(before);
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("envia a escolha local somente após confirmação do remoto observado", async () => {
    const { repository, gateway, edit } = setup({ amountCents: 1_500n, state: "conflict" });
    gateway.setAmount("D2", 1_800n);
    await edit({ overwriteRemoteCents: 1_800n });
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_500n, remoteCents: 1_500n, state: "synced",
    });
    expect(gateway.writeCell).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: sourceId, spreadsheetId: "planilha-ficticia", sheetId: 7 }), "D2", 1_500n,
    );
  });

  it.each(["edit", "useRemote"] as const)("recusa revisão local obsoleta em %s antes de ler ou escrever Google", async (operation) => {
    const { service, repository, gateway, edit } = setup({ revision: 2 });
    const before = repository.current();
    const action = operation === "edit" ? edit() : service.useRemote(owner, {
      sourceId, month, key: "cartao", revision: 1, remoteCents: 1_000n,
    });
    await expect(action).rejects.toMatchObject({ code: "sheet_stale_edit" });
    expect(repository.current()).toEqual(before);
    expect(gateway.read).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("recusa aceitar um remoto que mudou após a tela de conflito", async () => {
    const { service, repository, gateway } = setup({ amountCents: 1_500n, state: "conflict" });
    const before = repository.current();
    gateway.setAmount("D2", 1_900n);
    await expect(service.useRemote(owner, { sourceId, month, key: "cartao", revision: 1, remoteCents: 1_800n }))
      .rejects.toMatchObject({ code: "sheet_stale_conflict" });
    expect(repository.current()).toEqual(before);
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });
});

describe("SheetSyncService: falhas e lease", () => {
  it("recusa um valor acima da precisão Google antes de criar uma pendência impossível de enviar", async () => {
    const { repository, gateway, edit } = setup({});
    const before = repository.current();
    await expect(edit({ amountCents: 100_000_000_000_000n })).rejects.toMatchObject({ code: "invalid_money" });
    expect(repository.current()).toEqual(before);
    expect(repository.saveCell).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });
  it("preserva o erro original quando finalizar o lease também falha", async () => {
    const { service, repository, gateway } = setup({});
    const original = new DomainError("sheets_unavailable", "Erro de rede fictício");
    gateway.read.mockRejectedValueOnce(original);
    repository.finishFailure = new DomainError("sheet_lease_lost", "Lease fictício expirado");
    await expect(service.sync(owner, sourceId)).rejects.toBe(original);
    expect(repository.finish).toHaveBeenCalledExactlyOnceWith(owner, expect.any(Object), "sheets_unavailable");
    expect(repository.current()).toMatchObject({ amountCents: 1_000n, baseCents: 1_000n, state: "synced" });
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("não escreve após perder o lease e mantém a edição pendente", async () => {
    const { repository, gateway, edit } = setup({});
    const expired = new DomainError("sheet_lease_lost", "Lease fictício expirado");
    repository.renew.mockRejectedValueOnce(expired);
    await expect(edit()).rejects.toBe(expired);
    expect(repository.current()).toMatchObject({ amountCents: 1_500n, baseCents: 1_000n, state: "pending" });
    expect(gateway.writeCell).not.toHaveBeenCalled();
    expect(repository.finish).toHaveBeenLastCalledWith(owner, expect.any(Object), "sheet_lease_lost");
  });

  it("recusa uma execução simultânea antes de criar cliente ou tocar valores", async () => {
    const { service, repository, gateway, clientFactory } = setup({});
    await repository.acquire(owner, sourceId);
    await expect(service.sync(owner, sourceId)).rejects.toMatchObject({ code: "sheet_busy" });
    expect(clientFactory).not.toHaveBeenCalled();
    expect(repository.finish).not.toHaveBeenCalled();
    expect(gateway.writeCell).not.toHaveBeenCalled();
  });

  it("preserva o valor confirmado remotamente quando só o fechamento do lease falha", async () => {
    const { repository, gateway, edit } = setup({});
    const finishError = new Error("Falha fictícia de fechamento");
    repository.finishFailure = finishError;
    await expect(edit()).rejects.toBe(finishError);
    expect(repository.current()).toMatchObject({
      amountCents: 1_500n, baseCents: 1_500n, remoteCents: 1_500n, state: "synced",
    });
    expect(gateway.writeCell).toHaveBeenCalledTimes(1);
    expect(repository.finish).toHaveBeenCalledTimes(2);
  });
});
