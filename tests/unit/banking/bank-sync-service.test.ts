import { describe, expect, it, vi } from "vitest";
import { BankSyncService } from "@/modules/banking/application/bank-sync-service";
import type { BankRepository, BankSource } from "@/modules/banking/application/bank-repository";
import { DomainError } from "@/shared/domain/domain-error";

const owner = { ownerId: "fictitious-bank-owner" };
const source: BankSource = { id: "fixture-source", institution: "nubank", itemId: "fixture-item", lastAttempt: null,
  lastSuccessfulSync: null, lastError: null, lastCompletedVersion: 0 };
const now = new Date("2026-12-02T12:00:00Z").getTime();

function setup(selected: BankSource | null = source, allowed = true) {
  const repository: BankRepository = {
    ensureSource: vi.fn(), listSources: vi.fn(), listStatements: vi.fn(), listOpenPreviews: vi.fn(), setExpectedClosingDate: vi.fn(),
    getSource: vi.fn().mockResolvedValue(selected),
    acquire: vi.fn().mockResolvedValue({ sourceId: source.id, version: 3 }),
    renew: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined),
    finishFailure: vi.fn().mockResolvedValue(undefined),
  };
  const gateway = { readSnapshot: vi.fn().mockResolvedValue({ statements: [], openPreviews: [], transactionBillLinks: [],
    sourceUpdatedAt: null, nextAutoSyncAt: null }) };
  const factory = vi.fn().mockResolvedValue(gateway);
  return { repository, gateway, factory, service: new BankSyncService(repository, factory, () => allowed, () => now) };
}

describe("sincronização de observações bancárias", () => {
  it.each([[null, true], [source, false]] as const)("recusa fonte ausente ou retirada da configuração antes da rede", async (selected, allowed) => {
    const { service, repository, factory } = setup(selected, allowed);
    await expect(service.sync(owner, source.id)).rejects.toMatchObject({ code: "bank_source_missing" });
    expect(repository.getSource).toHaveBeenCalledWith(owner, source.id);
    expect(factory).not.toHaveBeenCalled(); expect(repository.acquire).not.toHaveBeenCalled();
  });
  it("job respeita uma hora desde a tentativa e o comando manual pode consultar antes", async () => {
    const { service, repository, gateway } = setup({ ...source, lastAttempt: new Date(now - 30_000) });
    expect(await service.sync(owner, source.id)).toEqual({ status: "skipped" });
    expect(repository.acquire).not.toHaveBeenCalled(); expect(gateway.readSnapshot).not.toHaveBeenCalled();
    expect(await service.sync(owner, source.id, { force: true })).toEqual({ status: "synced", sourceUpdatedAt: null, nextAutoSyncAt: null });
    expect(gateway.readSnapshot).toHaveBeenCalledExactlyOnceWith(source.itemId);
  });
  it("persiste e conclui somente depois da leitura completa e renovação da autorização", async () => {
    const { service, repository, gateway } = setup();
    const statements = [{ accountId: "fixture-account", billId: "fixture-bill", accountLabel: "Cartão fictício",
      totalCents: 12_345n, reportedTotal: "123.45", roundedToCents: false, currency: "BRL", dueDate: "2026-12-10", closingDate: null }];
    const snapshot = { statements, openPreviews: [{ accountId: "fixture-account", accountLabel: "Cartão fictício", periodKey: "2026-12", totalCents: 100n, reportedTotal: "1.00", roundedToCents: false, transactionIds: ["fixture-transaction"], excludedPaymentCount: 0 }], transactionBillLinks: [] };
    const timing = { sourceUpdatedAt: new Date(now - 45_000), nextAutoSyncAt: new Date(now + 86_355_000) };
    gateway.readSnapshot.mockResolvedValue({ ...snapshot, ...timing });
    expect(await service.sync(owner, source.id)).toEqual({ status: "synced", ...timing });
    expect(repository.complete).toHaveBeenCalledWith(owner, { sourceId: source.id, version: 3 }, snapshot);
    expect(vi.mocked(repository.renew).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(repository.complete).mock.invocationCallOrder[0]!);
    expect(repository.finishFailure).not.toHaveBeenCalled();
  });
  it("falha de coleta preserva o conjunto anterior e só registra código controlado", async () => {
    const { service, repository, gateway } = setup();
    const error = new DomainError("pluggy_item_incomplete", "Coleta incompleta fictícia.");
    gateway.readSnapshot.mockRejectedValue(error);
    await expect(service.sync(owner, source.id)).rejects.toBe(error);
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.finishFailure).toHaveBeenCalledWith(owner, expect.any(Object), "pluggy_item_incomplete");
  });
  it("perder a lease impede a confirmação e falha ao finalizar não mascara a causa", async () => {
    const { service, repository } = setup();
    const error = new DomainError("bank_fence_expired", "Lease fictícia vencida.");
    vi.mocked(repository.renew).mockRejectedValue(error);
    vi.mocked(repository.finishFailure).mockRejectedValue(new Error("secondary fixture"));
    await expect(service.sync(owner, source.id)).rejects.toBe(error);
    expect(repository.complete).not.toHaveBeenCalled();
  });
  it("falha inesperada não vira um código contendo payload externo", async () => {
    const { service, repository, gateway } = setup();
    gateway.readSnapshot.mockRejectedValue(new Error("private-provider-payload"));
    await expect(service.sync(owner, source.id)).rejects.toThrow();
    expect(repository.finishFailure).toHaveBeenCalledWith(owner, expect.any(Object), "bank_sync_failed");
  });
});
