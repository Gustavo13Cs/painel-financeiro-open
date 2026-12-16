import { beforeEach, describe, expect, it, vi } from "vitest";
import { quickPaymentAction } from "@/app/(privado)/quick-payment-action";
import { todayInSaoPaulo } from "@/shared/dates/calendar";

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  bills: { pay: vi.fn(), payForecast: vi.fn(), undoQuickPayment: vi.fn() },
  quickPayments: { markCardSignal: vi.fn(), unmarkCardSignal: vi.fn() },
  cards: { pay: vi.fn(), undoQuickPayment: vi.fn() },
  refresh: vi.fn(),
}));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/composition", () => ({ getFinanceServices: () => ({ bills: mocks.bills, quickPayments: mocks.quickPayments }) }));
vi.mock("@/server/cards-composition", () => ({ getCardsRepository: async () => mocks.cards }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.refresh }));

const owner = { ownerId: "proprietario-ficticio" };
const target = { id: "00000000-0000-4000-8000-000000000011", idempotencyKey: "00000000-0000-4000-8000-000000000012" };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.owner.mockResolvedValue(owner);
});

describe("marcar como pago e desfazer", () => {
  it.each(["bill", "invoice"] as const)("usa proprietário e dia do servidor para %s", async kind => {
    const attempt = { ...target, intent: "pay", kind, amountCents: 3821n, paidOn: "2025-01-01", ownerId: "outro" } as const;
    const commands = kind === "bill" ? mocks.bills : mocks.cards;
    const expected = { [kind === "bill" ? "billId" : "invoiceId"]: target.id, idempotencyKey: target.idempotencyKey };
    expect(await quickPaymentAction(attempt)).toEqual({ error: null });
    expect(commands.pay).toHaveBeenCalledExactlyOnceWith(owner, { ...expected, paidOn: todayInSaoPaulo(), amountCents: 3821n, quick: true });
    expect(await quickPaymentAction({ ...target, kind, intent: "undo" })).toEqual({ error: null });
    expect(commands.undoQuickPayment).toHaveBeenCalledExactlyOnceWith(owner, expected);
    for (const path of ["/painel", "/contas", "/cartoes", "/compras"]) expect(mocks.refresh).toHaveBeenCalledWith(path);
  });

  it("nega acesso antes de validar ou gravar", async () => {
    const denied = new Error("acesso negado");
    mocks.owner.mockRejectedValue(denied);
    await expect(quickPaymentAction({ ...target, intent: "undo", kind: "invoice" })).rejects.toBe(denied);
    expect(mocks.cards.undoQuickPayment).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each([0n, -1n, 9223372036854775808n])("recusa saldo inválido %s", async amountCents => {
    expect((await quickPaymentAction({ ...target, intent: "pay", kind: "bill", amountCents })).error).toBeTruthy();
    expect(mocks.bills.pay).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("registra pagamento de previsão do planejamento e devolve comando de desfazer", async () => {
    const createdBillId = "00000000-0000-4000-8000-000000000099";
    mocks.bills.payForecast.mockResolvedValue({ billId: createdBillId });
    const result = await quickPaymentAction({
      intent: "pay",
      kind: "forecast",
      planKey: "doacoes",
      month: "2027-01",
      amountCents: 17349n,
      idempotencyKey: target.idempotencyKey,
    });
    expect(result).toEqual({
      error: null,
      undo: { intent: "undo", kind: "bill", id: createdBillId, idempotencyKey: target.idempotencyKey },
    });
    expect(mocks.bills.payForecast).toHaveBeenCalledExactlyOnceWith(owner, {
      planKey: "doacoes",
      month: "2027-01",
      amountCents: 17349n,
      paidOn: todayInSaoPaulo(),
      idempotencyKey: target.idempotencyKey,
    });
    expect(mocks.refresh).toHaveBeenCalledWith("/painel");
  });

  it("alterna marcação visual aguardando API para cartão integrado", async () => {
    const mark = await quickPaymentAction({
      intent: "mark-signal",
      kind: "card-signal",
      cardId: target.id,
      month: "2027-01",
    });
    expect(mark).toEqual({
      error: null,
      undo: { intent: "unmark-signal", kind: "card-signal", cardId: target.id, month: "2027-01" },
    });
    expect(mocks.quickPayments.markCardSignal).toHaveBeenCalledExactlyOnceWith(owner, {
      cardId: target.id,
      month: "2027-01",
      markedOn: todayInSaoPaulo(),
    });
    const unmark = await quickPaymentAction({
      intent: "unmark-signal",
      kind: "card-signal",
      cardId: target.id,
      month: "2027-01",
    });
    expect(unmark).toEqual({ error: null });
    expect(mocks.quickPayments.unmarkCardSignal).toHaveBeenCalledExactlyOnceWith(owner, {
      cardId: target.id,
      month: "2027-01",
    });
    expect(mocks.refresh).toHaveBeenCalledWith("/painel");
    expect(mocks.refresh).toHaveBeenCalledWith("/cartoes");
  });
});
