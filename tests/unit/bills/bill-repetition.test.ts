import { describe, expect, it, vi } from "vitest";
import { billRepetitionDates, deriveBillSeriesKey, findFutureSeriesKeys } from "@/modules/bills/domain/bill-repetition";
import { BillsService } from "@/modules/bills/application/bills-service";
import type { BillsRepository } from "@/modules/bills/application/bills-repository";

describe("repetição mensal finita de contas", () => {
  it("inclui o primeiro vencimento e recupera o dia original depois de um mês curto", () => {
    expect(billRepetitionDates("2027-01-31", { mode: "count", count: 3 })).toEqual([
      "2027-01-31", "2027-02-28", "2027-03-31",
    ]);
  });

  it("usa fevereiro bissexto e inclui o mês final", () => {
    expect(billRepetitionDates("2028-01-31", { mode: "until", untilMonth: "2028-03" })).toEqual([
      "2028-01-31", "2028-02-29", "2028-03-31",
    ]);
  });

  it("preserva o dia civil na virada do ano e em anos inferiores a 100", () => {
    expect(billRepetitionDates("0099-12-30", { mode: "count", count: 3 })).toEqual([
      "0099-12-30", "0100-01-30", "0100-02-28",
    ]);
  });

  it("aceita uma única ocorrência e no máximo sessenta meses", () => {
    expect(billRepetitionDates("2027-02-10", { mode: "until", untilMonth: "2027-02" })).toEqual(["2027-02-10"]);
    expect(billRepetitionDates("2027-01-31", { mode: "count", count: 60 })).toHaveLength(60);
  });

  it.each([0, -1, 1.5, 61, NaN])("recusa quantidade inválida %s", count => {
    expect(() => billRepetitionDates("2027-01-10", { mode: "count", count })).toThrow(
      expect.objectContaining({ code: "invalid_bill_repetition" }),
    );
  });

  it.each(["2026-12", "2032-01", "2027-13", "0000-01"])("recusa mês final inválido %s", untilMonth => {
    expect(() => billRepetitionDates("2027-01-10", { mode: "until", untilMonth })).toThrow();
  });

  it("recusa uma agenda que ultrapasse o ano 9999", () => {
    expect(() => billRepetitionDates("9999-12-31", { mode: "count", count: 2 })).toThrow(
      expect.objectContaining({ code: "invalid_bill_repetition" }),
    );
  });
});

describe("cadastro de contas mensais", () => {
  const owner = { ownerId: "proprietario-ficticio" };
  const input = { description: "Compromisso fictício", categoryId: "outros", amountCents: 12_345n,
    dueDate: "2027-01-31", idempotencyKey: "00000000-0000-4000-8000-000000000001" };
  const repository = (): BillsRepository => ({ createBill: vi.fn(), createBills: vi.fn(), listBills: vi.fn(), payBill: vi.fn() });

  it("envia a série inteira para uma gravação atômica, sem dividir o valor", async () => {
    const persistence = repository();
    await new BillsService(persistence).create(owner, { ...input, repetition: { mode: "count", count: 3 } });
    expect(persistence.createBill).not.toHaveBeenCalled();
    expect(persistence.createBills).toHaveBeenCalledExactlyOnceWith(owner, [
      { ...input, description: "Compromisso fictício · parcela 1/3" },
      { ...input, description: "Compromisso fictício · parcela 2/3", dueDate: "2027-02-28", idempotencyKey: expect.any(String) },
      { ...input, description: "Compromisso fictício · parcela 3/3", dueDate: "2027-03-31", idempotencyKey: expect.any(String) },
    ]);
  });

  it("mantém chaves estáveis no reenvio e normaliza a chave raiz", async () => {
    const persistence = repository();
    const service = new BillsService(persistence);
    const key = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    await service.create(owner, { ...input, idempotencyKey: key, repetition: { mode: "count", count: 3 } });
    await service.create(owner, { ...input, idempotencyKey: key.toLowerCase(), repetition: { mode: "until", untilMonth: "2027-03" } });
    const calls = vi.mocked(persistence.createBills).mock.calls;
    expect(calls[0]).toEqual(calls[1]);
    const keys = calls[0]![1].map(bill => bill.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toBe(key.toLowerCase());
    expect(keys.every(key => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(key!))).toBe(true);
  });

  it("preserva o contrato do cadastro único", async () => {
    const persistence = repository();
    await new BillsService(persistence).create(owner, input);
    expect(persistence.createBill).toHaveBeenCalledExactlyOnceWith(owner, input);
    expect(persistence.createBills).not.toHaveBeenCalled();
  });

  it("exige chave da operação para repetir e valida a agenda antes de escrever", async () => {
    const persistence = repository();
    const service = new BillsService(persistence);
    await expect(service.create(owner, { ...input, idempotencyKey: undefined, repetition: { mode: "count", count: 3 } }))
      .rejects.toMatchObject({ code: "invalid_bill_key" });
    await expect(service.create(owner, { ...input, repetition: { mode: "count", count: 61 } }))
      .rejects.toMatchObject({ code: "invalid_bill_repetition" });
    expect(persistence.createBill).not.toHaveBeenCalled();
    expect(persistence.createBills).not.toHaveBeenCalled();
  });

  it("não corta uma descrição longa para caber na identificação das parcelas", async () => {
    const persistence = repository();
    await expect(new BillsService(persistence).create(owner, { ...input, description: "x".repeat(160), repetition: { mode: "count", count: 3 } }))
      .rejects.toMatchObject({ code: "invalid_description" });
    expect(persistence.createBills).not.toHaveBeenCalled();
  });

  it("localiza ocorrências futuras somente pela identidade criptográfica da operação e não por texto", () => {
    const root = "00000000-0000-4000-8000-000000000099";
    const series = [0, 1, 2, 3].map(index => deriveBillSeriesKey(root, index));
    const unrelated = "11111111-1111-4111-8111-111111111111";
    expect(findFutureSeriesKeys([...series, unrelated], series[1]!)).toEqual([series[2], series[3]]);
    expect(findFutureSeriesKeys([...series, unrelated], unrelated)).toEqual([]);
  });

  it("localiza a raiz mesmo quando a ocorrência atual aparece primeiro na consulta", () => {
    const root = "00000000-0000-4000-8000-000000000099";
    const series = [0, 1, 2, 3].map(index => deriveBillSeriesKey(root, index));
    expect(findFutureSeriesKeys([series[1]!, series[3]!, series[0]!, series[2]!], series[1]!))
      .toEqual([series[2], series[3]]);
  });

  it("preserva ocorrências posteriores quando há lacunas na série", () => {
    const root = "00000000-0000-4000-8000-000000000099";
    const series = [0, 1, 2, 3, 4].map(index => deriveBillSeriesKey(root, index));
    expect(findFutureSeriesKeys([series[1]!, series[4]!, series[0]!, series[3]!], series[1]!))
      .toEqual([series[3], series[4]]);
  });

  it("aceita vínculo com linha da planilha desde 2027 e valida edição e exclusão", async () => {
    const updateBill = vi.fn();
    const deleteBill = vi.fn();
    const persistence: BillsRepository = { ...repository(), updateBill, deleteBill };
    const service = new BillsService(persistence);

    await expect(service.create(owner, { ...input, dueDate: "2026-12-10", planKey: "doacoes" }))
      .rejects.toMatchObject({ code: "invalid_plan_key" });
    await service.create(owner, { ...input, planKey: "doacoes" });
    expect(persistence.createBill).toHaveBeenLastCalledWith(owner, expect.objectContaining({ planKey: "doacoes" }));

    await service.update(owner, {
      billId: "00000000-0000-4000-8000-000000000010",
      description: "Doações ajustadas",
      categoryId: "outros",
      amountCents: 25_000n,
      dueDate: "2027-01-15",
      planKey: "doacoes",
      applyToFutureSeries: true,
    });
    expect(updateBill).toHaveBeenCalledExactlyOnceWith(owner, {
      billId: "00000000-0000-4000-8000-000000000010",
      description: "Doações ajustadas",
      categoryId: "outros",
      amountCents: 25_000n,
      dueDate: "2027-01-15",
      planKey: "doacoes",
      applyToFutureSeries: true,
    });

    await service.delete(owner, { billId: "00000000-0000-4000-8000-000000000010", applyToFutureSeries: true });
    expect(deleteBill).toHaveBeenCalledExactlyOnceWith(owner, {
      billId: "00000000-0000-4000-8000-000000000010",
      applyToFutureSeries: true,
    });
  });
});
