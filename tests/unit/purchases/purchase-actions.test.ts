import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionState } from "@/app/(privado)/actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), repository: vi.fn(), revalidate: vi.fn(),
  create: vi.fn(), edit: vi.fn(), adjustment: vi.fn(), link: vi.fn(), budget: vi.fn(), direct: vi.fn(), coverage: vi.fn() }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/purchases-composition", () => ({ getPurchasesRepository: mocks.repository }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
import { createPurchaseAction, setPurchaseAdjustmentAction, linkManualPurchaseAction } from "@/app/(privado)/compras/actions";
import { saveBudgetTargetAction, confirmExpenseCoverageAction, setDirectExpenseAction } from "@/app/(privado)/analises/actions";

const owner = { ownerId: "owner-fixture-server" };
const initial: ActionState = { status: "idle", message: "" };
const id = "00000000-0000-4000-8000-000000000111";
function form(values: Record<string, string>) {
  const result = new FormData();
  for (const [key, value] of Object.entries(values)) result.set(key, value);
  return result;
}
function adjustment(changes: Record<string, string> = {}) {
  return form({ id, accountId: id, sourceId: id, revision: "0", intent: "save", ...changes });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.owner.mockResolvedValue(owner);
  mocks.repository.mockResolvedValue({ createManual: mocks.create, editManual: mocks.edit, setAdjustment: mocks.adjustment,
    linkManual: mocks.link, setBudgetTarget: mocks.budget, setBillDetail: mocks.direct, setCoverage: mocks.coverage });
});

describe("comandos de compras e comparação", () => {
  it("obtém proprietário no servidor e não aceita o ownerId do formulário", async () => {
    const result = await createPurchaseAction(initial, form({ ownerId: "another-owner", cardId: id, description: "Compra fictícia",
      amount: "123,45", categoryId: "alimentacao", purchaseDate: "2026-12-03", month: "2027-01", status: "POSTED", kind: "purchase", idempotencyKey: id }));
    expect(result.status).toBe("success");
    expect(mocks.create).toHaveBeenCalledWith(owner, expect.objectContaining({ amountCents: 12345n }));
  });
  it("não captura redirecionamento de autenticação como erro de formulário", async () => {
    const denied = new Error("AUTH_REDIRECT_FIXTURE"); mocks.owner.mockRejectedValue(denied);
    await expect(setPurchaseAdjustmentAction(initial, adjustment())).rejects.toBe(denied);
    expect(mocks.repository).not.toHaveBeenCalled();
  });
  it("categoria isolada não congela valor, status ou competência da API", async () => {
    await setPurchaseAdjustmentAction(initial, adjustment({ categoryId: "lazer" }));
    expect(mocks.adjustment).toHaveBeenCalledWith(owner, expect.objectContaining({ categoryId: "lazer", amountCents: null, status: null, month: null, kind: null }));
  });
  it("preserva zero explícito e aplica o sinal de um estorno com centavos exatos", async () => {
    await setPurchaseAdjustmentAction(initial, adjustment({ amount: "0", kind: "purchase" }));
    await setPurchaseAdjustmentAction(initial, adjustment({ amount: "1,23", kind: "refund" }));
    expect(mocks.adjustment).toHaveBeenNthCalledWith(1, owner, expect.objectContaining({ amountCents: 0n }));
    expect(mocks.adjustment).toHaveBeenNthCalledWith(2, owner, expect.objectContaining({ amountCents: -123n, kind: "refund" }));
  });
  it("rejeita valor ajustado sem direção e link sem confirmação explícita", async () => {
    expect((await setPurchaseAdjustmentAction(initial, adjustment({ amount: "10" }))).status).toBe("error");
    expect((await linkManualPurchaseAction(initial, adjustment({ manualId: id }))).status).toBe("error");
    expect(mocks.adjustment).not.toHaveBeenCalled(); expect(mocks.link).not.toHaveBeenCalled();
  });
  it("remove somente o ajuste local, sem salvar os valores que restaram no formulário", async () => {
    await setPurchaseAdjustmentAction(initial, adjustment({ intent: "remove", amount: "123", categoryId: "outros", status: "POSTED", month: "2027-01" }));
    expect(mocks.adjustment).toHaveBeenCalledWith(owner, expect.objectContaining({ active: false, amountCents: null, categoryId: null, month: null, status: null, kind: null }));
  });
  it("não converte orçamento vazio em zero e permite zero quando explícito", async () => {
    const data = { month: "2027-01", key: "agua", intent: "save", revision: "0" };
    expect((await saveBudgetTargetAction(initial, form(data))).status).toBe("error");
    await saveBudgetTargetAction(initial, form({ ...data, amount: "0" }));
    expect(mocks.budget).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ amountCents: 0n, active: true }));
  });
  it("reabrir conferência desmarca cobertura apesar do checkbox anteriormente marcado", async () => {
    await confirmExpenseCoverageAction(initial, form({ month: "2027-01", key: "agua", revision: "2", confirmed: "on", intent: "remove", fingerprint: "a".repeat(64) }));
    expect(mocks.coverage).toHaveBeenCalledWith(owner, expect.objectContaining({ confirmed: false, revision: 2 }));
  });
  it("confirma consumo de conta sem chamar o ledger de pagamentos", async () => {
    await setDirectExpenseAction(initial, form({ billId: id, planKey: "agua", categoryId: "moradia", confirmed: "on", revision: "0" }));
    expect(mocks.direct).toHaveBeenCalledWith(owner, { billId: id, planKey: "agua", categoryId: "moradia", confirmed: true, revision: 0 });
    expect(mocks.revalidate).toHaveBeenCalledWith("/painel");
  });
});
