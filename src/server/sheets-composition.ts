import "server-only";

import type { Account } from "next-auth";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { readAuthConfig } from "@/server/auth/config";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import { SheetSyncService } from "@/modules/sheets/application/sheet-sync-service";
import type { SheetSource } from "@/modules/sheets/application/sheets-repository";
import { configuredSheetSources } from "@/modules/sheets/application/source-config";
import { PgSheetsRepository } from "@/modules/sheets/infrastructure/pg-sheets-repository";
import { GoogleSheetsClient, refreshGoogleAccessToken } from "@/modules/sheets/infrastructure/google-sheets-client";
import { readIntegrationKey, TokenVault } from "@/modules/sheets/infrastructure/token-vault";

export const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
let repository: PgSheetsRepository | undefined;

export function getSheetsRepository() {
  if (repository) return repository;
  if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
  repository = new PgSheetsRepository(createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })));
  return repository;
}

export function sheetsEncryptionReady() {
  try { readIntegrationKey(); return true; } catch { return false; }
}

export async function ensureSheetSources(context: OwnerContext) {
  const repo = getSheetsRepository();
  const sources = [];
  for (const source of configuredSheetSources()) sources.push(await repo.ensureSource(context, source));
  return sources;
}

export function salarySourceIds(sources: SheetSource[], month: string) {
  return sources.filter(source => source.year >= Number(month.slice(0, 4))).map(source => source.id);
}

export async function deliverSalaryUpdates(context: OwnerContext, updated: { sourceId: string; month: string }[]) {
  if (!await getSheetsRepository().getGrant(context)) return;
  const service = getSheetSyncService();
  for (const sourceId of new Set(updated.map(row => row.sourceId))) {
    const months = updated.filter(row => row.sourceId === sourceId).map(row => row.month);
    try {
      await service.syncPendingSalaries(context, sourceId, months);
    } catch {
      // The regular Sheets job retries pending cells, including interrupted batches.
      console.warn("salary_sync_deferred");
    }
  }
}

export async function saveSheetsGrant(ownerId: string, account: Account, intentHash: string) {
  const config = readAuthConfig();
  if (!config || config.ownerSubject !== ownerId || account.provider !== "google"
    || account.providerAccountId !== ownerId || !account.scope?.split(/\s+/).includes(SHEETS_SCOPE)) {
    throw new Error("Permissão de integração inválida.");
  }
  const context = { ownerId };
  const repo = getSheetsRepository();
  const vault = new TokenVault(readIntegrationKey());
  if (account.refresh_token) {
    await repo.saveGrant(context, { refreshTokenCipher: vault.seal(account.refresh_token, `google-sheets:${ownerId}`), scope: SHEETS_SCOPE }, intentHash);
  } else {
    const previous = await repo.getGrant(context);
    if (!previous) throw new Error("Autorize o acesso offline às planilhas novamente.");
    await repo.saveGrant(context, previous, intentHash);
  }
  await ensureSheetSources(context);
}

export function getSheetSyncService() {
  const repo = getSheetsRepository();
  return new SheetSyncService(repo, async (context) => {
    const grant = await repo.getGrant(context);
    const config = readAuthConfig();
    if (!grant || grant.scope !== SHEETS_SCOPE || !config || config.ownerSubject !== context.ownerId) {
      throw new DomainError("sheets_reauthorization_required", "Conecte o Google para sincronizar suas planilhas.");
    }
    const refreshToken = new TokenVault(readIntegrationKey()).open(grant.refreshTokenCipher, `google-sheets:${context.ownerId}`);
    const token = await refreshGoogleAccessToken(refreshToken, { clientId: config.clientId, clientSecret: config.clientSecret });
    return new GoogleSheetsClient(token.accessToken);
  }, (source) => configuredSheetSources().some((allowed) => allowed.spreadsheetId === source.spreadsheetId
    && allowed.year === source.year && allowed.sheetId === source.sheetId && allowed.tabTitle === source.tabTitle));
}
