import "server-only";

import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { MAX_SHEET_WRITE_CENTS, type SheetGrid } from "../domain/sheet-plan";

export type SheetSource = { spreadsheetId: string; sheetId: number; tabTitle: string };
export type WritableSheetCell = `${"B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K"}${2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13}`;

const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const MAX_RESPONSE_BYTES = 256 * 1_024;
const REQUEST_TIMEOUT_MS = 15_000;
// Below this bound, a Sheets double retains enough precision to round to cents.
const GRID_FIELDS = "spreadsheetId,properties(locale),sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(formattedValue,userEnteredValue,dataValidation))))";

function failure(code: string): DomainError {
  const messages: Record<string, string> = {
    sheets_reauthorization_required: "Autorize novamente o acesso às planilhas no Google.",
    sheets_api_disabled: "Ative a Google Sheets API no projeto Google Cloud usado pelo aplicativo.",
    sheets_permission_denied: "Verifique se a conta Google autorizada tem acesso às planilhas configuradas.",
    sheets_oauth_configuration_invalid: "Confira o cliente OAuth e suas credenciais na configuração do aplicativo.",
    sheets_rate_limited: "O Google limitou as consultas. Aguarde antes de tentar novamente.",
    sheets_unavailable: "Não foi possível acessar a planilha agora. Tente novamente mais tarde.",
    sheets_invalid_response: "A resposta da planilha não corresponde ao formato esperado.",
    sheets_invalid_source: "A planilha ou a aba configurada não está disponível.",
    sheets_invalid_cell: "Esta célula não pode ser alterada pela integração.",
    sheets_money_out_of_range: "O valor ultrapassa a precisão aceita pela planilha.",
  };
  return new DomainError(code, messages[code] ?? messages.sheets_unavailable!);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowedKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function validSecret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 16_384
    && !/[\u0000-\u0020\u007f]/u.test(value);
}

function validateSource(source: SheetSource): void {
  if (!source || typeof source.spreadsheetId !== "string"
    || !/^[A-Za-z0-9_-]{1,160}$/u.test(source.spreadsheetId)
    || !Number.isSafeInteger(source.sheetId) || source.sheetId < 0
    || typeof source.tabTitle !== "string" || source.tabTitle.length < 1
    || source.tabTitle.length > 100 || /[\u0000-\u001f\u007f]/u.test(source.tabTitle)) {
    throw failure("sheets_invalid_source");
  }
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/u.test(contentLength)
    || BigInt(contentLength) > BigInt(MAX_RESPONSE_BYTES))) {
    await response.body?.cancel();
    throw failure("sheets_invalid_response");
  }
  if (!response.body) throw failure("sheets_invalid_response");

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw failure("sheets_invalid_response");
      }
      chunks.push(value);
    }
    if (signal.aborted) throw failure("sheets_unavailable");
    const bytes = Buffer.concat(chunks, total);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw failure("sheets_invalid_response");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function forbiddenFailure(response: Response, signal: AbortSignal): Promise<DomainError> {
  let body: unknown;
  try {
    body = await boundedJson(response, signal);
  } catch {
    if (signal.aborted) throw failure("sheets_unavailable");
    return failure("sheets_permission_denied");
  }
  if (!isRecord(body) || !isRecord(body.error)) return failure("sheets_permission_denied");
  const reasons = new Set<string>();
  const error = body.error;
  if (typeof error.status === "string") reasons.add(error.status);
  if (Array.isArray(error.details)) {
    for (const detail of error.details) {
      if (isRecord(detail) && detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo"
        && typeof detail.reason === "string") reasons.add(detail.reason);
    }
  }
  if (Array.isArray(error.errors)) {
    for (const entry of error.errors) {
      if (isRecord(entry) && typeof entry.reason === "string") reasons.add(entry.reason);
    }
  }
  if (reasons.has("SERVICE_DISABLED") || reasons.has("accessNotConfigured")) return failure("sheets_api_disabled");
  if (reasons.has("rateLimitExceeded") || reasons.has("userRateLimitExceeded") || reasons.has("RESOURCE_EXHAUSTED")) return failure("sheets_rate_limited");
  if (reasons.has("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.has("insufficientPermissions")) return failure("sheets_reauthorization_required");
  return failure("sheets_permission_denied");
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
  oauth = false,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(failure("sheets_unavailable"));
    }, REQUEST_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, {
          ...init, signal: controller.signal, cache: "no-store", redirect: "error",
        });
        const rejectStatus = (code: string): DomainError => {
          void response.body?.cancel().catch(() => undefined);
          return failure(code);
        };
        if (response.redirected || response.status >= 300 && response.status < 400) {
          throw rejectStatus("sheets_unavailable");
        }
        if (response.status === 401) {
          throw rejectStatus("sheets_reauthorization_required");
        }
        if (response.status === 403) throw await forbiddenFailure(response, controller.signal);
        if (response.status === 429) throw rejectStatus("sheets_rate_limited");
        if (response.status >= 500) throw rejectStatus("sheets_unavailable");
        if (!response.ok) {
          if (oauth && response.status === 400) {
            const body = await boundedJson(response, controller.signal);
            if (isRecord(body) && body.error === "invalid_grant") {
              throw failure("sheets_reauthorization_required");
            }
            if (isRecord(body) && body.error === "invalid_client") {
              throw failure("sheets_oauth_configuration_invalid");
            }
          }
          throw rejectStatus(oauth ? "sheets_unavailable" : "sheets_invalid_source");
        }
        return await boundedJson(response, controller.signal);
      })(),
      timeout,
    ]);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw failure("sheets_unavailable");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readCell(value: unknown): SheetGrid["rows"][number][number] {
  if (!isRecord(value) || !allowedKeys(value, ["formattedValue", "userEnteredValue", "dataValidation"])) {
    throw failure("sheets_invalid_response");
  }
  const cell: SheetGrid["rows"][number][number] = {};
  if (value.formattedValue !== undefined) {
    if (typeof value.formattedValue !== "string") throw failure("sheets_invalid_response");
    cell.formattedValue = value.formattedValue;
  }
  if (value.userEnteredValue !== undefined) {
    const entered = value.userEnteredValue;
    if (!isRecord(entered) || !allowedKeys(entered, ["formulaValue", "numberValue", "stringValue"])
      || Object.keys(entered).length > 1) throw failure("sheets_invalid_response");
    if (entered.formulaValue !== undefined && typeof entered.formulaValue !== "string"
      || entered.stringValue !== undefined && typeof entered.stringValue !== "string"
      || entered.numberValue !== undefined
        && (typeof entered.numberValue !== "number" || !Number.isFinite(entered.numberValue))) {
      throw failure("sheets_invalid_response");
    }
    cell.userEnteredValue = { ...entered };
  }
  if (value.dataValidation !== undefined) {
    if (!isRecord(value.dataValidation)) throw failure("sheets_invalid_response");
    cell.dataValidation = value.dataValidation;
  }
  return cell;
}

function readGrid(value: unknown, source: SheetSource): SheetGrid {
  if (!isRecord(value) || !allowedKeys(value, ["spreadsheetId", "properties", "sheets"])
    || value.spreadsheetId !== source.spreadsheetId || !isRecord(value.properties)
    || !allowedKeys(value.properties, ["locale"]) || value.properties.locale !== "pt_BR"
    || !Array.isArray(value.sheets) || value.sheets.length !== 1) {
    throw failure("sheets_invalid_response");
  }
  const sheet: unknown = value.sheets[0];
  if (!isRecord(sheet) || !allowedKeys(sheet, ["properties", "data"])
    || !isRecord(sheet.properties) || !allowedKeys(sheet.properties, ["sheetId", "title"])
    || sheet.properties.sheetId !== source.sheetId || sheet.properties.title !== source.tabTitle
    || sheet.data !== undefined && (!Array.isArray(sheet.data) || sheet.data.length > 1)) {
    throw failure("sheets_invalid_response");
  }

  const data: unknown = Array.isArray(sheet.data) ? sheet.data[0] : undefined;
  let rows: SheetGrid["rows"] = [];
  if (data !== undefined) {
    if (!isRecord(data) || !allowedKeys(data, ["startRow", "startColumn", "rowData"])
      || data.startRow !== undefined && data.startRow !== 0
      || data.startColumn !== undefined && data.startColumn !== 0
      || data.rowData !== undefined && (!Array.isArray(data.rowData) || data.rowData.length > 14)) {
      throw failure("sheets_invalid_response");
    }
    if (Array.isArray(data.rowData)) {
      rows = data.rowData.map((row: unknown) => {
        if (!isRecord(row) || !allowedKeys(row, ["values"])
          || row.values !== undefined && (!Array.isArray(row.values) || row.values.length > 13)) {
          throw failure("sheets_invalid_response");
        }
        return Array.isArray(row.values) ? row.values.map(readCell) : [];
      });
    }
  }
  return { sheetId: source.sheetId, title: source.tabTitle, rows };
}

export class GoogleSheetsClient {
  constructor(private readonly accessToken: string, private readonly fetchImpl: typeof fetch = fetch) {
    if (!validSecret(accessToken)) throw failure("sheets_reauthorization_required");
  }

  async read(source: SheetSource): Promise<SheetGrid> {
    validateSource(source);
    const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(source.spreadsheetId)}`);
    url.searchParams.set("includeGridData", "true");
    url.searchParams.set("ranges", `'${source.tabTitle.replaceAll("'", "''")}'!A1:M14`);
    url.searchParams.set("fields", GRID_FIELDS);
    const response = await requestJson(this.fetchImpl, url, {
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" },
    });
    return readGrid(response, source);
  }

  async writeCell(source: SheetSource, cell: WritableSheetCell, amountCents: bigint): Promise<void> {
    validateSource(source);
    if (typeof cell !== "string" || !/^[B-K](?:[2-9]|1[0-3])$/u.test(cell)) {
      throw failure("sheets_invalid_cell");
    }
    if (typeof amountCents !== "bigint" || amountCents > MAX_CENTS || amountCents < -MAX_CENTS
      || amountCents > MAX_SHEET_WRITE_CENTS || amountCents < -MAX_SHEET_WRITE_CENTS) {
      throw failure("sheets_money_out_of_range");
    }
    const magnitude = amountCents < 0n ? -amountCents : amountCents;
    const decimal = `${amountCents < 0n ? "-" : ""}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, "0")}`;
    const rowIndex = Number(cell.slice(1)) - 1;
    const columnIndex = cell.charCodeAt(0) - "A".charCodeAt(0);
    const payload = {
      requests: [{ updateCells: {
        range: { sheetId: source.sheetId, startRowIndex: rowIndex, endRowIndex: rowIndex + 1,
          startColumnIndex: columnIndex, endColumnIndex: columnIndex + 1 },
        rows: [{ values: [{ userEnteredValue: { numberValue: "__EXACT_CENTS_LITERAL__" } }] }],
        fields: "userEnteredValue.numberValue",
      } }],
      includeSpreadsheetInResponse: false,
    };
    // Only this fixed sentinel is replaced; money never passes through Number.
    const body = JSON.stringify(payload).replace('"__EXACT_CENTS_LITERAL__"', decimal);
    const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(source.spreadsheetId)}:batchUpdate`);
    url.searchParams.set("fields", "spreadsheetId");
    const response = await requestJson(this.fetchImpl, url, {
      method: "POST", headers: { Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json", "Content-Type": "application/json" }, body,
    });
    if (!isRecord(response) || !allowedKeys(response, ["spreadsheetId"])
      || response.spreadsheetId !== source.spreadsheetId) throw failure("sheets_invalid_response");
  }
}

export async function refreshGoogleAccessToken(
  refreshToken: string,
  config: { clientId: string; clientSecret: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ accessToken: string; expiresIn: number }> {
  if (!validSecret(refreshToken) || !validSecret(config.clientId) || !validSecret(config.clientSecret)) {
    throw failure("sheets_reauthorization_required");
  }
  const response = await requestJson(fetchImpl, "https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
      refresh_token: refreshToken, grant_type: "refresh_token" }).toString(),
  }, true);
  if (!isRecord(response) || !validSecret(response.access_token)
    || typeof response.expires_in !== "number" || !Number.isSafeInteger(response.expires_in)
    || response.expires_in <= 0
    || response.token_type !== undefined && response.token_type !== "Bearer"
    || response.scope !== undefined && typeof response.scope !== "string") {
    throw failure("sheets_invalid_response");
  }
  if (typeof response.scope === "string" && !response.scope.split(/\s+/u).includes(SHEETS_SCOPE)) {
    throw failure("sheets_reauthorization_required");
  }
  return { accessToken: response.access_token, expiresIn: response.expires_in };
}
