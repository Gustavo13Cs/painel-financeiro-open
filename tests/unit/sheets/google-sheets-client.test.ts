import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GoogleSheetsClient, refreshGoogleAccessToken, type WritableSheetCell,
} from "@/modules/sheets/infrastructure/google-sheets-client";
import { DomainError } from "@/shared/domain/domain-error";

const source = { spreadsheetId: "fictional-spreadsheet", sheetId: 42, tabTitle: "Plano d'água" };
const scope = "https://www.googleapis.com/auth/spreadsheets";
const accessToken = "fictional-access-token";

function gridResponse() {
  return {
    spreadsheetId: source.spreadsheetId,
    properties: { locale: "pt_BR" },
    sheets: [{ properties: { sheetId: source.sheetId, title: source.tabTitle }, data: [{
      rowData: [{ values: [{ formattedValue: "Mês", userEnteredValue: { stringValue: "Mês" } },
        { formattedValue: "R$ 123,45", userEnteredValue: { numberValue: 123.45 } },
        { formattedValue: "R$ 123,45", userEnteredValue: { formulaValue: "=SUM(B2:K2)" } },
        { dataValidation: { strict: true } }] }],
    }] }],
  };
}

function stubJson(value: unknown, status = 200) {
  return vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(value), {
    status, headers: { "Content-Type": "application/json" },
  }));
}

afterEach(() => vi.useRealTimers());

describe("GoogleSheetsClient.read", () => {
  it("limita a consulta à aba exata e retorna só as células solicitadas", async () => {
    const payload = gridResponse();
    const fetchImpl = stubJson(payload);
    const result = await new GoogleSheetsClient(accessToken, fetchImpl).read(source);
    const [input, options] = fetchImpl.mock.calls[0]!;
    const url = new URL(String(input));
    expect(url.origin).toBe("https://sheets.googleapis.com");
    expect(url.pathname).toBe(`/v4/spreadsheets/${source.spreadsheetId}`);
    expect(url.searchParams.getAll("ranges")).toEqual(["'Plano d''água'!A1:M14"]);
    expect(url.searchParams.get("includeGridData")).toBe("true");
    expect(url.searchParams.get("fields")).toBe(
      "spreadsheetId,properties(locale),sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(formattedValue,userEnteredValue,dataValidation))))",
    );
    expect(options).toMatchObject({ cache: "no-store", redirect: "error",
      headers: { Authorization: `Bearer ${accessToken}` } });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({ sheetId: source.sheetId, title: source.tabTitle,
      rows: [payload.sheets[0]!.data[0]!.rowData[0]!.values] });
  });

  it("aceita omissão de linhas/células vazias, conforme a resposta esparsa da API", async () => {
    const payload = { spreadsheetId: source.spreadsheetId, properties: { locale: "pt_BR" },
      sheets: [{ properties: { sheetId: source.sheetId, title: source.tabTitle },
        data: [{ startRow: 0, startColumn: 0, rowData: [{}, { values: [{}] }] }] }] };
    await expect(new GoogleSheetsClient(accessToken, stubJson(payload)).read(source)).resolves.toEqual({
      sheetId: source.sheetId, title: source.tabTitle, rows: [[], [{}]],
    });
  });

  it.each([
    ["ID diferente", (p: ReturnType<typeof gridResponse>) => ({ ...p, spreadsheetId: "another-id" })],
    ["locale", (p: ReturnType<typeof gridResponse>) => ({ ...p, properties: { locale: "en_US" } })],
    ["metadados extras", (p: ReturnType<typeof gridResponse>) => ({ ...p, namedRanges: [] })],
    ["mais de uma aba", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [...p.sheets, ...p.sheets] })],
    ["outro sheetId", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], properties: { sheetId: 43, title: source.tabTitle } }] })],
    ["outro título", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], properties: { sheetId: source.sheetId, title: "Outra" } }] })],
    ["offset", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], data: [{ startRow: 1 }] }] })],
    ["múltiplos blocos", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], data: [{}, {}] }] })],
    ["mais de 14 linhas", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], data: [{ rowData: Array.from({ length: 15 }, () => ({})) }] }] })],
    ["mais de 13 colunas", (p: ReturnType<typeof gridResponse>) => ({ ...p, sheets: [{ ...p.sheets[0], data: [{ rowData: [{ values: Array.from({ length: 14 }, () => ({})) }] }] }] })],
  ])("recusa %s", async (_, mutate) => {
    await expect(new GoogleSheetsClient(accessToken, stubJson(mutate(gridResponse()))).read(source))
      .rejects.toMatchObject({ code: "sheets_invalid_response" });
  });

  it.each([
    { effectiveValue: { stringValue: "unexpected" } }, { formattedValue: 123 },
    { userEnteredValue: { boolValue: true } },
    { userEnteredValue: { formulaValue: "=1", numberValue: 1 } },
    { userEnteredValue: { numberValue: "123.45" } }, { dataValidation: [] },
  ])("recusa uma célula fora do contrato: %j", async (invalid) => {
    const payload = { spreadsheetId: source.spreadsheetId, properties: { locale: "pt_BR" },
      sheets: [{ properties: { sheetId: source.sheetId, title: source.tabTitle },
        data: [{ rowData: [{ values: [invalid] }] }] }] };
    await expect(new GoogleSheetsClient(accessToken, stubJson(payload)).read(source))
      .rejects.toMatchObject({ code: "sheets_invalid_response" });
  });

  it.each([
    [401, "sheets_reauthorization_required"], [403, "sheets_permission_denied"],
    [429, "sheets_rate_limited"], [503, "sheets_unavailable"], [404, "sheets_invalid_source"],
    [302, "sheets_unavailable"],
  ])("trata HTTP %s sem divulgar o corpo do provedor", async (status, code) => {
    const client = new GoogleSheetsClient(accessToken, stubJson({ error: "private-provider-payload" }, status));
    await expect(client.read(source)).rejects.toMatchObject({ code });
    await client.read(source).catch((error: unknown) => {
      expect(error).toBeInstanceOf(DomainError);
      expect(String(error)).not.toContain("private-provider-payload");
      expect(String(error)).not.toContain(accessToken);
    });
  });

  it.each([
    [{ details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }] }, "sheets_api_disabled"],
    [{ errors: [{ reason: "accessNotConfigured" }] }, "sheets_api_disabled"],
    [{ details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] }, "sheets_reauthorization_required"],
    [{ errors: [{ reason: "insufficientPermissions" }] }, "sheets_reauthorization_required"],
    [{ errors: [{ reason: "rateLimitExceeded" }] }, "sheets_rate_limited"],
    [{ errors: [{ reason: "userRateLimitExceeded" }] }, "sheets_rate_limited"],
    [{ status: "RESOURCE_EXHAUSTED" }, "sheets_rate_limited"],
    [{ details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "OTHER_REASON" }] }, "sheets_permission_denied"],
  ])("classifica HTTP 403 pelos códigos estruturados: %j", async (error, code) => {
    await expect(new GoogleSheetsClient(accessToken, stubJson({ error }, 403)).read(source))
      .rejects.toMatchObject({ code });
  });

  it("mantém o status HTTP congelado e descarta metadados privados sem seguir activation URL", async () => {
    const privatePayload = "fictional-private-provider-payload";
    const activationUrl = "https://example.invalid/activation/private-fixture";
    const response = Object.freeze(new Response(JSON.stringify({ error: {
      code: 401, status: "UNAUTHENTICATED", message: privatePayload,
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED",
        metadata: { service: "sheets.googleapis.com", consumer: "private-project-fixture", activationUrl } }],
    } }), { status: 403 }));
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const error = await new GoogleSheetsClient(accessToken, fetchImpl).read(source).catch((failure: unknown) => failure);
    expect(response.status).toBe(403);
    expect(error).toMatchObject({ code: "sheets_api_disabled",
      message: "Ative a Google Sheets API no projeto Google Cloud usado pelo aplicativo." });
    for (const privateValue of [privatePayload, activationUrl, "private-project-fixture", accessToken]) {
      expect(String(error)).not.toContain(privateValue);
      expect(JSON.stringify(error)).not.toContain(privateValue);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).origin).toBe("https://sheets.googleapis.com");
  });

  it.each(["not-json", "", '{"error":', JSON.stringify({ error: { message: "SERVICE_DISABLED insufficientPermissions" } })])(
    "trata corpo 403 malformado/desconhecido como permissão, sem solicitar nova autorização: %s", async body => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 403 }));
      await expect(new GoogleSheetsClient(accessToken, fetchImpl).read(source))
        .rejects.toMatchObject({ code: "sheets_permission_denied" });
    },
  );

  it("preserva o limite do corpo também ao classificar HTTP 403", async () => {
    for (const response of [new Response(" ".repeat(256 * 1_024 + 1), { status: 403 }),
      new Response("{}", { status: 403, headers: { "Content-Length": String(256 * 1_024 + 1) } })]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(new GoogleSheetsClient(accessToken, fetchImpl).read(source))
        .rejects.toMatchObject({ code: "sheets_permission_denied" });
    }
  });

  it.each(["not-json", "", '{"spreadsheetId":'])("recusa JSON malformado", async (body) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    await expect(new GoogleSheetsClient(accessToken, fetchImpl).read(source))
      .rejects.toMatchObject({ code: "sheets_invalid_response" });
  });

  it("limita o corpo mesmo sem Content-Length e recusa tamanho anunciado excessivo", async () => {
    for (const response of [new Response(" ".repeat(256 * 1_024 + 1)),
      new Response("{}", { headers: { "Content-Length": String(256 * 1_024 + 1) } })]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(new GoogleSheetsClient(accessToken, fetchImpl).read(source))
        .rejects.toMatchObject({ code: "sheets_invalid_response" });
    }
  });

  it("recusa redirecionamento já seguido e falhas de rede com erro seguro", async () => {
    const redirected = new Response("{}");
    Object.defineProperty(redirected, "redirected", { value: true });
    for (const fetchImpl of [vi.fn<typeof fetch>().mockResolvedValue(redirected),
      vi.fn<typeof fetch>().mockRejectedValue(new Error("private-network-details"))]) {
      await expect(new GoogleSheetsClient(accessToken, fetchImpl).read(source))
        .rejects.toMatchObject({ code: "sheets_unavailable" });
    }
  });

  it.each(["fetch", "body", "forbidden-body"])("interrompe %s pendente após 15 segundos", async (phase) => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => phase === "fetch"
      ? new Promise<Response>(() => undefined)
      : Promise.resolve(new Response(new ReadableStream({ start: () => undefined }), {
        status: phase === "forbidden-body" ? 403 : 200,
      })));
    const promise = new GoogleSheetsClient(accessToken, fetchImpl).read(source);
    const assertion = expect(promise).rejects.toMatchObject({ code: "sheets_unavailable" });
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(fetchImpl.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("valida a origem e a autorização antes de qualquer chamada", async () => {
    const fetchImpl = stubJson(gridResponse());
    const client = new GoogleSheetsClient(accessToken, fetchImpl);
    for (const invalid of [{ ...source, spreadsheetId: "../private" }, { ...source, sheetId: -1 },
      { ...source, tabTitle: "" }, { ...source, tabTitle: "A\nB" }]) {
      await expect(client.read(invalid)).rejects.toMatchObject({ code: "sheets_invalid_source" });
    }
    expect(() => new GoogleSheetsClient("token\nheader", fetchImpl)).toThrow(
      expect.objectContaining({ code: "sheets_reauthorization_required" }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("GoogleSheetsClient.writeCell", () => {
  it("distingue API desativada de necessidade de reautorizar também na escrita", async () => {
    const fetchImpl = stubJson({ error: { details: [{
      "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED",
    }] } }, 403);
    await expect(new GoogleSheetsClient(accessToken, fetchImpl).writeCell(source, "B2", 100n))
      .rejects.toMatchObject({ code: "sheets_api_disabled" });
  });
  it.each([["B2", 12345n, "123.45"], ["K13", 1n, "0.01"], ["C5", 0n, "0.00"],
    ["D6", -1n, "-0.01"], ["E7", 99_999_999_999_999n, "999999999999.99"]] as const)(
    "grava %s com literal exato %s sem mudar outras células ou formatos", async (cell, cents, decimal) => {
      const fetchImpl = stubJson({ spreadsheetId: source.spreadsheetId });
      await new GoogleSheetsClient(accessToken, fetchImpl).writeCell(source, cell, cents);
      const [input, options] = fetchImpl.mock.calls[0]!;
      const url = new URL(String(input));
      expect(url.pathname).toBe(`/v4/spreadsheets/${source.spreadsheetId}:batchUpdate`);
      expect(url.searchParams.get("fields")).toBe("spreadsheetId");
      expect(options).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
      expect(options?.body).toContain(`"numberValue":${decimal}`);
      const rowIndex = Number(cell.slice(1)) - 1;
      const columnIndex = cell.charCodeAt(0) - 65;
      expect(JSON.parse(String(options?.body))).toEqual({ requests: [{ updateCells: {
        range: { sheetId: source.sheetId, startRowIndex: rowIndex, endRowIndex: rowIndex + 1,
          startColumnIndex: columnIndex, endColumnIndex: columnIndex + 1 },
        rows: [{ values: [{ userEnteredValue: { numberValue: Number(decimal) } }] }],
        fields: "userEnteredValue.numberValue",
      } }], includeSpreadsheetInResponse: false });
    },
  );

  it.each(["A2", "L2", "B1", "B14", "B20", "B2:K13", "B2\n", "'Other'!B2", "B02"])(
    "recusa endereço fora da lista: %s", async (cell) => {
      const fetchImpl = stubJson({ spreadsheetId: source.spreadsheetId });
      await expect(new GoogleSheetsClient(accessToken, fetchImpl)
        .writeCell(source, cell as WritableSheetCell, 123n)).rejects.toMatchObject({ code: "sheets_invalid_cell" });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([100_000_000_000_000n, -100_000_000_000_000n, 9_223_372_036_854_775_807n,
    9_223_372_036_854_775_808n])("recusa %s centavos que perderiam precisão", async (amount) => {
    const fetchImpl = stubJson({ spreadsheetId: source.spreadsheetId });
    await expect(new GoogleSheetsClient(accessToken, fetchImpl).writeCell(source, "B2", amount))
      .rejects.toMatchObject({ code: "sheets_money_out_of_range" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("confere a identidade da planilha retornada após a gravação", async () => {
    await expect(new GoogleSheetsClient(accessToken, stubJson({ spreadsheetId: "other" }))
      .writeCell(source, "B2", 100n)).rejects.toMatchObject({ code: "sheets_invalid_response" });
  });
});

describe("refreshGoogleAccessToken", () => {
  const config = { clientId: "fictional-client-id", clientSecret: "fictional-client-secret" };

  it("renova no endpoint fixo e não retorna refresh token ou dados extras", async () => {
    const fetchImpl = stubJson({ access_token: accessToken, expires_in: 3600,
      token_type: "Bearer", scope: `openid ${scope}`, refresh_token: "ignore-extra-field" });
    await expect(refreshGoogleAccessToken("fictional-refresh-token", config, fetchImpl))
      .resolves.toEqual({ accessToken, expiresIn: 3600 });
    const [url, options] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(options).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
    expect(Object.fromEntries(new URLSearchParams(String(options?.body)))).toEqual({
      client_id: config.clientId, client_secret: config.clientSecret,
      refresh_token: "fictional-refresh-token", grant_type: "refresh_token",
    });
  });

  it("aceita scope omitido, mas recusa escopo apenas de leitura ou diferente", async () => {
    await expect(refreshGoogleAccessToken("fictional-refresh-token", config,
      stubJson({ access_token: accessToken, expires_in: 3600 }))).resolves.toEqual({ accessToken, expiresIn: 3600 });
    for (const granted of [`${scope}.readonly`, "openid", `${scope}.readonly openid`, ""]) {
      await expect(refreshGoogleAccessToken("fictional-refresh-token", config,
        stubJson({ access_token: accessToken, expires_in: 3600, scope: granted })))
        .rejects.toMatchObject({ code: "sheets_reauthorization_required" });
    }
  });

  it("trata invalid_grant como necessidade de nova autorização", async () => {
    await expect(refreshGoogleAccessToken("fictional-refresh-token", config,
      stubJson({ error: "invalid_grant", error_description: "private-description" }, 400)))
      .rejects.toMatchObject({ code: "sheets_reauthorization_required" });
  });

  it("trata invalid_client como configuração OAuth inválida sem divulgar as credenciais", async () => {
    const error = await refreshGoogleAccessToken("fictional-refresh-token", config,
      stubJson({ error: "invalid_client", error_description: "private-client-provider-details" }, 400))
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "sheets_oauth_configuration_invalid",
      message: "Confira o cliente OAuth e suas credenciais na configuração do aplicativo." });
    for (const privateValue of ["private-client-provider-details", config.clientId, config.clientSecret, "fictional-refresh-token"]) {
      expect(String(error)).not.toContain(privateValue);
    }
  });

  it.each([{ access_token: "", expires_in: 3600 }, { access_token: accessToken, expires_in: 0 },
    { access_token: accessToken, expires_in: "3600" },
    { access_token: accessToken, expires_in: 3600, token_type: "Other" },
    { access_token: accessToken, expires_in: 3600, scope: [] }])("recusa resposta OAuth malformada", async (response) => {
    await expect(refreshGoogleAccessToken("fictional-refresh-token", config, stubJson(response)))
      .rejects.toMatchObject({ code: "sheets_invalid_response" });
  });
});
