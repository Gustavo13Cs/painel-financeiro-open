import "server-only";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { readAuthConfig } from "@/server/auth/config";
import { readBankPilotConfig } from "@/modules/banking/application/pluggy-config";
import { BankSyncService } from "@/modules/banking/application/bank-sync-service";
import { PluggyClient } from "@/modules/banking/infrastructure/pluggy-client";
import { PgBankRepository } from "@/modules/banking/infrastructure/pg-bank-repository";
import { DomainError } from "@/shared/domain/domain-error";
import type { OwnerContext } from "@/shared/auth/owner-context";

let repository: PgBankRepository | undefined;

function config() {
  const mode = process.env.PLUGGY_CONFIG_SOURCE ?? (process.env.NODE_ENV === "production" ? "environment" : "private-file");
  if (mode === "environment") return readBankPilotConfig();
  if (mode !== "private-file") throw new DomainError("pluggy_configuration_missing", "Confira a configuração privada das conexões bancárias.");
  try {
    return readBankPilotConfig({ ...process.env, ...parseEnv(readFileSync(join(process.cwd(), ".env.pluggy.local"), "utf8")) });
  } catch {
    throw new DomainError("pluggy_configuration_missing", "Preencha a configuração privada das conexões bancárias.");
  }
}

export function bankConfigReady() { try { config(); return true; } catch { return false; } }

export function getBankRepository() {
  if (repository) return repository;
  if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
  repository = new PgBankRepository(createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })));
  return repository;
}

export async function ensureBankSources(context: OwnerContext) {
  if (!bankConfigReady()) return [];
  const sources = [];
  for (const connection of config().connections) sources.push(await getBankRepository().ensureSource(context, connection));
  return sources;
}

export function getBankSyncService() {
  return new BankSyncService(getBankRepository(), async (context) => {
    const auth = readAuthConfig();
    if (!auth || auth.ownerSubject !== context.ownerId) throw new DomainError("bank_owner_invalid", "O acesso às conexões não está autorizado.");
    return new PluggyClient(config());
  }, (source) => config().connections.some((connection) => connection.institution === source.institution && connection.itemId.toLowerCase() === source.itemId.toLowerCase()));
}
