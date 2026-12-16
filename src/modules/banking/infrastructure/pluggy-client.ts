import "server-only";

import { z } from "zod";
import { DomainError } from "@/shared/domain/domain-error";
import type { BankTiming } from "../application/bank-sync-service";
import { parseBankStatement, type BankStatement, type DecimalSource } from "../domain/bank-statement";
import { buildBankOpenPreviews, type BankSnapshot } from "../domain/bank-open-preview";
import { parseBankPurchase, type BankPurchase } from "../domain/bank-purchase";

export type BankInspection = {
  status: string;
  consentExpiresAt: string | null;
  accountCount: number;
  creditCardCount: number;
  billCount: number | null;
  warnings: string[];
};

const BASE_URL = "https://api.pluggy.ai";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const MAX_ACCOUNTS = 1000;
const MAX_CARDS = 20;
const MAX_BILLS = 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_TRANSACTION_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TRANSACTIONS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const KEY_LIFETIME_MS = 115 * 60_000;
const BILLS_UNAVAILABLE = Symbol("bills unavailable");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER = /^(?:(?:example|replace|your|placeholder|todo|change[-_]?me)(?:$|[-_.])|<|\$\{)/i;
const ITEM_STATUSES = new Set(["UPDATED", "UPDATING", "LOGIN_ERROR", "OUTDATED", "WAITING_USER_INPUT"]);
const timestamp = z.iso.datetime({ offset: true });

// These optional hints describe the connection, not the time we read a transaction.
function connectionTime(value: unknown): Date | null {
  const parsed = timestamp.safeParse(value);
  if (!parsed.success) return null;
  const time = Date.parse(parsed.data);
  return Number.isFinite(time) ? new Date(time) : null;
}

function failure(code: string): DomainError {
  const messages: Record<string, string> = {
    pluggy_configuration_invalid: "Confira as credenciais privadas do Pluggy.",
    pluggy_invalid_item: "Confira o identificador privado da conexão no Meu Pluggy.",
    pluggy_authentication_failed: "As credenciais do Pluggy precisam ser verificadas.",
    pluggy_permission_denied: "O Pluggy não autorizou a consulta solicitada.",
    pluggy_rate_limited: "O Pluggy limitou as consultas. Aguarde antes de tentar novamente.",
    pluggy_unavailable: "Não foi possível consultar o Pluggy agora.",
    pluggy_invalid_response: "A resposta do Pluggy não corresponde ao formato esperado.",
    pluggy_invalid_pagination: "Não foi possível conferir todas as páginas da consulta.",
    pluggy_probe_limit: "A consulta ultrapassa os limites deste diagnóstico.",
    pluggy_item_not_ready: "Conclua ou atualize a conexão no Meu Pluggy antes de consultar.",
    pluggy_item_incomplete: "A coleta bancária está incompleta. Confira a conexão no Meu Pluggy.",
    pluggy_consent_expired: "Renove o consentimento bancário no Meu Pluggy antes de consultar.",
    pluggy_sandbox_not_allowed: "Use as conexões reais das instituições, em vez de conexões sandbox.",
    pluggy_credit_cards_unavailable: "Nenhum cartão foi disponibilizado nesta conexão bancária.",
    pluggy_bills_unavailable: "As faturas desta conexão não estão disponíveis para leitura.",
  };
  return new DomainError(code, messages[code] ?? messages.pluggy_unavailable!);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function secret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 16_384
    && !/[\u0000-\u0020\u007f]/u.test(value) && !PLACEHOLDER.test(value);
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw failure("pluggy_invalid_response");
  return value.toLowerCase();
}

function billsUnavailableFromWarnings(item: Record<string, unknown>): boolean {
  let unavailable = false;
  function inspect(product: "accounts" | "creditCards", warnings: unknown) {
    if (warnings === undefined) return;
    if (!Array.isArray(warnings)) throw failure("pluggy_item_incomplete");
    for (const warning of warnings) {
      if (!record(warning) || typeof warning.code !== "string") throw failure("pluggy_item_incomplete");
      if (product === "creditCards" && warning.code === "CC_005") unavailable = true;
      else throw failure("pluggy_item_incomplete");
    }
  }
  if (item.statusDetail !== undefined && item.statusDetail !== null) {
    if (!record(item.statusDetail)) throw failure("pluggy_item_incomplete");
    for (const product of ["accounts", "creditCards"] as const) {
      const detail = item.statusDetail[product];
      if (detail === undefined || detail === null) continue;
      if (!record(detail) || detail.isUpdated !== true) throw failure("pluggy_item_incomplete");
      inspect(product, detail.warnings);
    }
  }
  if (item.warnings !== undefined && item.warnings !== null) {
    if (!record(item.warnings)) throw failure("pluggy_item_incomplete");
    for (const product of ["accounts", "creditCards"] as const) inspect(product, item.warnings[product]);
  }
  return unavailable;
}

async function boundedJson(response: Response, signal: AbortSignal, transactionResponse = false): Promise<unknown> {
  const limit = transactionResponse ? MAX_TRANSACTION_RESPONSE_BYTES : MAX_RESPONSE_BYTES;
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || BigInt(length) > BigInt(limit))) {
    void response.body?.cancel().catch(() => undefined);
    throw failure("pluggy_invalid_response");
  }
  if (!response.body) throw failure("pluggy_invalid_response");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { cancel(); throw failure("pluggy_invalid_response"); }
      chunks.push(value);
    }
    if (signal.aborted) throw failure("pluggy_unavailable");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
      (key: string, value: unknown, context?: { source?: string }): unknown => {
        if (!["totalAmount", "amount"].includes(key) || typeof value !== "number") return value;
        if (typeof context?.source !== "string") throw failure("pluggy_invalid_response");
        return { decimalSource: context.source } satisfies DecimalSource;
      }) as unknown;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw failure("pluggy_invalid_response");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export class PluggyClient {
  #clientId: string;
  #clientSecret: string;
  #fetch: typeof fetch;
  #apiKey: string | null = null;
  #keyExpiresAt = 0;
  #authentication: Promise<string> | null = null;

  constructor(config: { clientId: string; clientSecret: string }, fetchImpl: typeof fetch = fetch) {
    const id = typeof config?.clientId === "string" ? config.clientId.trim() : "";
    const credential = typeof config?.clientSecret === "string" ? config.clientSecret.trim() : "";
    if (!UUID.test(id) || !secret(credential)) throw failure("pluggy_configuration_invalid");
    this.#clientId = id.toLowerCase();
    this.#clientSecret = credential;
    this.#fetch = fetchImpl;
  }

  async #request(path: string, apiKey: string | null, auth = false, bills = false): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure("pluggy_unavailable")); }, REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await this.#fetch(`${BASE_URL}${path}`, {
            method: auth ? "POST" : "GET", signal: controller.signal, redirect: "error", cache: "no-store",
            headers: { Accept: "application/json", ...(apiKey ? { "X-API-KEY": apiKey } : {}),
              ...(auth ? { "Content-Type": "application/json" } : {}) },
            ...(auth ? { body: JSON.stringify({ clientId: this.#clientId, clientSecret: this.#clientSecret }) } : {}),
          });
          const rejectStatus = (code: string) => {
            void response.body?.cancel().catch(() => undefined);
            return failure(code);
          };
          if (response.redirected || response.status >= 300 && response.status < 400) throw rejectStatus("pluggy_unavailable");
          if (response.status === 401) {
            this.#apiKey = null; this.#keyExpiresAt = 0;
            throw rejectStatus("pluggy_authentication_failed");
          }
          if (response.status === 403 && bills) {
            void response.body?.cancel().catch(() => undefined);
            return BILLS_UNAVAILABLE;
          }
          if (response.status === 403) throw rejectStatus("pluggy_permission_denied");
          if (response.status === 429) throw rejectStatus("pluggy_rate_limited");
          if (response.status >= 500) throw rejectStatus("pluggy_unavailable");
          if (!response.ok) throw rejectStatus("pluggy_invalid_response");
          return await boundedJson(response, controller.signal, path.startsWith("/v2/transactions?"));
        })(), timeout,
      ]);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw failure("pluggy_unavailable");
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  async #authenticate(): Promise<string> {
    if (this.#apiKey && Date.now() < this.#keyExpiresAt) return this.#apiKey;
    if (!this.#authentication) {
      this.#authentication = (async () => {
        const result = await this.#request("/auth", null, true);
        if (!record(result) || !secret(result.apiKey)) throw failure("pluggy_invalid_response");
        this.#apiKey = result.apiKey;
        this.#keyExpiresAt = Date.now() + KEY_LIFETIME_MS;
        return result.apiKey;
      })();
    }
    try { return await this.#authentication; }
    finally { this.#authentication = null; }
  }

  async #list<T>(kind: "accounts" | "bills", parameter: "itemId" | "accountId", id: string,
    apiKey: string, limit: number, seen: Set<string>, extract: (entry: Record<string, unknown>) => T): Promise<T[] | null> {
    const collected: T[] = [];
    let expectedTotal: number | undefined;
    let expectedPages: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      if (expectedPages !== undefined && page > expectedPages || collected.length > limit) throw failure("pluggy_probe_limit");
      const params = new URLSearchParams({ [parameter]: id, page: String(page), pageSize: String(PAGE_SIZE) });
      const value = await this.#request(`/${kind}?${params}`, apiKey, false, kind === "bills");
      if (value === BILLS_UNAVAILABLE) return null;
      if (!record(value) || !Number.isSafeInteger(value.page) || value.page !== page
        || !Number.isSafeInteger(value.total) || !Number.isSafeInteger(value.totalPages)
        || typeof value.total !== "number" || value.total < 0
        || typeof value.totalPages !== "number" || value.totalPages < 0 || !Array.isArray(value.results)) {
        throw failure("pluggy_invalid_pagination");
      }
      if (value.total > limit || value.totalPages > MAX_PAGES) throw failure("pluggy_probe_limit");
      const pages = value.total === 0 ? value.totalPages : Math.ceil(value.total / PAGE_SIZE);
      if (value.total === 0 && value.totalPages > 1 || value.total > 0 && value.totalPages !== pages
        || expectedTotal !== undefined && value.total !== expectedTotal
        || expectedPages !== undefined && value.totalPages !== expectedPages
        || value.results.length !== Math.min(PAGE_SIZE, Math.max(0, value.total - collected.length))) {
        throw failure("pluggy_invalid_pagination");
      }
      expectedTotal = value.total; expectedPages = value.totalPages;
      if (collected.length + value.results.length > limit) throw failure("pluggy_probe_limit");
      for (const entry of value.results) {
        if (!record(entry)) throw failure("pluggy_invalid_response");
        const entryId = identifier(entry.id);
        if (seen.has(entryId)) throw failure("pluggy_invalid_pagination");
        seen.add(entryId);
        collected.push(extract(entry));
      }
      if (value.total === 0 || page === value.totalPages) {
        if (collected.length !== value.total) throw failure("pluggy_invalid_pagination");
        return collected;
      }
    }
    throw failure("pluggy_probe_limit");
  }

  async #readyAccounts(itemId: string) {
    if (typeof itemId !== "string" || !UUID.test(itemId)) throw failure("pluggy_invalid_item");
    const requestedId = itemId.toLowerCase();
    const apiKey = await this.#authenticate();
    const item = await this.#request(`/items/${requestedId}`, apiKey);
    if (!record(item) || identifier(item.id) !== requestedId || typeof item.status !== "string"
      || !ITEM_STATUSES.has(item.status)) throw failure("pluggy_invalid_response");
    if (!record(item.connector) || typeof item.connector.isSandbox !== "boolean") throw failure("pluggy_invalid_response");
    if (item.connector.isSandbox) throw failure("pluggy_sandbox_not_allowed");
    if (item.status !== "UPDATED") throw failure("pluggy_item_not_ready");
    if (item.executionStatus === "PARTIAL_SUCCESS") throw failure("pluggy_item_incomplete");
    if (item.executionStatus !== "SUCCESS") throw failure("pluggy_item_not_ready");
    if (item.hasResourcesPendingAuthorization === true) throw failure("pluggy_item_not_ready");
    const billsUnavailable = billsUnavailableFromWarnings(item);
    let consentExpiresAt: string | null = null;
    if (item.consentExpiresAt !== undefined && item.consentExpiresAt !== null) {
      if (typeof item.consentExpiresAt !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(item.consentExpiresAt)) throw failure("pluggy_invalid_response");
      const expires = Date.parse(item.consentExpiresAt);
      if (!Number.isFinite(expires)) throw failure("pluggy_invalid_response");
      if (expires <= Date.now()) throw failure("pluggy_consent_expired");
      consentExpiresAt = new Date(expires).toISOString();
    }
    const accounts = await this.#list("accounts", "itemId", requestedId, apiKey, MAX_ACCOUNTS, new Set(), entry => {
      if (identifier(entry.itemId) !== requestedId || typeof entry.type !== "string" || !["BANK", "CREDIT"].includes(entry.type)
        || entry.type === "CREDIT" && typeof entry.subtype !== "string") throw failure("pluggy_invalid_response");
      return { id: identifier(entry.id), card: entry.type === "CREDIT" && entry.subtype === "CREDIT_CARD", name: entry.name };
    });
    if (!accounts) throw failure("pluggy_invalid_response");
    const cards = accounts.filter(account => account.card);
    if (cards.length > MAX_CARDS) throw failure("pluggy_probe_limit");
    const detail = record(item.statusDetail) ? item.statusDetail.transactions : undefined;
    const warnings = record(item.warnings) ? item.warnings.transactions : undefined;
    const transactionsReady = (detail === undefined || detail === null
      || record(detail) && detail.isUpdated === true
        && (detail.warnings === undefined || Array.isArray(detail.warnings) && detail.warnings.length === 0))
      && (warnings === undefined || Array.isArray(warnings) && warnings.length === 0)
      && (item.products === undefined || Array.isArray(item.products) && item.products.includes("TRANSACTIONS"));
    return { apiKey, consentExpiresAt, accounts, cards, billsUnavailable, transactionsReady,
      sourceUpdatedAt: connectionTime(item.lastUpdatedAt), nextAutoSyncAt: connectionTime(item.nextAutoSyncAt) };
  }

  async inspectItem(itemId: string): Promise<BankInspection> {
    const { apiKey, consentExpiresAt, accounts, cards, billsUnavailable } = await this.#readyAccounts(itemId);
    const warnings = accounts.length === 0 ? ["no_accounts_returned"] : [];
    if (cards.length === 0) warnings.push("no_credit_cards_returned");
    if (billsUnavailable) warnings.push("credit_card_bills_unavailable");
    let billCount: number | null = cards.length === 0 || billsUnavailable ? null : 0;
    const billIds = new Set<string>();
    for (const card of cards) {
      if (billCount === null) break;
      if (billCount >= MAX_BILLS) throw failure("pluggy_probe_limit");
      const bills = await this.#list("bills", "accountId", card.id, apiKey, MAX_BILLS - billCount, billIds, entry => {
        if (entry.accountId !== undefined && entry.accountId !== null && identifier(entry.accountId) !== card.id) throw failure("pluggy_invalid_response");
        return identifier(entry.id);
      });
      if (bills === null) { warnings.push("credit_card_bills_unavailable"); billCount = null; break; }
      billCount += bills.length;
    }
    return { status: "UPDATED", consentExpiresAt, accountCount: accounts.length,
      creditCardCount: cards.length, billCount, warnings };
  }

  async readStatements(itemId: string): Promise<BankStatement[]> {
    return this.#statements(await this.#readyAccounts(itemId));
  }

  async #statements({ apiKey, cards, billsUnavailable }: {
    apiKey: string; cards: { id: string; name: unknown }[]; billsUnavailable: boolean;
  }): Promise<BankStatement[]> {
    if (cards.length === 0) throw failure("pluggy_credit_cards_unavailable");
    if (billsUnavailable) throw failure("pluggy_bills_unavailable");
    const statements: BankStatement[] = [];
    const seen = new Set<string>();
    for (const card of cards) {
      if (typeof card.name !== "string" || !card.name.trim() || card.name.trim().length > 160
        || /[\u0000-\u001f\u007f]/u.test(card.name)) throw failure("pluggy_invalid_response");
      if (statements.length >= MAX_BILLS) throw failure("pluggy_probe_limit");
      const bills = await this.#list("bills", "accountId", card.id, apiKey,
        MAX_BILLS - statements.length, seen, entry => parseBankStatement(entry, { id: card.id, name: card.name as string }));
      if (bills === null) throw failure("pluggy_bills_unavailable");
      statements.push(...bills);
    }
    return statements;
  }

  #cursorPath(next: string, accountId: string): { path: string; cursor: string } {
    if (next.length > 8192 || !next.startsWith("?") || /[\u0000-\u0020\u007f\\#]/u.test(next)) {
      throw failure("pluggy_invalid_pagination");
    }
    const url = new URL(next, `${BASE_URL}/v2/transactions`);
    if (url.origin !== BASE_URL || url.pathname !== "/v2/transactions" || url.hash
      || Array.from(url.searchParams.keys()).some(key => !["accountId", "after", "pageSize"].includes(key))
      || url.searchParams.getAll("accountId").length !== 1 || url.searchParams.getAll("after").length !== 1
      || url.searchParams.getAll("pageSize").length > 1
      || !UUID.test(url.searchParams.get("accountId") ?? "")
      || url.searchParams.get("accountId")!.toLowerCase() !== accountId) throw failure("pluggy_invalid_pagination");
    const cursor = url.searchParams.get("after")!;
    if (!cursor || cursor.length > 4096 || /[\u0000-\u0020\u007f]/u.test(cursor)
      || url.searchParams.has("pageSize") && !/^(?:[1-9]\d?|[1-4]\d{2}|500)$/u.test(url.searchParams.get("pageSize")!)) {
      throw failure("pluggy_invalid_pagination");
    }
    url.searchParams.set("accountId", accountId);
    url.searchParams.sort();
    return { path: `/v2/transactions?${url.searchParams}`, cursor };
  }

  async readSnapshot(itemId: string): Promise<BankSnapshot & BankTiming> {
    const ready = await this.#readyAccounts(itemId);
    if (!ready.transactionsReady) throw failure("pluggy_item_incomplete");
    const statements = await this.#statements(ready);
    const openPreviews: BankSnapshot["openPreviews"] = [];
    const transactionBillLinks: BankSnapshot["transactionBillLinks"] = [];
    const purchases: BankPurchase[] = [];
    const seenIds = new Set<string>();
    let pages = 0;
    for (const card of ready.cards) {
      const transactions: Record<string, unknown>[] = [];
      const cursors = new Set<string>();
      let path: string | null = `/v2/transactions?${new URLSearchParams({ accountId: card.id })}`;
      while (path !== null) {
        if (pages >= MAX_PAGES) throw failure("pluggy_probe_limit");
        pages += 1;
        const response = await this.#request(path, ready.apiKey);
        if (!record(response) || !Array.isArray(response.results) || response.results.length > 500
          || response.next !== null && typeof response.next !== "string"
          || response.next !== null && response.results.length === 0) throw failure("pluggy_invalid_pagination");
        if (seenIds.size + response.results.length > MAX_TRANSACTIONS) throw failure("pluggy_probe_limit");
        for (const entry of response.results) {
          if (!record(entry) || identifier(entry.accountId) !== card.id) throw failure("pluggy_invalid_response");
          const transactionId = identifier(entry.id);
          if (seenIds.has(transactionId)) throw failure("pluggy_invalid_pagination");
          seenIds.add(transactionId);
          transactions.push(entry);
        }
        if (response.next === null) path = null;
        else {
          const next = this.#cursorPath(response.next as string, card.id);
          if (cursors.has(next.cursor)) throw failure("pluggy_invalid_pagination");
          cursors.add(next.cursor);
          path = next.path;
        }
      }
      const parsed = transactions.map(transaction => parseBankPurchase(transaction, card.id));
      // Missing/foreign amounts remain reviewable observations, never synthetic zeroes.
      // The preview remains only the partial of known BRL movements.
      const previewRows = transactions.flatMap((row, index) => {
        if (row.status === "POSTED") return [row];
        if (parsed[index]?.amountCents === null) return [];
        return [{ ...row, creditCardMetadata: {
          ...(typeof row.creditCardMetadata === "object" && row.creditCardMetadata !== null ? row.creditCardMetadata : {}),
          billForecastDate: parsed[index]?.forecastMonth ?? null,
        }, operationType: typeof row.operationType === "string" ? row.operationType : null }];
      });
      const partial = buildBankOpenPreviews(previewRows, { id: card.id, name: card.name as string });
      purchases.push(...parsed);
      openPreviews.push(...partial.openPreviews);
      transactionBillLinks.push(...partial.transactionBillLinks);
      if (openPreviews.length > 1000) throw failure("pluggy_probe_limit");
    }
    return { statements, openPreviews, transactionBillLinks, purchases,
      sourceUpdatedAt: ready.sourceUpdatedAt, nextAutoSyncAt: ready.nextAutoSyncAt };
  }
}
