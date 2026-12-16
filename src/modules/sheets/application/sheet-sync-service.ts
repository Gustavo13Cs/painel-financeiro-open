import "server-only";

import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_SHEET_WRITE_CENTS, mergeSheetCell, parseSheetPlan, type SheetGrid, type SheetMonth } from "../domain/sheet-plan";
import { validateSheetExtra, type SheetExtraInput, type SheetExtraReceipt } from "../domain/sheet-extra";
import { sheetProjectionBaseline } from "../domain/sheet-projection";
import type { Fence, SheetSource, SheetStoredCell, SheetsRepository } from "./sheets-repository";

export interface SheetGateway {
  read(source: SheetSource): Promise<SheetGrid>;
  writeCell(source: SheetSource, cell: string, amountCents: bigint): Promise<void>;
}

type ClientFactory = (context: OwnerContext) => Promise<SheetGateway>;

function fail(code: string, message: string): never { throw new DomainError(code, message); }

function sourceMonth(source: SheetSource, month: string): string {
  const parsed = parseYearMonth(month);
  if (!parsed.startsWith(`${source.year}-`)) fail("sheet_month_mismatch", "Escolha um mês do ano desta planilha.");
  return parsed;
}

function findMonth(months: SheetMonth[], month: string): SheetMonth {
  return months.find((entry) => entry.month === month)
    ?? fail("sheet_month_missing", "O mês não foi encontrado na planilha.");
}

function isSalaryCell(cell: SheetStoredCell): boolean {
  return cell.key === "salario" && cell.kind === "income" && cell.cell === `B${Number(cell.month.slice(5)) + 1}`;
}

/** Network calls never run inside a database transaction. Every persistence step checks the lease. */
export class SheetSyncService {
  constructor(readonly repository: SheetsRepository, private readonly clientFactory: ClientFactory,
    private readonly sourceAllowed: (source: SheetSource) => boolean = () => true) {}

  async preview(context: OwnerContext, sourceId: string, month: string) {
    const source = await this.requireSource(context, sourceId);
    sourceMonth(source, month);
    const client = await this.clientFactory(context);
    return findMonth(parseSheetPlan(await client.read(source), source.year), month);
  }

  async ensureYear(context: OwnerContext, sourceId: string): Promise<{ activatedMonths: string[] }> {
    const selected = await this.requireSource(context, sourceId);
    if (selected.year < 2027) fail("sheet_extra_month_readonly", "A ativação automática está disponível a partir de 2027.");
    return this.withLease(context, sourceId, async (source, client, fence) => {
      if (source.year < 2027) fail("sheet_extra_month_readonly", "A ativação automática está disponível a partir de 2027.");
      const existing = new Set((await this.repository.listCells(context, sourceId)).map(cell => cell.month));
      const months = parseSheetPlan(await client.read(source), source.year);
      const activatedMonths: string[] = [];
      for (const month of months) {
        if (existing.has(month.month)) continue;
        await this.repository.renew(context, fence);
        await this.repository.replaceMonth(context, fence, month.month, month.cells.map(cell => ({
          ...cell, baseCents: cell.amountCents, remoteCents: cell.amountCents, state: "synced" as const,
        })), true);
        activatedMonths.push(month.month);
      }
      return { activatedMonths };
    });
  }

  async addExtra(context: OwnerContext, command: SheetExtraInput): Promise<SheetExtraReceipt> {
    const input = validateSheetExtra(command);
    const source = await this.requireSource(context, input.sourceId);
    sourceMonth(source, input.month);
    const fence = await this.repository.acquire(context, source.id);
    try {
      const receipt = await this.repository.queueExtra(context, fence, input);
      // Queuing is local persistence, not a successful Google synchronization.
      await this.repository.release(context, fence);
      return receipt;
    } catch (error) {
      try { await this.repository.release(context, fence); } catch { /* A newer lease cannot be released. */ }
      throw error;
    }
  }

  async setSalary(context: OwnerContext, input: {
    sourceId: string; month: string; revision: number; amountCents: bigint;
  }): Promise<SheetStoredCell["state"] | "unchanged"> {
    if (typeof input.amountCents !== "bigint" || input.amountCents < 0n || input.amountCents > MAX_SHEET_WRITE_CENTS) {
      fail("invalid_money", "Informe um salário a partir de zero, dentro do limite da planilha.");
    }
    const source = await this.requireSource(context, input.sourceId);
    const month = sourceMonth(source, input.month);
    if (month < "2027-01") fail("sheet_month_readonly", "O salário do painel pode ser editado a partir de janeiro de 2027.");
    const readSalary = async () => (await this.repository.listCells(context, source.id, month)).find(isSalaryCell);
    const fence = await this.repository.acquire(context, source.id);
    try {
      const stored = await readSalary();
      if (!stored || stored.revision !== input.revision) fail("sheet_stale_edit", "O salário mudou. Cancele e reabra a edição para conferir o valor atualizado.");
      if (stored.state === "conflict") fail("sheet_edit_conflict", "Revise o conflito do salário em Planejamento antes de editar.");
      if (!stored.writable) fail("sheet_cell_readonly", "O salário contém fórmula ou validação. Edite o valor no Google Sheets.");
      if (stored.amountCents === input.amountCents && stored.state === "synced") return "unchanged";

      // Save the absolute amount first. Only this month's salary is sent to Google.
      const pending: SheetStoredCell = { ...stored, amountCents: input.amountCents, state: "pending" };
      await this.repository.saveCell(context, fence, pending, stored.revision);
      try {
        const client = await this.clientFactory(context);
        const months = parseSheetPlan(await client.read(source), source.year);
        await this.reconcile(context, source, client, fence, { ...pending, revision: stored.revision + 1 }, months);
      } catch (error) {
        // Read back the durable state even if delivery failed after a write or conflict.
        if (error instanceof DomainError && error.code === "sheet_fence_expired") throw error;
      }
      const saved = await readSalary();
      if (!saved || saved.amountCents !== input.amountCents) fail("sheet_stale_edit", "O salário mudou. Confira o valor atualizado antes de editar.");
      return saved.state;
    } finally {
      await this.repository.release(context, fence);
    }
  }

  async syncPendingSalaries(context: OwnerContext, sourceId: string, months: string[]): Promise<void> {
    const source = await this.requireSource(context, sourceId);
    if (source.year < 2027) fail("sheet_month_readonly", "O salário do painel pode ser editado a partir de janeiro de 2027.");
    const selected = new Set(months.map(month => sourceMonth(source, month)));
    if (!selected.size) return;

    const fence = await this.repository.acquire(context, source.id);
    try {
      const pending = (await this.repository.listCells(context, source.id)).filter(cell =>
        selected.has(cell.month) && isSalaryCell(cell) && cell.writable && cell.state === "pending");
      if (!pending.length) return;
      const client = await this.clientFactory(context);
      await this.reconcileCells(context, source, client, fence, pending);
    } finally {
      // A entrega de salários não comprova uma sincronização completa da fonte.
      await this.repository.release(context, fence);
    }
  }

  async activate(context: OwnerContext, sourceId: string, month: string, fingerprint: string) {
    return this.withLease(context, sourceId, async (source, client, fence) => {
      sourceMonth(source, month);
      const preview = findMonth(parseSheetPlan(await client.read(source), source.year), month);
      if (preview.fingerprint !== fingerprint) fail("sheet_preview_expired", "A planilha mudou. Confira uma nova prévia antes de ativar.");
      await this.repository.replaceMonth(context, fence, month, preview.cells.map((cell) => ({
        ...cell, amountCents: cell.amountCents, baseCents: cell.amountCents,
        remoteCents: cell.amountCents, state: "synced" as const,
      })), true);
    });
  }

  async sync(context: OwnerContext, sourceId: string) {
    return this.withLease(context, sourceId, async (source, client, fence) => {
      const stored = await this.repository.listCells(context, source.id);
      if (stored.length === 0) return;
      await this.reconcileCells(context, source, client, fence, stored);
      if ((await this.repository.listCells(context, source.id)).some((cell) => cell.state === "conflict")) {
        fail("sheet_sync_conflicts", "Consulta concluída com conflitos. Revise as alterações no planejamento.");
      }
    });
  }

  async edit(context: OwnerContext, input: {
    sourceId: string; month: string; key: string; amountCents: bigint; revision: number;
    overwriteRemoteCents?: bigint;
    projectionBaselineCents?: bigint;
  }, guard?: () => Promise<boolean>) {
    if (input.amountCents < 0n || input.amountCents > MAX_SHEET_WRITE_CENTS) fail("invalid_money", "Informe um valor positivo ou zero dentro da precisão aceita pelo Google Sheets.");
    if (input.projectionBaselineCents !== undefined && (input.key !== "cartao" || typeof input.projectionBaselineCents !== "bigint"
      || input.projectionBaselineCents < 0n || input.projectionBaselineCents > MAX_SHEET_WRITE_CENTS)) {
      fail("sheet_stale_projection", "A base do planejamento mudou. Sincronize antes de enviar a projeção.");
    }
    return this.withLease(context, input.sourceId, async (source, client, fence) => {
      sourceMonth(source, input.month);
      if (guard && !await guard()) {
        fail("sheet_stale_projection", "A projeção mudou; o reenvio automático retomará o valor atual.");
      }
      const stored = (await this.repository.listCells(context, source.id, input.month)).find((cell) => cell.key === input.key);
      if (!stored || stored.revision !== input.revision) fail("sheet_stale_edit", "Este valor mudou. Atualize a página antes de editar.");
      if (input.projectionBaselineCents !== undefined && (stored.state !== "synced"
        || sheetProjectionBaseline(stored) !== input.projectionBaselineCents)) {
        fail("sheet_stale_projection", "A base do planejamento mudou. Sincronize antes de enviar a projeção.");
      }
      const months = parseSheetPlan(await client.read(source), source.year);
      const remote = findMonth(months, input.month).cells.find((cell) => cell.key === input.key)!;
      if (!remote.writable) fail("sheet_cell_readonly", "Esta célula contém fórmula ou validação. Edite-a no Google Sheets.");
      const confirmedOverwrite = input.overwriteRemoteCents !== undefined;
      if (confirmedOverwrite && remote.amountCents !== input.overwriteRemoteCents) {
        fail("sheet_stale_conflict", "O valor no Google mudou novamente. Sincronize e revise o conflito.");
      }
      const conflict = !confirmedOverwrite && remote.amountCents !== stored.baseCents && remote.amountCents !== input.amountCents;
      const pending: SheetStoredCell = {
        ...stored, amountCents: input.amountCents, remoteCents: remote.amountCents,
        baseCents: confirmedOverwrite ? remote.amountCents : stored.baseCents,
        writable: true, state: conflict ? "conflict" : "pending",
        projectionBaselineCents: !conflict && input.projectionBaselineCents !== undefined ? input.projectionBaselineCents : null,
        projectionWrittenCents: !conflict && input.projectionBaselineCents !== undefined ? input.amountCents : null,
      };
      await this.repository.saveCell(context, fence, pending, stored.revision);
      if (conflict) fail("sheet_edit_conflict", "Há duas alterações neste valor. Sua edição foi preservada para revisão.");
      await this.reconcile(context, source, client, fence, { ...pending, revision: stored.revision + 1 }, months);
      const saved = (await this.repository.listCells(context, source.id, input.month)).find((cell) => cell.key === input.key);
      if (saved?.state === "conflict") fail("sheet_edit_conflict", "O valor mudou durante a edição. Suas alterações foram preservadas para revisão.");
    });
  }

  async useRemote(context: OwnerContext, input: { sourceId: string; month: string; key: string; revision: number; remoteCents: bigint }) {
    return this.withLease(context, input.sourceId, async (source, client, fence) => {
      sourceMonth(source, input.month);
      const stored = (await this.repository.listCells(context, source.id, input.month)).find((cell) => cell.key === input.key);
      if (!stored || stored.revision !== input.revision) fail("sheet_stale_edit", "Este valor mudou. Atualize a página antes de revisar.");
      const remote = findMonth(parseSheetPlan(await client.read(source), source.year), input.month).cells.find((cell) => cell.key === input.key)!;
      if (remote.amountCents !== input.remoteCents) fail("sheet_stale_conflict", "O valor no Google mudou novamente. Sincronize e revise o conflito.");
      await this.repository.saveCell(context, fence, { ...stored,
        amountCents: remote.amountCents, baseCents: remote.amountCents, remoteCents: remote.amountCents,
        writable: remote.writable, state: "synced",
        projectionBaselineCents: null, projectionWrittenCents: null,
      }, stored.revision);
    });
  }

  private async reconcileCells(context: OwnerContext, source: SheetSource, client: SheetGateway,
    fence: Fence, cells: SheetStoredCell[]): Promise<void> {
    let months = parseSheetPlan(await client.read(source), source.year);
    for (const cell of cells) {
      await this.repository.renew(context, fence);
      const result = await this.reconcile(context, source, client, fence, cell, months);
      if (result) months = result;
    }
  }

  private async reconcile(context: OwnerContext, source: SheetSource, client: SheetGateway,
    fence: Fence, stored: SheetStoredCell, months: SheetMonth[]): Promise<SheetMonth[] | null> {
    const remote = findMonth(months, stored.month).cells.find((cell) => cell.key === stored.key)
      ?? fail("sheet_mapping_changed", "O mapeamento da planilha mudou. Revise a conexão.");
    let decision = mergeSheetCell(stored.baseCents.toString(), stored.amountCents.toString(), remote.amountCents.toString());
    // Reverting a pending salary to its original value is still an explicit edit.
    if (stored.key === "salario" && stored.state === "pending" && decision === "pull") decision = "conflict";
    // An unresolved conflict needs an explicit choice, even if the remote value later returns to its base.
    if (stored.state === "conflict" && remote.amountCents !== stored.amountCents) decision = "conflict";
    if (decision === "push" && !remote.writable) decision = "conflict";
    if (decision === "push") {
      // Google Sheets has no cell-level compare-and-set. Re-read immediately before writing,
      // then read back. Concurrent human edits in that small interval remain a provider limitation.
      await this.repository.renew(context, fence);
      const fresh = parseSheetPlan(await client.read(source), source.year);
      const current = findMonth(fresh, stored.month).cells.find((cell) => cell.key === stored.key)!;
      if (!current.writable || current.amountCents !== remote.amountCents || current.cell !== stored.cell) {
        await this.repository.saveCell(context, fence, { ...stored, remoteCents: current.amountCents,
          writable: current.writable, state: "conflict", projectionBaselineCents: null, projectionWrittenCents: null }, stored.revision);
        return fresh;
      }
      await this.repository.renew(context, fence);
      await client.writeCell(source, stored.cell, stored.amountCents);
      const verified = parseSheetPlan(await client.read(source), source.year);
      const observed = findMonth(verified, stored.month).cells.find((cell) => cell.key === stored.key)!;
      if (observed.amountCents !== stored.amountCents || !observed.writable) {
        await this.repository.saveCell(context, fence, { ...stored, remoteCents: observed.amountCents,
          writable: observed.writable, state: "conflict", projectionBaselineCents: null, projectionWrittenCents: null }, stored.revision);
        fail("sheet_write_conflict", "O Google retornou outro valor. Sua alteração está preservada para revisão.");
      }
      await this.repository.saveCell(context, fence, { ...stored,
        baseCents: observed.amountCents, remoteCents: observed.amountCents, state: "synced", writable: true,
      }, stored.revision);
      return verified;
    }
    const amountCents = decision === "pull" ? remote.amountCents : stored.amountCents;
    const clearProjection = !remote.writable || (stored.projectionWrittenCents != null && remote.amountCents !== stored.projectionWrittenCents);
    const next = { ...stored, amountCents, remoteCents: remote.amountCents, writable: remote.writable,
      baseCents: decision === "conflict" ? stored.baseCents : remote.amountCents,
      projectionBaselineCents: clearProjection ? null : stored.projectionBaselineCents ?? null,
      projectionWrittenCents: clearProjection ? null : stored.projectionWrittenCents ?? null,
      state: decision === "conflict" ? "conflict" as const : "synced" as const };
    if (next.amountCents !== stored.amountCents || next.remoteCents !== stored.remoteCents
      || next.baseCents !== stored.baseCents || next.state !== stored.state || next.writable !== stored.writable
      || next.projectionBaselineCents !== (stored.projectionBaselineCents ?? null)
      || next.projectionWrittenCents !== (stored.projectionWrittenCents ?? null)) {
      await this.repository.saveCell(context, fence, next, stored.revision);
    }
    return null;
  }

  private async requireSource(context: OwnerContext, id: string) {
    const source = await this.repository.getSource(context, id);
    if (!source || !this.sourceAllowed(source)) fail("sheet_source_missing", "Planilha não encontrada nas fontes autorizadas deste espaço.");
    return source;
  }

  private async withLease<T>(context: OwnerContext, sourceId: string,
    operation: (source: SheetSource, client: SheetGateway, fence: Fence) => Promise<T>): Promise<T> {
    const source = await this.requireSource(context, sourceId);
    const fence = await this.repository.acquire(context, sourceId);
    try {
      const client = await this.clientFactory(context);
      const result = await operation(source, client, fence);
      await this.repository.finish(context, fence);
      return result;
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "sheets_sync_failed";
      try { await this.repository.finish(context, fence, code); } catch { /* An expired worker cannot finalize a newer run. */ }
      throw error;
    }
  }
}
