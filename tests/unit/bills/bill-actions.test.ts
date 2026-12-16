import { beforeEach, describe, expect, it, vi } from "vitest";
import { billRepetitionDates } from "@/modules/bills/domain/bill-repetition";
import type { ActionState } from "@/app/(privado)/actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), revalidate: vi.fn() }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/composition", () => ({ getFinanceServices: () => ({ bills: { create: mocks.create, update: mocks.update, delete: mocks.remove } }) }));
vi.mock("@/server/sheets-composition", () => ({ ensureSheetSources: vi.fn(), getSheetSyncService: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
import { createBillAction, createDirectPurchaseAction, deleteBillAction, updateBillAction } from "@/app/(privado)/actions";

const owner = { ownerId: "proprietario-ficticio-servidor" };
const initial: ActionState = { status: "idle", message: "" };
function form(changes: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ description: "Compromisso fictício", categoryId: "outros", amount: "100,05",
    dueDate: "2027-01-31", idempotencyKey: "00000000-0000-4000-8000-000000000001", ...changes })) data.set(key, value);
  return data;
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner);
});

describe("compras sem cartão", () => {
  it("registra apenas uma conta do proprietário e abre o mês do vencimento", async () => {
    const input = form({ ownerId: "intruso", purchaseDate: "2026-12-10", payee: "  Ana  ",
      repetition: "count", occurrenceCount: "4", planKey: "agua", paidOn: "2026-12-11" });
    expect(await createDirectPurchaseAction(initial, input)).toMatchObject({ status: "success", billMonth: "2027-01" });
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(owner, {
      description: "Compromisso fictício", categoryId: "outros", amountCents: 10005n,
      dueDate: "2027-01-31", idempotencyKey: input.get("idempotencyKey"),
      purchase: { purchaseDate: "2026-12-10", payee: "Ana" },
    });
    for (const path of ["/contas", "/painel", "/compras", "/analises"]) expect(mocks.revalidate).toHaveBeenCalledWith(path);
  });

  it.each(["purchaseDate", "dueDate", "amount", "categoryId", "idempotencyKey"])("preserva os campos se %s for inválido", async field => {
    const input = form({ purchaseDate: "2026-12-10", payee: "Ana", [field]: "inválido" });
    expect(await createDirectPurchaseAction(initial, input)).toMatchObject({ status: "error", values: { payee: "Ana", [field]: "inválido" } });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("permite corrigir a data e remover o destinatário em Contas", async () => {
    const input = form({ billId: "00000000-0000-4000-8000-000000000010", purchaseDate: "2026-12-09", payee: "" });
    expect(await updateBillAction(initial, input)).toMatchObject({ status: "success" });
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({
      purchase: { purchaseDate: "2026-12-09", payee: null },
    }));
  });

  it("propaga a recusa de acesso antes de criar uma conta", async () => {
    const denied = new Error("AUTH_REDIRECT_FIXTURE");
    mocks.owner.mockRejectedValue(denied);
    await expect(createDirectPurchaseAction(initial, form({ purchaseDate: "2026-12-10" }))).rejects.toBe(denied);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("cadastro de contas repetidas pelo formulário", () => {
  it("obtém o proprietário no servidor e envia quantidade incluindo o primeiro vencimento", async () => {
    expect(await createBillAction(initial, form({ ownerId: "intruso", repetition: "count", occurrenceCount: "3" })))
      .toMatchObject({ status: "success", message: "Contas mensais cadastradas." });
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ amountCents: 10005n,
      dueDate: "2027-01-31", repetition: { mode: "count", count: 3 } }));
  });

  it("envia o mês final inclusivo e preserva o cadastro único legado", async () => {
    await createBillAction(initial, form({ repetition: "until", untilMonth: "2027-06" }));
    expect(mocks.create).toHaveBeenLastCalledWith(owner, expect.objectContaining({ repetition: { mode: "until", untilMonth: "2027-06" } }));
    expect(await createBillAction(initial, form())).toMatchObject({ status: "success", message: "Conta cadastrada." });
    expect(mocks.create.mock.calls[1]![1]).not.toHaveProperty("repetition");
  });

  it.each([{ repetition: "count", occurrenceCount: "61" }, { repetition: "until", untilMonth: "2026-12" }, { repetition: "unexpected" }] as Record<string, string>[])(
    "preserva entradas inválidas e não grava: %o", async invalid => {
      const result = await createBillAction(initial, form(invalid));
      expect(result).toMatchObject({ status: "error", values: expect.objectContaining(invalid) });
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it("valida a agenda mesmo sem depender da interface", async () => {
    const result = await createBillAction(initial, form({ repetition: "until", untilMonth: "2033-01" }));
    expect(result.status).toBe("error");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(billRepetitionDates("2027-01-31", { mode: "count", count: 1 })).toEqual(["2027-01-31"]);
  });

  it("propaga a recusa de acesso sem capturar redirecionamento como erro do formulário", async () => {
    const denied = new Error("AUTH_REDIRECT_FIXTURE"); mocks.owner.mockRejectedValue(denied);
    await expect(createBillAction(initial, form({ repetition: "count", occurrenceCount: "3" }))).rejects.toBe(denied);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("encaminha vínculo opcional da planilha, edição e exclusão confirmada no servidor", async () => {
    expect(await createBillAction(initial, form({ planKey: "doacoes" }))).toMatchObject({ status: "success" });
    expect(mocks.create).toHaveBeenLastCalledWith(owner, expect.objectContaining({ planKey: "doacoes" }));

    const editForm = new FormData();
    editForm.set("billId", "00000000-0000-4000-8000-000000000010");
    editForm.set("description", "Conta atualizada");
    editForm.set("categoryId", "moradia");
    editForm.set("amount", "210,50");
    editForm.set("dueDate", "2027-01-15");
    editForm.set("planKeyMode", "outros");
    editForm.set("applyToFutureSeries", "on");
    expect(await updateBillAction(initial, editForm)).toMatchObject({
      status: "success",
      message: "Conta e próximas ocorrências em aberto atualizadas.",
    });
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(owner, {
      billId: "00000000-0000-4000-8000-000000000010",
      description: "Conta atualizada",
      categoryId: "moradia",
      amountCents: 21_050n,
      dueDate: "2027-01-15",
      planKey: "outros",
      applyToFutureSeries: true,
    });

    const deleteForm = new FormData();
    deleteForm.set("billId", "00000000-0000-4000-8000-000000000010");
    expect(await deleteBillAction(initial, deleteForm)).toMatchObject({ status: "error" });
    expect(mocks.remove).not.toHaveBeenCalled();

    deleteForm.set("confirmDelete", "on");
    deleteForm.set("applyToFutureSeries", "on");
    expect(await deleteBillAction(initial, deleteForm)).toMatchObject({
      status: "success",
      message: "Conta e próximas ocorrências sem pagamento removidas.",
    });
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(owner, {
      billId: "00000000-0000-4000-8000-000000000010",
      applyToFutureSeries: true,
    });
  });
});
