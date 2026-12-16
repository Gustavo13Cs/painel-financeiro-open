import "server-only";

import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import type { BankRepository, BankSnapshot, BankSource } from "./bank-repository";

export type BankTiming = { sourceUpdatedAt: Date | null; nextAutoSyncAt: Date | null };
export interface BankGateway { readSnapshot(itemId: string): Promise<BankSnapshot & BankTiming> }
type SyncResult = { status: "skipped" } | ({ status: "synced" } & BankTiming);

export class BankSyncService {
  constructor(private readonly repository: BankRepository,
    private readonly clientFactory: (context: OwnerContext) => Promise<BankGateway>,
    private readonly sourceAllowed: (source: BankSource) => boolean,
    private readonly now: () => number = Date.now) {}

  async sync(context: OwnerContext, sourceId: string, options: { force?: boolean } = {}): Promise<SyncResult> {
    const source = await this.repository.getSource(context, sourceId);
    if (!source || !this.sourceAllowed(source)) {
      throw new DomainError("bank_source_missing", "Conexão não encontrada nas fontes autorizadas deste espaço.");
    }
    if (!options.force && source.lastAttempt && this.now() - source.lastAttempt.getTime() < 60 * 60_000) return { status: "skipped" };
    const fence = await this.repository.acquire(context, sourceId);
    try {
      const client = await this.clientFactory(context);
      const { sourceUpdatedAt, nextAutoSyncAt, ...snapshot } = await client.readSnapshot(source.itemId);
      await this.repository.renew(context, fence);
      await this.repository.complete(context, fence, snapshot);
      return { status: "synced", sourceUpdatedAt, nextAutoSyncAt };
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "bank_sync_failed";
      try { await this.repository.finishFailure(context, fence, code); } catch { /* A lost lease cannot complete a newer run. */ }
      throw error;
    }
  }
}
