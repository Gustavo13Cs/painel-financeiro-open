import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@/shared/domain/domain-error";
import { saveProjectionSettlementAction } from "@/app/(privado)/projection-actions";

const mocks = vi.hoisted(() => ({ owner: vi.fn(), save: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/owner", () => ({ requireOwnerContext: mocks.owner }));
vi.mock("@/server/payment-projection-composition", () => ({ saveProjectionSettlement: mocks.save }));

const owner = { ownerId: "projection-owner-fixture" };
const initial = { status: "idle" as const, message: "" };
function form(changes: Record<string, string> = {}, checked = true) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ key: "bill:bill-fixture", month: "2027-01", revision: "2", fingerprint: "projection-fixture", ...changes })) data.set(key, value);
  if (checked) data.set("consideredPaid", "true");
  return data;
}

beforeEach(() => { vi.resetAllMocks(); mocks.owner.mockResolvedValue(owner); });

describe("alteração da simulação de pagamentos", () => {
  it("usa proprietário do servidor e envia apenas identidade e decisão à projeção", async () => {
    const result = await saveProjectionSettlementAction(initial, form({ ownerId: "forged-owner", amountCents: "999999" }));
    expect(result.status).toBe("success");
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(owner, {
      key: "bill:bill-fixture", month: "2027-01", consideredPaid: true, revision: 2, fingerprint: "projection-fixture",
    });
    expect(mocks.revalidate).toHaveBeenCalledExactlyOnceWith("/painel");
    expect(result.message).toContain("nenhum pagamento real foi registrado");
  });

  it("checkbox ausente adia o pagamento sem enviar quitação real", async () => {
    const result = await saveProjectionSettlementAction(initial, form({}, false));
    expect(mocks.save).toHaveBeenCalledWith(owner, expect.objectContaining({ consideredPaid: false }));
    expect(result.message).toContain("próximo mês");
  });

  it.each<Record<string, string>>([
    { month: "2027-13" }, { revision: "" }, { revision: "-1" }, { revision: "1.5" },
    { revision: "99999999999999999999" }, { fingerprint: "" }, { key: "" },
  ])("recusa metadados inválidos antes de salvar: %o", async changes => {
    const result = await saveProjectionSettlementAction(initial, form(changes));
    expect(result.status).toBe("error");
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("recusa conteúdo inesperado no checkbox", async () => {
    const data = form();
    data.set("consideredPaid", "yes");
    expect((await saveProjectionSettlementAction(initial, data)).status).toBe("error");
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("preserva a escolha e informa conflito de revisão sem anunciar sucesso", async () => {
    mocks.save.mockRejectedValue(new DomainError("stale_projection", "A projeção mudou. Atualize a página."));
    const result = await saveProjectionSettlementAction(initial, form({}, false));
    expect(result).toMatchObject({ status: "error", message: "A projeção mudou. Atualize a página.", values: { consideredPaid: "false" } });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("nega acesso antes de consultar ou alterar a projeção", async () => {
    mocks.owner.mockRejectedValue(new Error("unauthorized-fixture"));
    await expect(saveProjectionSettlementAction(initial, form())).rejects.toThrow("unauthorized-fixture");
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
