import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionState } from "@/app/(privado)/actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), repository: vi.fn(), create: vi.fn(), update: vi.fn(), linkObservation: vi.fn(), setActive: vi.fn(), setResponsibility: vi.fn(), delivery: vi.fn(), revalidate: vi.fn() }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/installments-composition", () => ({ getInstallmentsRepository: mocks.repository }));
vi.mock("@/server/responsibility-sheet-delivery", () => ({ deliverResponsibilityToSheets: mocks.delivery }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
import { activateInstallmentAction, createInstallmentAction, dismissInstallmentAction, linkInstallmentAction, setInstallmentResponsibilityAction, updateInstallmentAction } from "@/app/(privado)/parcelas/actions";

const owner = { ownerId: "owner-server-installment-fixture" };
const initial: ActionState = { status: "idle", message: "" };
const id = "00000000-0000-4000-8000-000000000111";
function form(changes: Record<string, string> = {}) {
  const result = new FormData();
  for (const [key, value] of Object.entries({ operationKey: id, cardId: id, sourceId: id, accountId: id, transactionId: id,
    description: "Compra fictícia cancelada", categoryId: "outros", anchorMonth: "2026-12", anchorNumber: "1", totalInstallments: "3",
    amount: "100,01", confirmed: "on", ...changes })) result.set(key, value);
  return result;
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner); mocks.repository.mockResolvedValue({ create: mocks.create, update:mocks.update,linkObservation:mocks.linkObservation,setActive: mocks.setActive, setResponsibility: mocks.setResponsibility });
  mocks.delivery.mockResolvedValue(false);
});

describe("atribuição local de responsabilidade", () => {
  it("criação entrega o plano retornado pelo repositório após o commit",async()=>{
    mocks.create.mockResolvedValue({id});
    expect((await createInstallmentAction(initial,form())).status).toBe("success");
    expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith(owner,undefined,id);
  });
  it.each(["update","active","link"])("mudar %s entrega os anos do plano, sem desfazer a gravação se houver pendência",async operation=>{
    mocks.delivery.mockResolvedValue(true);
    const data=form({id,revision:"2",active:"false",observation:`${id}/${id}/${id}/2`});
    const action=operation==="update"?updateInstallmentAction:operation==="active"?activateInstallmentAction:linkInstallmentAction;
    const result=await action(initial,data);expect(result.status).toBe("success");expect(result.message).toContain("envio à planilha pendente");
    expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith(owner,undefined,id);
    expect(operation==="update"?mocks.update:operation==="active"?mocks.setActive:mocks.linkObservation).toHaveBeenCalledTimes(1);
  });
  it("usa proprietário do servidor e centavos exatos sem alterar ou criar parcelas", async () => {
    const result = await setInstallmentResponsibilityAction(initial, form({ id, revision: "2", intent: "save", responsibleLabel: "Pessoa fictícia", thirdPartyAmount: "100,01", ownerId: "attacker" }));
    expect(result.status).toBe("success");
    expect(mocks.setResponsibility).toHaveBeenCalledExactlyOnceWith(owner, { id, revision: 2, responsibility: { label: "Pessoa fictícia", amountCents: 10001n } });
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.setActive).not.toHaveBeenCalled();
    expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith(owner,undefined,id);
  });
  it("remove por intenção explícita sem exigir os campos antigos", async () => {
    expect((await setInstallmentResponsibilityAction(initial, form({ id, revision: "3", intent: "remove" }))).status).toBe("success");
    expect(mocks.setResponsibility).toHaveBeenCalledExactlyOnceWith(owner, { id, revision: 3, responsibility: null });
  });
  it("erro preserva rótulo e valor preenchidos", async () => {
    const result = await setInstallmentResponsibilityAction(initial, form({ id, revision: "3", intent: "save", responsibleLabel: "Pessoa", thirdPartyAmount: "inválido" }));
    expect(result.status).toBe("error"); expect(result.values?.responsibleLabel).toBe("Pessoa"); expect(mocks.setResponsibility).not.toHaveBeenCalled();
  });
  it("envio pendente não desfaz a atribuição local",async()=>{
    mocks.delivery.mockResolvedValue(true);
    const result=await setInstallmentResponsibilityAction(initial,form({id,revision:"2",intent:"save",responsibleLabel:"Pessoa fictícia",thirdPartyAmount:"100,01"}));
    expect(result.status).toBe("success");expect(result.message).toContain("envio à planilha pendente");
    expect(mocks.setResponsibility).toHaveBeenCalledTimes(1);
  });
});
describe("retirada de referências canceladas das previsões", () => {
  it("grava o descarte pelo proprietário do servidor em um único comando sem ativar a previsão", async () => {
    const result = await dismissInstallmentAction(initial, form({ ownerId: "attacker-fixture" }));
    expect(result.status).toBe("success");
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ active: false, confirmed: true,
      installmentCents: 10001n, observation: { sourceId: id, accountId: id, transactionId: id } }));
    expect(mocks.revalidate).toHaveBeenCalledWith("/parcelas"); expect(mocks.revalidate).toHaveBeenCalledWith("/painel");
    expect(mocks.revalidate).toHaveBeenCalledWith("/faturas");
  });
  it("exige confirmação explícita e preserva os campos para correção", async () => {
    const result = await dismissInstallmentAction(initial, form({ confirmed: "" }));
    expect(result.status).toBe("error"); expect(result.values?.description).toBe("Compra fictícia cancelada"); expect(mocks.create).not.toHaveBeenCalled();
  });
  it("não descarta uma referência sem a identidade completa da compra", async () => {
    const result = await dismissInstallmentAction(initial, form({ transactionId: "" }));
    expect(result.status).toBe("error"); expect(mocks.create).not.toHaveBeenCalled();
  });
  it("redirecionamento de autenticação não é capturado como erro do formulário", async () => {
    const denied = new Error("AUTH_FIXTURE"); mocks.owner.mockRejectedValue(denied);
    await expect(dismissInstallmentAction(initial, form())).rejects.toBe(denied); expect(mocks.repository).not.toHaveBeenCalled();
  });
  it.each(["false", "true"])("retirar ou retomar um plano exige confirmação no servidor (%s)", async active => {
    const result = await activateInstallmentAction(initial, form({ id, revision: "1", active, confirmed: "" }));
    expect(result.status).toBe("error"); expect(mocks.setActive).not.toHaveBeenCalled();
  });
  it.each(["false", "true"])("muda somente o plano confirmado com a revisão e proprietário do servidor (%s)", async active => {
    const result = await activateInstallmentAction(initial, form({ id, revision: "2", active, ownerId: "attacker-fixture" }));
    expect(result.status).toBe("success");
    expect(mocks.setActive).toHaveBeenCalledExactlyOnceWith(owner, { id, revision: 2, active: active === "true", cancelled: active !== "true" });
    expect(mocks.revalidate).toHaveBeenCalledWith("/faturas");
  });
});
