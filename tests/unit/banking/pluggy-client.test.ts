import { afterEach, describe, expect, it, vi } from "vitest";
import { PluggyClient } from "@/modules/banking/infrastructure/pluggy-client";
import { DomainError } from "@/shared/domain/domain-error";

function uuid(index: number) { return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`; }
const ITEM = uuid(1);
const OTHER_ITEM = uuid(2);
const CONFIG = { clientId: uuid(3), clientSecret: "fictional-client-secret" };
const API_KEY = "fictional-api-key";
const privateMarker = "fictional-private-bank-data";

function item(id = ITEM) {
  return { id, status: "UPDATED", executionStatus: "SUCCESS",
    consentExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    connector: { name: privateMarker, isSandbox: false }, clientUserId: privateMarker };
}
function account(index = 100, card = false, itemId = ITEM) {
  return { id: uuid(index), itemId, type: card ? "CREDIT" : "BANK", subtype: card ? "CREDIT_CARD" : "CHECKING_ACCOUNT",
    name: privateMarker, owner: privateMarker, taxNumber: privateMarker, balance: 123.456, currencyCode: "USD" };
}
function bill(index = 5000, accountId = uuid(101)) {
  return { id: uuid(index), accountId, totalAmount: 123.456, totalAmountCurrencyCode: "USD", privateMarker };
}
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status }); }
function pageOf(entries: unknown[], page = 1) {
  return { page, total: entries.length, totalPages: entries.length ? Math.ceil(entries.length / 100) : 0,
    results: entries.slice((page - 1) * 100, page * 100) };
}
function provider(options: {
  item?: unknown; accounts?: unknown[]; bills?: Record<string, unknown[]>;
  respond?: (url: URL) => Response | Promise<Response> | undefined;
} = {}) {
  const accounts = options.accounts ?? [account(), account(101, true)];
  return vi.fn<typeof fetch>().mockImplementation(async input => {
    const url = new URL(String(input));
    const override = options.respond?.(url);
    if (override !== undefined) return override;
    if (url.pathname === "/auth") return json({ apiKey: API_KEY });
    if (url.pathname.startsWith("/items/")) return json(options.item ?? item(url.pathname.slice(7)));
    const page = Number(url.searchParams.get("page"));
    if (url.pathname === "/accounts") return json(pageOf(accounts, page));
    if (url.pathname === "/bills") return json(pageOf(options.bills?.[url.searchParams.get("accountId")!] ?? [bill()], page));
    throw new Error("unexpected-fixture-route");
  });
}
afterEach(() => vi.useRealTimers());

describe("PluggyClient capability inspection", () => {
  it("retorna somente status, validade e contagens com auth+GETs fixos e sem dados financeiros", async () => {
    const fetchImpl = provider();
    const result = await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM);
    expect(result).toEqual({ status: "UPDATED", consentExpiresAt: expect.any(String), accountCount: 2,
      creditCardCount: 1, billCount: 1, warnings: [] });
    const serialized = JSON.stringify(result);
    for (const forbidden of [privateMarker, CONFIG.clientSecret, CONFIG.clientId, API_KEY, ITEM, uuid(101), "123.456", "USD", "taxNumber", "owner"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(fetchImpl.mock.calls.map(([url, options]) => [new URL(String(url)).pathname, options?.method]))
      .toEqual([["/auth", "POST"], [`/items/${ITEM}`, "GET"], ["/accounts", "GET"], ["/bills", "GET"]]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual(CONFIG);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(new URL(String(url)).origin).toBe("https://api.pluggy.ai");
      expect(options).toMatchObject({ cache: "no-store", redirect: "error" });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      if (new URL(String(url)).pathname !== "/auth") expect(options?.headers).toMatchObject({ "X-API-KEY": API_KEY });
    }
    for (const [url] of fetchImpl.mock.calls.slice(2)) {
      expect(new URL(String(url)).searchParams.get("pageSize")).toBe("100");
      expect(new URL(String(url)).searchParams.get("page")).toBe("1");
    }
  });

  it("não persiste nem expõe credenciais na própria instância e reutiliza auth entre Items", async () => {
    const fetchImpl = provider({ accounts: [] });
    const client = new PluggyClient(CONFIG, fetchImpl);
    await Promise.all([client.inspectItem(ITEM), client.inspectItem(OTHER_ITEM)]);
    await client.inspectItem(ITEM);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(1);
    expect(JSON.stringify(client)).toBe("{}");
    await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(2);
  });

  it("renova a API key após a validade conservadora de 1h55", async () => {
    vi.useFakeTimers();
    const fetchImpl = provider({ accounts: [] });
    const client = new PluggyClient(CONFIG, fetchImpl);
    await client.inspectItem(ITEM);
    await vi.advanceTimersByTimeAsync(115 * 60_000 - 1);
    await client.inspectItem(ITEM);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await client.inspectItem(ITEM);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(2);
  });

  it.each([0, 1])("aceita vazio totalPages=%s com aviso e consentimento sem data", async totalPages => {
    const fetchImpl = provider({ item: { ...item(), consentExpiresAt: null }, respond: url =>
      url.pathname === "/accounts" ? json({ page: 1, total: 0, totalPages, results: [] }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).resolves.toEqual({
      status: "UPDATED", consentExpiresAt: null, accountCount: 0, creditCardCount: 0, billCount: null,
      warnings: ["no_accounts_returned", "no_credit_cards_returned"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("sem cartões retornados mantém a cobertura de faturas desconhecida", async () => {
    const fetchImpl = provider({ accounts: [account()] });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).resolves.toMatchObject({
      accountCount: 1, creditCardCount: 0, billCount: null, warnings: ["no_credit_cards_returned"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("CC_005 mantém faturas indisponíveis mesmo com produto atualizado, sem consultar bills", async () => {
    const fetchImpl = provider({ item: { ...item(), statusDetail: { creditCards: {
      isUpdated: true, warnings: [{ code: "CC_005", message: privateMarker, providerMessage: privateMarker }],
    } } }, bills: { [uuid(101)]: [] } });
    const result = await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM);
    expect(result).toMatchObject({ accountCount: 2, creditCardCount: 1, billCount: null,
      warnings: ["credit_card_bills_unavailable"] });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain(privateMarker);
    expect(JSON.stringify(result)).not.toContain("CC_005");
  });

  it.each([
    { accounts: { isUpdated: true, warnings: [{ code: "ACCT_001", providerMessage: privateMarker }] } },
    { creditCards: { isUpdated: true, warnings: [{ code: "UNKNOWN_PRIVATE_CODE", providerMessage: privateMarker }] } },
    { creditCards: { isUpdated: true, warnings: [{ code: "423", providerMessage: privateMarker }] } },
    { creditCards: { isUpdated: true, warnings: [privateMarker] } },
    { creditCards: { isUpdated: true, warnings: {} } },
  ])("não declara cobertura completa com warning de produto: %j", async statusDetail => {
    const fetchImpl = provider({ item: { ...item(), statusDetail } });
    const error = await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "pluggy_item_incomplete" });
    expect(String(error)).not.toContain(privateMarker);
    expect(String(error)).not.toContain("UNKNOWN_PRIVATE_CODE");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...item(), connector: { isSandbox: true } }, "pluggy_sandbox_not_allowed"],
    [{ ...item(), connector: undefined }, "pluggy_invalid_response"],
    [{ ...item(), connector: {} }, "pluggy_invalid_response"],
    [{ ...item(), connector: { isSandbox: "false" } }, "pluggy_invalid_response"],
  ])("não apresenta dados sandbox como conexão bancária real: %j", async (payload, code) => {
    const fetchImpl = provider({ item: payload });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("percorre todas as páginas de contas e faturas sem contar duplicatas", async () => {
    const accounts = Array.from({ length: 101 }, (_, index) => account(100 + index, index === 1));
    const bills = Array.from({ length: 101 }, (_, index) => bill(5000 + index));
    const fetchImpl = provider({ accounts, bills: { [uuid(101)]: bills } });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).resolves.toMatchObject({
      accountCount: 101, creditCardCount: 1, billCount: 101,
    });
    for (const endpoint of ["/accounts", "/bills"]) {
      expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === endpoint)
        .map(([url]) => new URL(String(url)).searchParams.get("page"))).toEqual(["1", "2"]);
    }
  });

  it.each(["UPDATING", "LOGIN_ERROR", "OUTDATED", "WAITING_USER_INPUT"])("não consulta produtos com status %s", async status => {
    const fetchImpl = provider({ item: { ...item(), status, providerMessage: privateMarker } });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_item_not_ready" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...item(), executionStatus: "PARTIAL_SUCCESS" }, "pluggy_item_incomplete"],
    [{ ...item(), executionStatus: "CONSENT_REVOKED" }, "pluggy_item_not_ready"],
    [{ ...item(), hasResourcesPendingAuthorization: true }, "pluggy_item_not_ready"],
    [{ ...item(), statusDetail: { creditCards: { isUpdated: false } } }, "pluggy_item_incomplete"],
    [{ ...item(), consentExpiresAt: "2000-01-01T00:00:00Z" }, "pluggy_consent_expired"],
    [{ ...item(), status: privateMarker }, "pluggy_invalid_response"],
    [{ ...item(), id: OTHER_ITEM }, "pluggy_invalid_response"],
    [{ ...item(), consentExpiresAt: privateMarker }, "pluggy_invalid_response"],
  ])("recusa conexão incompleta, revogada ou resposta inválida: %j", async (payload, code) => {
    const fetchImpl = provider({ item: payload });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("403 em uma fatura preserva contas e marca total desconhecido, sem retornar zero parcial", async () => {
    const fetchImpl = provider({ accounts: [account(), account(101, true), account(102, true)],
      respond: url => url.pathname === "/bills" && url.searchParams.get("accountId") === uuid(102)
        ? json({ message: privateMarker }, 403) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).resolves.toMatchObject({
      accountCount: 3, creditCardCount: 2, billCount: null, warnings: ["credit_card_bills_unavailable"],
    });
  });

  it.each([[401, "pluggy_authentication_failed"], [403, "pluggy_permission_denied"],
    [429, "pluggy_rate_limited"], [503, "pluggy_unavailable"], [302, "pluggy_unavailable"], [404, "pluggy_invalid_response"]])(
    "classifica HTTP %s sem expor payloads ou credenciais", async (status, code) => {
      const fetchImpl = provider({ respond: url => url.pathname.startsWith("/items/")
        ? json({ message: privateMarker, apiKey: API_KEY, clientSecret: CONFIG.clientSecret, itemId: ITEM }, status) : undefined });
      const error = await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code });
      for (const value of [privateMarker, API_KEY, CONFIG.clientSecret, ITEM]) {
        expect(String(error)).not.toContain(value);
        expect(JSON.stringify(error)).not.toContain(value);
      }
    },
  );

  it.each([
    { page: 0 }, { page: 2 }, { page: "1" }, { total: -1 }, { total: 1.5 }, { total: "2" },
    { totalPages: -1 }, { totalPages: 0 }, { totalPages: 1.5 }, { results: {} }, { results: [] },
    { total: 101, totalPages: 2, results: [account()] },
  ])("não aceita paginação incompleta: %j", async override => {
    const fetchImpl = provider({ respond: url => url.pathname === "/accounts"
      ? json({ page: 1, total: 2, totalPages: 1, results: [account(), account(101, true)], ...override }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("rejeita metadados alterados entre páginas sem declarar conjunto completo", async () => {
    const accounts = Array.from({ length: 101 }, (_, index) => account(100 + index));
    const fetchImpl = provider({ accounts, respond: url => url.pathname === "/accounts" && url.searchParams.get("page") === "2"
      ? json({ page: 2, total: 102, totalPages: 2, results: [account(300), account(301)] }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each(["accounts", "bills"])("rejeita IDs duplicados em %s", async kind => {
    const fetchImpl = provider(kind === "accounts"
      ? { accounts: [account(), account()] }
      : { bills: { [uuid(101)]: [bill(), bill()] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
  });

  it("rejeita a mesma fatura devolvida para cartões distintos", async () => {
    const fetchImpl = provider({ accounts: [account(101, true), account(102, true)],
      bills: { [uuid(101)]: [{ id: uuid(5000) }], [uuid(102)]: [{ id: uuid(5000) }] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
  });

  it.each(["account-owner", "bill-owner", "bad-id", "bad-type"])("valida vínculo/identidade: %s", async kind => {
    const fetchImpl = provider(kind === "account-owner" ? { accounts: [account(100, false, OTHER_ITEM)] }
      : kind === "bill-owner" ? { bills: { [uuid(101)]: [bill(5000, uuid(100))] } }
        : kind === "bad-id" ? { accounts: [{ ...account(), id: "private-invalid-id" }] }
          : { accounts: [{ ...account(), type: {} }] });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_response" });
  });

  it.each([[1001, 11], [100, 21]])("limita total=%s/pages=%s antes de seguir a paginação", async (total, totalPages) => {
    const fetchImpl = provider({ respond: url => url.pathname === "/accounts"
      ? json({ page: 1, total, totalPages, results: [] }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_probe_limit" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("limita cartões antes de consultar qualquer fatura", async () => {
    const fetchImpl = provider({ accounts: Array.from({ length: 21 }, (_, index) => account(100 + index, true)) });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_probe_limit" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("limita o total acumulado de faturas entre cartões", async () => {
    const fetchImpl = provider({ accounts: [account(101, true), account(102, true)], bills: {
      [uuid(101)]: Array.from({ length: 800 }, (_, index) => bill(5000 + index)),
      [uuid(102)]: Array.from({ length: 201 }, (_, index) => bill(6000 + index, uuid(102))),
    } });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_probe_limit" });
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/bills"
      && new URL(String(url)).searchParams.get("accountId") === uuid(102))).toHaveLength(1);
  });

  it.each(["invalid-json", "oversized", "announced"])("limita JSON %s sem dados privados no erro", async kind => {
    const fetchImpl = provider({ respond: url => url.pathname.startsWith("/items/")
      ? kind === "invalid-json" ? new Response("not-json")
        : kind === "oversized" ? new Response(" ".repeat(256 * 1024 + 1))
          : new Response("{}", { headers: { "Content-Length": String(256 * 1024 + 1) } }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM)).rejects.toMatchObject({ code: "pluggy_invalid_response" });
  });

  it.each(["fetch", "body"])("interrompe %s pendente após 15 segundos", async phase => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => phase === "fetch"
      ? new Promise<Response>(() => undefined)
      : Promise.resolve(new Response(new ReadableStream({ start: () => undefined }))));
    const assertion = expect(new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM))
      .rejects.toMatchObject({ code: "pluggy_unavailable" });
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(fetchImpl.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("recusa rede/redirecionamento seguido sem divulgar a exceção original", async () => {
    const response = new Response("{}");
    Object.defineProperty(response, "redirected", { value: true });
    for (const fetchImpl of [vi.fn<typeof fetch>().mockResolvedValue(response),
      vi.fn<typeof fetch>().mockRejectedValue(new Error(privateMarker))]) {
      const error = await new PluggyClient(CONFIG, fetchImpl).inspectItem(ITEM).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: "pluggy_unavailable" });
      expect(String(error)).not.toContain(privateMarker);
    }
  });

  it("valida credenciais e UUID antes de qualquer chamada", async () => {
    const fetchImpl = provider();
    for (const config of [{ ...CONFIG, clientId: "not-a-uuid" }, { ...CONFIG, clientSecret: "replace-with-secret" },
      { ...CONFIG, clientSecret: "control\nvalue" }, { ...CONFIG, clientSecret: "" }]) {
      expect(() => new PluggyClient(config, fetchImpl)).toThrow(expect.objectContaining({ code: "pluggy_configuration_invalid" }));
    }
    await expect(new PluggyClient(CONFIG, fetchImpl).inspectItem("not-a-uuid")).rejects.toMatchObject({ code: "pluggy_invalid_item" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

function statement(index = 5000, accountId: string | undefined = uuid(101)) {
  return { id: uuid(index), accountId, totalAmount: "123.45", totalAmountCurrencyCode: "BRL",
    dueDate: "2027-01-10T00:30:00+14:00", billClosingDate: "2027-01-01T23:30:00-03:00",
    payments: [], minimumPaymentAmount: 12.345,
    financeCharges: [{ amount: 1.234, privateMarker }], privateMarker };
}

describe("PluggyClient.readStatements", () => {
  it.each([["9007199254740993.01", 900719925474099301n], ["1.000", 100n]] as const)("preserva o token monetário original de payments.amount %s", async (literal, cents) => {
    const payload = pageOf([{ ...statement(), payments: [{ id: "payment-fictitious", amount: "PAYMENT_LITERAL", currencyCode: "BRL", paymentDate: "2026-12-04", privateMarker }] }]);
    const body = JSON.stringify(payload).replace('"PAYMENT_LITERAL"', literal);
    const fetchImpl = provider({ respond: url => url.pathname === "/bills" ? new Response(body) : undefined });
    const rows = await new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM);
    expect(rows[0]?.payments).toEqual([{ id: "payment-fictitious", amountCents: cents, paidOn: "2026-12-04" }]);
  });
  it("retorna somente snapshots BRL e reutiliza a autorização sem endpoints de escrita", async () => {
    const card = { ...account(101, true), name: "  Cartão fictício  " };
    const fetchImpl = provider({ accounts: [account(), card], bills: { [card.id]: [statement()] } });
    const client = new PluggyClient(CONFIG, fetchImpl);
    await client.inspectItem(ITEM);
    const result = await client.readStatements(ITEM);
    expect(result).toEqual([{ accountId: card.id, billId: uuid(5000), accountLabel: "Cartão fictício",
      totalCents: 12345n, reportedTotal: "123.45", roundedToCents: false,
      currency: "BRL", dueDate: "2027-01-10", closingDate: "2027-01-01", payments: [] }]);
    const serialized = JSON.stringify(result, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    for (const value of [privateMarker, CONFIG.clientSecret, CONFIG.clientId, API_KEY, ITEM,
      "minimumPaymentAmount", "financeCharges", "taxNumber", "owner"]) {
      expect(serialized).not.toContain(value);
    }
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(1);
    expect(fetchImpl.mock.calls).toHaveLength(7);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(new URL(String(url)).origin).toBe("https://api.pluggy.ai");
      expect(options).toMatchObject({ cache: "no-store", redirect: "error" });
      expect(options?.method).toBe(new URL(String(url)).pathname === "/auth" ? "POST" : "GET");
    }
  });

  it.each([
    ["9007199254740993.01", 900719925474099301n],
    ["92233720368547758.07", 9223372036854775807n],
    ["-92233720368547758.08", -9223372036854775808n],
    ["1.2300E+2", 12300n], ["-1e-2", -1n], ["0.0100", 1n],
  ])("captura context.source do JSON original sem arredondar %s", async (literal, cents) => {
    const payload = pageOf([{ ...statement(), totalAmount: "__TOTAL_AMOUNT_LITERAL__" }]);
    const body = JSON.stringify(payload).replace('"__TOTAL_AMOUNT_LITERAL__"', literal);
    const fetchImpl = provider({ respond: url => url.pathname === "/bills" ? new Response(body) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM)).resolves.toMatchObject([
      { totalCents: cents, reportedTotal: literal, roundedToCents: false },
    ]);
  });

  it.each([["0.001", 0n], ["-12.345", -1235n], ["1e-3", 0n]])("normaliza frações de centavo do JSON com origem preservada: %s", async (literal, cents) => {
    const body = JSON.stringify(pageOf([{ ...statement(), totalAmount: "__TOTAL_AMOUNT_LITERAL__" }]))
      .replace('"__TOTAL_AMOUNT_LITERAL__"', literal);
    const fetchImpl = provider({ respond: url => url.pathname === "/bills" ? new Response(body) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM))
      .resolves.toMatchObject([{ totalCents: cents, reportedTotal: literal, roundedToCents: true }]);
  });

  it("percorre todas as páginas de contas e snapshots de faturas", async () => {
    const accounts = Array.from({ length: 101 }, (_, index) => account(100 + index, index === 1));
    const bills = Array.from({ length: 101 }, (_, index) => statement(5000 + index));
    const fetchImpl = provider({ accounts, bills: { [uuid(101)]: bills } });
    const result = await new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM);
    expect(result).toHaveLength(101);
    expect(result[0]).toMatchObject({ billId: uuid(5000), totalCents: 12345n });
    expect(result[100]).toMatchObject({ billId: uuid(5100), totalCents: 12345n });
    for (const endpoint of ["/accounts", "/bills"]) {
      expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === endpoint)
        .map(([url]) => new URL(String(url)).searchParams.get("page"))).toEqual(["1", "2"]);
    }
  });

  it("aceita lista de faturas realmente vazia quando o cartão foi disponibilizado", async () => {
    const fetchImpl = provider({ bills: { [uuid(101)]: [] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM)).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([{ accounts: [] }, { accounts: [account()] }])("sem cartões falha em vez de retornar snapshots vazios", async ({ accounts }) => {
    const fetchImpl = provider({ accounts });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM))
      .rejects.toMatchObject({ code: "pluggy_credit_cards_unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("CC_005 falha antes de consultar faturas e não ecoa mensagens privadas", async () => {
    const fetchImpl = provider({ item: { ...item(), statusDetail: { creditCards: {
      isUpdated: true, warnings: [{ code: "CC_005", message: privateMarker, providerMessage: privateMarker }],
    } } } });
    const error = await new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "pluggy_bills_unavailable" });
    expect(String(error)).not.toContain(privateMarker);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("não retorna o conjunto parcial quando outro cartão nega acesso a faturas", async () => {
    const fetchImpl = provider({ accounts: [account(101, true), account(102, true)],
      bills: { [uuid(101)]: [statement()] }, respond: url => url.pathname === "/bills"
        && url.searchParams.get("accountId") === uuid(102) ? json({ message: privateMarker }, 403) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM))
      .rejects.toMatchObject({ code: "pluggy_bills_unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it.each([
    [{ ...item(), connector: { isSandbox: true } }, "pluggy_sandbox_not_allowed"],
    [{ ...item(), executionStatus: "PARTIAL_SUCCESS" }, "pluggy_item_incomplete"],
    [{ ...item(), consentExpiresAt: "2000-01-01T00:00:00Z" }, "pluggy_consent_expired"],
    [{ ...item(), hasResourcesPendingAuthorization: true }, "pluggy_item_not_ready"],
  ])("mantém as proteções do diagnóstico para snapshots", async (payload, code) => {
    const fetchImpl = provider({ item: payload });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM)).rejects.toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("usa accountId da consulta e conserva fechamento desconhecido", async () => {
    const fetchImpl = provider({ bills: { [uuid(101)]: [{ ...statement(), accountId: undefined,
      billClosingDate: undefined }] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM)).resolves.toMatchObject([
      { accountId: uuid(101), closingDate: null },
    ]);
  });

  it.each([
    [{ totalAmountCurrencyCode: "USD" }, "bank_statement_invalid_currency"],
    [{ totalAmount: "not-a-decimal" }, "bank_statement_invalid_money"],
    [{ dueDate: undefined }, "bank_statement_invalid_date"],
    [{ billClosingDate: "2027-02-30" }, "bank_statement_invalid_date"],
    [{ accountId: uuid(102) }, "bank_statement_invalid_account"],
  ])("recusa qualquer snapshot inválido sem devolver uma coleta parcial", async (override, code) => {
    const fetchImpl = provider({ bills: { [uuid(101)]: [statement(), { ...statement(5001), ...override }] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM)).rejects.toMatchObject({ code });
  });

  it.each(["", " ", "x".repeat(161), "Cartão\nprivado"])("recusa nome do cartão inválido: %j", name => {
    const fetchImpl = provider({ accounts: [{ ...account(101, true), name }] });
    return expect(new PluggyClient(CONFIG, fetchImpl).readStatements(ITEM))
      .rejects.toMatchObject({ code: "pluggy_invalid_response" });
  });
});

function pending(index = 8000, overrides: Record<string, unknown> = {}) {
  return { id: uuid(index), accountId: uuid(101), status: "PENDING", type: "DEBIT", amount: "10.00",
    currencyCode: "BRL", operationType: "PAGAMENTO", creditCardMetadata: { billForecastDate: "2026-12" },
    description: privateMarker, owner: privateMarker, balance: 99999, ...overrides };
}

function snapshotProvider(rows: unknown[] = [pending()], respond?: (url: URL) => Response | Promise<Response> | undefined) {
  return provider({ bills: { [uuid(101)]: [statement()] }, respond: url => respond?.(url)
    ?? (url.pathname === "/v2/transactions" ? json({ results: rows, next: null }) : undefined) });
}

describe("PluggyClient.readSnapshot", () => {
  it("lê os horários da conexão na própria consulta sem usar o horário de edição do item", async () => {
    const fetchImpl = snapshotProvider([], url => url.pathname.startsWith("/items/") ? json({ ...item(),
      lastUpdatedAt: "2026-04-01T10:00:00-03:00", nextAutoSyncAt: "2026-04-02T13:00:00Z",
      updatedAt: "2026-04-01T15:00:00Z" }) : undefined);
    const snapshot = await new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM);
    expect(snapshot.sourceUpdatedAt).toEqual(new Date("2026-04-01T13:00:00Z"));
    expect(snapshot.nextAutoSyncAt).toEqual(new Date("2026-04-02T13:00:00Z"));
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname.startsWith("/items/"))).toHaveLength(1);
  });

  it("preserva compras sem inventar horário quando a conexão omite ou envia uma data inválida", async () => {
    const fetchImpl = snapshotProvider([pending()], url => url.pathname.startsWith("/items/") ? json({ ...item(),
      lastUpdatedAt: privateMarker, nextAutoSyncAt: null, updatedAt: "2026-04-01T15:00:00Z" }) : undefined);
    const snapshot = await new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM);
    expect(snapshot.sourceUpdatedAt).toBeNull();
    expect(snapshot.nextAutoSyncAt).toBeNull();
    expect(snapshot.purchases).toHaveLength(1);
  });

  it("separa faturas, parciais por período e vínculos sem inferir pelo saldo do cartão", async () => {
    const rows = [pending(), pending(8001, { creditCardMetadata: { billForecastDate: "2027-01" } }),
      pending(8002, { status: "POSTED", creditCardMetadata: { billId: uuid(5000) } })];
    const fetchImpl = snapshotProvider(rows);
    const client = new PluggyClient(CONFIG, fetchImpl);
    const result = await client.readSnapshot(ITEM);
    expect(result.statements).toHaveLength(1);
    expect(result.openPreviews).toMatchObject([
      { accountId: uuid(101), periodKey: "2026-12", totalCents: 1000n, transactionIds: [uuid(8000)] },
      { accountId: uuid(101), periodKey: "2027-01", totalCents: 1000n, transactionIds: [uuid(8001)] },
    ]);
    expect(result.transactionBillLinks).toEqual([{ transactionId: uuid(8002), accountId: uuid(101), billId: uuid(5000) }]);
    await client.readStatements(ITEM);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/auth")).toHaveLength(1);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/v2/transactions")).toHaveLength(1);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(new URL(String(url)).origin).toBe("https://api.pluggy.ai");
      expect(options?.method).toBe(new URL(String(url)).pathname === "/auth" ? "POST" : "GET");
      expect(options).toMatchObject({ cache: "no-store", redirect: "error" });
    }
  });

  it("preserva amount numérico original e arredonda só depois da soma", async () => {
    const payload = { results: [pending(8000, { amount: "__AMOUNT__" }), pending(8001, { amount: "__AMOUNT__" }),
      pending(8002, { amount: "__AMOUNT__" })], next: null };
    const body = JSON.stringify(payload).replaceAll('"__AMOUNT__"', "0.004");
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions" ? new Response(body) : undefined);
    expect((await new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM)).openPreviews)
      .toMatchObject([{ totalCents: 1n, reportedTotal: "0.012", roundedToCents: true }]);
  });

  it("segue cursor codificado mantendo conta, host e caminho", async () => {
    const cursor = "opaque+cursor/==";
    const query = `?${new URLSearchParams({ accountId: uuid(101), after: cursor })}`;
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions"
      ? json(url.searchParams.has("after") ? { results: [pending(8500)], next: null }
        : { results: Array.from({ length: 500 }, (_, i) => pending(8000 + i)), next: query }) : undefined);
    const result = await new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM);
    expect(result.openPreviews[0]?.transactionIds).toHaveLength(501);
    expect(result.openPreviews[0]?.totalCents).toBe(501000n);
    const requests = fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/v2/transactions");
    expect(requests).toHaveLength(2);
    expect(new URL(String(requests[1]![0])).searchParams.get("after")).toBe(cursor);
  });

  it.each([
    "https://outside.invalid/v2/transactions?after=x", "//outside.invalid/?after=x", "/v2/transactions?after=x",
    `?accountId=${uuid(102)}&after=x`, `?accountId=${uuid(101)}&after=`,
    `?accountId=${uuid(101)}&accountId=${uuid(101)}&after=x`,
    `?accountId=${uuid(101)}&after=x&after=y`, `?accountId=${uuid(101)}&after=x&billId=${uuid(5000)}`,
    `?accountId=${uuid(101)}&after=x&pageSize=501`, `?accountId=${uuid(101)}&after=x#private`,
  ])("recusa cursor que mude escopo ou formato: %s", next => {
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions" ? json({ results: [pending()], next }) : undefined);
    return expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM))
      .rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
  });

  it.each([{}, { next: undefined }, { next: 123 }, { results: {} },
    { results: [], next: `?accountId=${uuid(101)}&after=x` },
    { results: Array.from({ length: 501 }, (_, i) => pending(8000 + i)) }])("recusa resposta V2 truncada ou contagem inválida: %j", override => {
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions"
      ? json({ results: [pending()], next: null, ...override,
        ...(!Object.keys(override).length ? { next: undefined } : {}) }) : undefined);
    return expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM))
      .rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
  });

  it("recusa ciclos de cursor e IDs repetidos entre páginas", async () => {
    for (const duplicate of [false, true]) {
      let page = 0;
      const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions" ? json({
        results: [pending(duplicate ? 8000 : 8000 + page++)],
        next: `?accountId=${uuid(101)}&after=repeated`,
      }) : undefined);
      await expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM))
        .rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
      expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/v2/transactions")).toHaveLength(2);
    }
  });

  it("recusa ID repetido entre cartões e conta divergente", async () => {
    const fetchImpl = provider({ accounts: [account(101, true), account(102, true)],
      bills: { [uuid(101)]: [], [uuid(102)]: [] }, respond: url => url.pathname === "/v2/transactions"
        ? json({ results: [pending(8000, { accountId: url.searchParams.get("accountId") })], next: null }) : undefined });
    await expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM))
      .rejects.toMatchObject({ code: "pluggy_invalid_pagination" });
    await expect(new PluggyClient(CONFIG, snapshotProvider([pending(8000, { accountId: uuid(102) })])).readSnapshot(ITEM))
      .rejects.toMatchObject({ code: "pluggy_invalid_response" });
  });

  it("interrompe paginação após vinte páginas totais sem declarar snapshot completo", async () => {
    let count = 0;
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions" ? json({
      results: [pending(8000 + count++)], next: `?accountId=${uuid(101)}&after=page${count}`,
    }) : undefined);
    await expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM)).rejects.toMatchObject({ code: "pluggy_probe_limit" });
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/v2/transactions")).toHaveLength(20);
  });

  it("aceita resposta V2 acima de 256KiB e limita a 2MiB", async () => {
    const body = JSON.stringify({ results: [pending()], next: null, padding: "x".repeat(270_000) });
    const accepted = snapshotProvider([], url => url.pathname === "/v2/transactions" ? new Response(body) : undefined);
    expect((await new PluggyClient(CONFIG, accepted).readSnapshot(ITEM)).openPreviews).toHaveLength(1);
    for (const response of [new Response(" ".repeat(2 * 1024 * 1024 + 1)),
      new Response("{}", { headers: { "Content-Length": String(2 * 1024 * 1024 + 1) } })]) {
      const rejected = snapshotProvider([], url => url.pathname === "/v2/transactions" ? response : undefined);
      await expect(new PluggyClient(CONFIG, rejected).readSnapshot(ITEM))
        .rejects.toMatchObject({ code: "pluggy_invalid_response" });
    }
  });

  it("falha fechado quando o produto transações não foi atualizado", async () => {
    const fetchImpl = provider({ item: { ...item(), statusDetail: { transactions: { isUpdated: false } } },
      bills: { [uuid(101)]: [statement()] } });
    await expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM)).rejects.toMatchObject({ code: "pluggy_item_incomplete" });
    expect(fetchImpl.mock.calls.some(([url]) => new URL(String(url)).pathname === "/v2/transactions")).toBe(false);
  });

  it("preserva observações estrangeiras sem convertê-las em BRL nem parcial conhecido", async () => {
    const posted = snapshotProvider([pending(8000, { status: "POSTED", currencyCode: "USD", amount: undefined,
      creditCardMetadata: { billId: uuid(5000) } })]);
    expect((await new PluggyClient(CONFIG, posted).readSnapshot(ITEM)).transactionBillLinks)
      .toEqual([{ accountId: uuid(101), transactionId: uuid(8000), billId: uuid(5000) }]);
    const foreign = snapshotProvider([pending(8000, { currencyCode: "USD", amountInAccountCurrency: "50.00" })]);
    const result = await new PluggyClient(CONFIG, foreign).readSnapshot(ITEM);
    expect(result.openPreviews).toEqual([]);
    expect(result.purchases).toMatchObject([{ currency: "USD", amountCents: null }]);
  });

  it("limita a requisição V2 inteira a quinze segundos", async () => {
    vi.useFakeTimers();
    const fetchImpl = snapshotProvider([], url => url.pathname === "/v2/transactions"
      ? new Promise<Response>(() => undefined) : undefined);
    const assertion = expect(new PluggyClient(CONFIG, fetchImpl).readSnapshot(ITEM))
      .rejects.toMatchObject({ code: "pluggy_unavailable" });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
  });
});
