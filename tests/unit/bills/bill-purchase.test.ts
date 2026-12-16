import { describe, expect, it, vi } from "vitest";
import type { BillsRepository } from "@/modules/bills/application/bills-repository";
import { BillsService } from "@/modules/bills/application/bills-service";

const owner = { ownerId: "proprietario-ficticio" };
const billId = "00000000-0000-4000-8000-000000000001";
const bill = { description: "Livro fictício", categoryId: "educacao", amountCents: 4_321n, dueDate: "2027-03-01" };
const purchase = { purchaseDate: "2027-02-28", payee: "Pessoa fictícia" };

function setup() {
  const repository: BillsRepository = {
    createBill: vi.fn(), createBills: vi.fn(), updateBill: vi.fn(), listBills: vi.fn(), payBill: vi.fn(),
  };
  return { repository, service: new BillsService(repository, () => new Date("2027-03-02T02:59:00Z")) };
}

describe("compras sem cartão", () => {
  it.each([
    ["  Pessoa fictícia ", "Pessoa fictícia"],
    [" ", null],
    [null, null],
    ["a".repeat(100), "a".repeat(100)],
  ])("normaliza o destinatário opcional no cadastro e na edição (%s)", async (payee, expected) => {
    const { service, repository } = setup();
    const input = { ...bill, purchase: { purchaseDate: bill.dueDate, payee } };
    const normalized = { ...bill, purchase: { purchaseDate: bill.dueDate, payee: expected } };
    await service.create(owner, { ...input, idempotencyKey: billId });
    expect(repository.createBill).toHaveBeenCalledExactlyOnceWith(owner, { ...normalized, idempotencyKey: billId });
    await service.update(owner, { ...input, billId });
    expect(repository.updateBill).toHaveBeenCalledExactlyOnceWith(owner, { ...normalized, billId });
    expect(repository.payBill).not.toHaveBeenCalled();
  });

  it.each([
    [{ purchaseDate: "2027-02-29" }, "invalid_date"],
    [{ purchaseDate: "2027-03-02" }, "purchase_after_due_date"],
    [{ payee: "a".repeat(101) }, "invalid_bill_payee"],
    [{ payee: "Pessoa\nFictícia" }, "invalid_bill_payee"],
    [{ payee: "Pessoa\u0000" }, "invalid_bill_payee"],
  ] as const)("recusa dados inválidos antes de gravar (%j)", async (change, code) => {
    const { service, repository } = setup();
    const input = { ...bill, purchase: { ...purchase, ...change } };
    await expect(service.create(owner, input)).rejects.toMatchObject({ code });
    await expect(service.update(owner, { ...input, billId })).rejects.toMatchObject({ code });
    expect(repository.createBill).not.toHaveBeenCalled();
    expect(repository.updateBill).not.toHaveBeenCalled();
  });

  it("impede cadastro ou edição em série", async () => {
    const { service, repository } = setup();
    await expect(service.create(owner, { ...bill, purchase, idempotencyKey: billId, repetition: { mode: "count", count: 2 } }))
      .rejects.toMatchObject({ code: "invalid_bill_repetition" });
    await expect(service.update(owner, { ...bill, purchase, billId, applyToFutureSeries: true }))
      .rejects.toMatchObject({ code: "invalid_bill_repetition" });
    expect(repository.createBill).not.toHaveBeenCalled();
    expect(repository.createBills).not.toHaveBeenCalled();
    expect(repository.updateBill).not.toHaveBeenCalled();
  });

  it("aceita vencimento futuro, mas só confirma compras realizadas até hoje em São Paulo", async () => {
    const { service, repository } = setup();
    const input = { ...bill, dueDate: "2027-03-10", purchase: { ...purchase, purchaseDate: "2027-03-02" } };
    await expect(service.create(owner, input)).rejects.toMatchObject({ code: "purchase_date_in_future" });
    await expect(service.update(owner, { ...input, billId })).rejects.toMatchObject({ code: "purchase_date_in_future" });
    await service.create(owner, { ...input, purchase: { ...purchase, purchaseDate: "2027-03-01" } });
    expect(repository.createBill).toHaveBeenCalledTimes(1);
    expect(repository.updateBill).not.toHaveBeenCalled();
  });
});
