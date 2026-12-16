import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardInvoiceView } from "@/modules/cards/application/cards-repository";
import type { ProjectionBill, ProjectionSettlement } from "@/modules/overview/infrastructure/pg-payment-projection";
import type { OwnerContext } from "@/shared/auth/owner-context";

const mocks = vi.hoisted(() => ({ pool: vi.fn(), database: vi.fn(), directQuery: vi.fn(), overview: vi.fn(), read: vi.fn(), save: vi.fn(), syncSheets: vi.fn() }));
vi.mock("pg", () => ({ Pool: class { constructor(options: unknown) { mocks.pool(options); } } }));
vi.mock("@/server/db/client", () => ({ createDatabase: mocks.database }));
vi.mock("@/server/overview-composition", () => ({ getMonthOverview: mocks.overview, syncOverviewToSheets: mocks.syncSheets }));
vi.mock("@/modules/overview/infrastructure/pg-payment-projection", () => ({
  PgPaymentProjection: class { read = mocks.read; save = mocks.save; },
}));

type Overview = Awaited<ReturnType<typeof import("@/server/overview-composition").getMonthOverview>>;
const owner: OwnerContext = { ownerId: "payment-projection-owner-fixture" };
const today = "2026-12-07";
const currentId = "00000000-0000-4000-8000-000000000021";
const priorId = "00000000-0000-4000-8000-000000000022";
const bases = new Map<string, Overview>();
let composition: typeof import("@/server/payment-projection-composition");

function overview(month: string, cardCents = 25_233n, expenseCents = cardCents, changes: Partial<Overview> = {}): Overview {
  return { month, unified: true, plannedRows: [], cardRows: [], cardTotalCents: cardCents, cardNeedsReview: false,
    cardBasis: "personal-card-forecast", cardExportEligible: false, notices: [],
    summary: { incomeCents: 150_000n, projectedExpenseCents: expenseCents, projectedSurplusCents: 150_000n - expenseCents, coverage: "incomplete" },
    salary: undefined, settings: [], bills: [], billPlanLinks: [], spendingReport: null, subscriptionOccurrences: [], monthlyCardDetails: [],
    cardsWorkspace: { cards: [], invoices: [], bills: [], officialCandidates: [], linkedBillIds: [], notices: [], coverage: { confirmed: false, cardIds: [], revision: 0 } },
    ...changes };
}

function bill(changes: Partial<ProjectionBill> = {}): ProjectionBill {
  return { id: currentId, description: "Parcela fictícia", categoryId: "outros", dueDate: "2027-02-08",
    amountCents: 1_700n, payments: [], basis: "bill-basis-fixture", ...changes };
}

function settlement(changes: Partial<ProjectionSettlement> = {}): ProjectionSettlement {
  return { key: `bill:${priorId}`, kind: "bill", billId: priorId, originMonth: "2027-01", scheduledMonth: "2027-02", revision: 2, ...changes };
}

function invoice(changes: Partial<CardInvoiceView> = {}): CardInvoiceView {
  return { id: "invoice-fixture", cardId: "card-fixture", cardName: "Cartão fictício", month: "2027-01", amountCents: 60_000n,
    apiAmountCents: 60_000n, manualAmountCents: null, dueDate: "2027-01-15", closingDate: "2027-01-08", apiBillId: "bank-bill-fixture", revision: 1,
    paidCents: 60_000n, remainingCents: 0n, overpaidCents: 0n, paymentStatus: "paid", overdue: false, current: true, needsReview: false,
    linkedBillId: null, lastPaidOn: "2027-02-10", ...changes };
}

function registered(month: string, invoices: CardInvoiceView[], cardCents = 25_233n) {
  const base = overview(month, cardCents, cardCents, { cardBasis: "registered-cards" });
  base.cardsWorkspace.invoices = invoices;
  return base;
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgresql://fixture:fixture@invalid.test/never-connected");
  bases.clear();
  mocks.database.mockReturnValue({ execute: mocks.directQuery, transaction: mocks.directQuery });
  mocks.overview.mockImplementation(async (_owner: OwnerContext, month: string) => bases.get(month) ?? overview(month));
  mocks.read.mockResolvedValue({ bills: [], settlements: [] });
  composition = await import("@/server/payment-projection-composition");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("composição da simulação de pagamentos", () => {
  it("exibe a fatura adiada antes do vencimento e não a repete se já estiver entre as vencidas", async () => {
    const unpaid = invoice({ paymentStatus: "partial", remainingCents: 48_000n, paidCents: 12_000n });
    bases.set("2027-01", registered("2027-01", [unpaid]));
    mocks.read.mockResolvedValue({ bills: [], settlements: [
      settlement({ key: "cards:2027-01", billId: null, kind: "cards" }),
    ] });
    for (const current of [[], [unpaid]]) {
      const result = await composition.getPaymentProjection(owner, "2027-02", today, registered("2027-02", current));
      expect(result.invoices).toEqual([unpaid]);
      expect(result.carriedInCents).toBe(25_233n);
    }
  });
  it("mantém a fatura adiada e as compras no mês da quitação sem trazer a fatura já paga na origem", async () => {
    const paid = invoice();
    const january = registered("2027-01", [paid, invoice({ id: "other", cardId: "other-card", lastPaidOn: "2027-01-10" })]);
    january.monthlyCardDetails.push({ key: "invoice:" + paid.id, invoiceId: paid.id, cardId: paid.cardId,
      cardName: paid.cardName, items: [], forecastCents: null, previewCents: null, needsReview: false });
    bases.set("2027-01", january);
    mocks.read.mockResolvedValue({ bills: [], settlements: [
      settlement({ key: "cards:2027-01", billId: null, kind: "cards" }),
    ] });
    const result = await composition.getPaymentProjection(owner, "2027-02", "2027-02-10", overview("2027-02"));
    expect(result.invoices).toEqual([paid]);
    expect(result.monthlyCardDetails).toEqual(january.monthlyCardDetails);
    expect(result.carriedInCents).toBe(25_233n);
  });
  it("consulta futura mantém somente compromissos do mês por padrão, sem quitar contas antigas nem sincronizar planilha", async () => {
    bases.set("2027-02", overview("2027-02", 25_233n, 31_233n));
    mocks.read.mockResolvedValue({ bills: [bill(), bill({ id: priorId, dueDate: "2027-01-08" })], settlements: [] });
    const result = await composition.getPaymentProjection(owner, "2027-02", today);
    expect(result).toMatchObject({ scheduledOutflowCents: 31_233n, projectedSurplusCents: 118_767n, carriedInCents: 0n });
    expect(result.bills.map(row => row.id)).toEqual([currentId]);
    expect(result.items.map(row => row.key)).toEqual([`bill:${currentId}`, "cards:2027-02"]);
    expect(result.bills[0]).toMatchObject({ paidCents: 0n, remainingCents: 1_700n, paymentStatus: "unpaid" });
    expect(mocks.overview).toHaveBeenCalledExactlyOnceWith(owner, "2027-02", today, false);
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith(owner, "2027-02");
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.directQuery).not.toHaveBeenCalled();
    expect(mocks.syncSheets).not.toHaveBeenCalled();
  });

  it("soma uma parcela antiga adiada à nova parcela e usa o total pessoal dos cartões fornecido pelo orçamento", async () => {
    bases.set("2027-02", overview("2027-02", 25_233n, 31_233n));
    mocks.read.mockResolvedValue({ bills: [bill({ id: priorId, dueDate: "2027-01-08" }), bill()], settlements: [settlement()] });
    const result = await composition.getPaymentProjection(owner, "2027-02", today);
    expect(result).toMatchObject({ currentExpenseCents: 31_233n, carriedInCents: 1_700n, scheduledOutflowCents: 32_933n });
    expect(result.items.find(row => row.kind === "cards")).toMatchObject({ amountCents: 25_233n, projectedMonthCents: 25_233n });
    expect(result.bills.map(row => [row.id, row.budgetMonth])).toEqual([[priorId, "2027-01"], [currentId, "2027-02"]]);
    expect(result.billBases.get(priorId)).toBe("bill-basis-fixture");
    expect(mocks.overview).toHaveBeenCalledTimes(1);
  });

  it("preserva a data e o destinatário da compra mesmo quando só aparece pelo adiamento", async () => {
    const purchase = { purchaseDate: "2026-12-21", payee: "Loja fictícia" };
    mocks.read.mockResolvedValue({ bills: [
      bill({ id: priorId, dueDate: "2027-01-08", purchase }),
      bill({ purchase: { purchaseDate: "2027-01-09", payee: null } }),
    ], settlements: [settlement()] });
    const result = await composition.getPaymentProjection(owner, "2027-02", today);
    expect(result.bills.map(row => row.purchase)).toEqual([purchase, { purchaseDate: "2027-01-09", payee: null }]);
  });

  it("carrega apenas o restante da conta parcialmente paga e passa a base dos pagamentos para a gravação protegida", async () => {
    const prior = bill({ id: priorId, dueDate: "2027-01-08", payments: [{ amountCents: 500n, paidOn: "2027-01-12" }], basis: "partial-payment-basis-fixture" });
    mocks.read.mockResolvedValue({ bills: [prior], settlements: [settlement()] });
    const result = await composition.getPaymentProjection(owner, "2027-02", today);
    expect(result).toMatchObject({ carriedInCents: 1_200n, scheduledOutflowCents: 26_433n });
    expect(result.bills[0]).toMatchObject({ paidCents: 500n, remainingCents: 1_200n, dueDate: "2027-01-08", budgetMonth: "2027-01" });
    await composition.saveProjectionSettlement(owner, { key: `bill:${priorId}`, month: "2027-02", consideredPaid: false,
      revision: 2, fingerprint: result.fingerprint }, today);
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(owner, { key: `bill:${priorId}`, kind: "bill", billId: priorId,
      originMonth: "2027-01", scheduledMonth: "2027-03", revision: 2, expectedBillBasis: "partial-payment-basis-fixture" });
    expect(mocks.syncSheets).not.toHaveBeenCalled();
    expect(prior.payments).toEqual([{ amountCents: 500n, paidOn: "2027-01-12" }]);
  });

  it("desmarcar agenda o mês seguinte inclusive na virada do ano, e marcar restaura o mês consultado", async () => {
    bases.set("2027-12", overview("2027-12", 0n, 1_700n));
    mocks.read.mockResolvedValue({ bills: [bill({ dueDate: "2027-12-08" })], settlements: [] });
    let result = await composition.getPaymentProjection(owner, "2027-12", today);
    await composition.saveProjectionSettlement(owner, { key: `bill:${currentId}`, month: "2027-12", consideredPaid: false,
      revision: 0, fingerprint: result.fingerprint }, today);
    expect(mocks.save).toHaveBeenLastCalledWith(owner, expect.objectContaining({ originMonth: "2027-12", scheduledMonth: "2028-01", revision: 0 }));
    mocks.read.mockResolvedValue({ bills: [bill({ dueDate: "2027-12-08" })], settlements: [settlement({ key: `bill:${currentId}`, billId: currentId,
      originMonth: "2027-12", scheduledMonth: "2028-01", revision: 1 })] });
    result = await composition.getPaymentProjection(owner, "2027-12", today);
    expect(result.scheduledOutflowCents).toBe(0n);
    await composition.saveProjectionSettlement(owner, { key: `bill:${currentId}`, month: "2027-12", consideredPaid: true,
      revision: 1, fingerprint: result.fingerprint }, today);
    expect(mocks.save).toHaveBeenLastCalledWith(owner, expect.objectContaining({ originMonth: "2027-12", scheduledMonth: "2027-12", revision: 1 }));
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });

  it("recusa hash, revisão ou identidade antigos e também invalida a escolha quando surge novo pagamento", async () => {
    mocks.read.mockResolvedValue({ bills: [bill()], settlements: [] });
    const projection = await composition.getPaymentProjection(owner, "2027-02", today);
    const command = { key: `bill:${currentId}`, month: "2027-02", consideredPaid: false, revision: 0, fingerprint: projection.fingerprint };
    for (const changes of [{ fingerprint: "stale-fixture" }, { revision: 1 }, { key: "bill:foreign-fixture" }]) {
      await expect(composition.saveProjectionSettlement(owner, { ...command, ...changes }, today))
        .rejects.toMatchObject({ code: "stale_payment_projection" });
    }
    mocks.read.mockResolvedValue({ bills: [bill({ payments: [{ amountCents: 500n, paidOn: "2027-02-03" }], basis: "changed-payment-basis" })], settlements: [] });
    await expect(composition.saveProjectionSettlement(owner, command, today)).rejects.toMatchObject({ code: "stale_payment_projection" });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("quitação integral dos cartões em fevereiro prevalece sobre adiamento para março e movimenta só o agregado pessoal", async () => {
    const paidInvoices = [invoice(), invoice({ id: "second-invoice", cardId: "second-card", amountCents: 30_000n, paidCents: 30_000n, lastPaidOn: "2027-02-20" })];
    bases.set("2027-01", registered("2027-01", paidInvoices));
    bases.set("2027-02", overview("2027-02", 5_000n));
    bases.set("2027-03", overview("2027-03", 5_000n));
    mocks.read.mockResolvedValue({ bills: [], settlements: [settlement({ key: "cards:2027-01", kind: "cards", billId: null, scheduledMonth: "2027-03" })] });
    const february = await composition.getPaymentProjection(owner, "2027-02", "2027-03-01");
    expect(february.invoices).toEqual(paidInvoices);
    expect(february).toMatchObject({ carriedInCents: 25_233n, scheduledOutflowCents: 30_233n });
    expect(february.items.find(row => row.key === "cards:2027-01")).toMatchObject({ amountCents: 25_233n,
      payments: [{ amountCents: 25_233n, paidOn: "2027-02-20" }], projectedMonthCents: 25_233n, canDefer: false });
    const march = await composition.getPaymentProjection(owner, "2027-03", "2027-03-01");
    expect(march).toMatchObject({ carriedInCents: 0n, scheduledOutflowCents: 5_000n });
    expect(march.items.some(row => row.key === "cards:2027-01")).toBe(false);
    expect(mocks.overview).toHaveBeenCalledWith(owner, "2027-01", "2027-03-01", false);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("restaurar um adiamento ao mês original preserva a quitação real posterior dos cartões", async () => {
    bases.set("2027-01", registered("2027-01", [invoice({ lastPaidOn: "2027-02-18" })]));
    bases.set("2027-02", overview("2027-02", 5_000n));
    bases.set("2027-03", overview("2027-03", 5_000n));
    mocks.read.mockResolvedValue({ bills: [], settlements: [settlement({ key: "cards:2027-01", kind: "cards", billId: null,
      scheduledMonth: "2027-01", revision: 3 })] });
    const february = await composition.getPaymentProjection(owner, "2027-02", "2027-03-01");
    expect(february).toMatchObject({ carriedInCents: 25_233n, scheduledOutflowCents: 30_233n });
    expect(february.items.find(row => row.key === "cards:2027-01")).toMatchObject({ revision: 3, canDefer: false,
      projectedMonthCents: 25_233n, payments: [{ amountCents: 25_233n, paidOn: "2027-02-18" }] });
    const march = await composition.getPaymentProjection(owner, "2027-03", "2027-03-01");
    expect(march).toMatchObject({ carriedInCents: 0n, scheduledOutflowCents: 5_000n });
    expect(march.items.some(row => row.key === "cards:2027-01")).toBe(false);
    expect(mocks.overview).toHaveBeenCalledWith(owner, "2027-01", "2027-03-01", false);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.syncSheets).not.toHaveBeenCalled();
  });

  it("pagamento bruto parcial, fatura incompleta ou outra base não comprovam a quitação do agregado pessoal", async () => {
    const invalidProofs = [
      registered("2027-01", [invoice({ paidCents: 30_000n, remainingCents: 30_000n, paymentStatus: "partial" })]),
      registered("2027-01", [invoice({ current: false })]),
      registered("2027-01", [invoice({ needsReview: true })]),
      registered("2027-01", [invoice({ lastPaidOn: null })]),
      registered("2027-01", [invoice({ lastPaidOn: undefined })]),
      registered("2027-01", []),
      { ...registered("2027-01", [invoice()]), cardBasis: "personal-card-forecast" as const },
    ];
    mocks.read.mockResolvedValue({ bills: [], settlements: [settlement({ key: "cards:2027-01", kind: "cards", billId: null, scheduledMonth: "2027-03" })] });
    bases.set("2027-03", overview("2027-03", 5_000n));
    for (const base of invalidProofs) {
      bases.set("2027-01", base);
      const result = await composition.getPaymentProjection(owner, "2027-03", "2027-03-01");
      expect(result).toMatchObject({ carriedInCents: 25_233n, scheduledOutflowCents: 30_233n });
      expect(result.items.find(row => row.key === "cards:2027-01")).toMatchObject({ remainingActualCents: 25_233n, canDefer: true, payments: [] });
    }
  });

  it("reusa o orçamento já lido e só considera faturas da competência original para bloquear novo adiamento após quitação", async () => {
    const current = registered("2027-01", [invoice({ lastPaidOn: "2027-01-12" }), invoice({ id: "later-invoice", month: "2027-02", paidCents: 0n, lastPaidOn: null })]);
    bases.set("2027-01", current);
    mocks.read.mockResolvedValue({ bills: [], settlements: [settlement({ key: "cards:2027-01", kind: "cards", billId: null, scheduledMonth: "2027-03" })] });
    const result = await composition.getPaymentProjection(owner, "2027-01", today, current);
    expect(mocks.overview).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({ key: "cards:2027-01", paidInOriginCents: 25_233n, scheduledMonth: "2027-01", canDefer: false });
    await expect(composition.saveProjectionSettlement(owner, { key: "cards:2027-01", month: "2027-01", consideredPaid: false,
      revision: 2, fingerprint: result.fingerprint }, today)).rejects.toMatchObject({ code: "stale_payment_projection" });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("expõe contas vencidas em aberto de 2026 e de meses passados de 2027 sem duplicar adiamentos", async () => {
    const overdue2026 = {
      id: "00000000-0000-4000-8000-000000000091",
      description: "Energia dezembro 2026",
      categoryId: "moradia",
      amountCents: 18_000n,
      paidCents: 3_000n,
      remainingCents: 15_000n,
      dueDate: "2026-12-10",
      budgetMonth: "2026-12",
      paymentStatus: "partial" as const,
      overdue: true,
    };
    const overdueJan = {
      id: "00000000-0000-4000-8000-000000000092",
      description: "Internet janeiro 2027",
      categoryId: "moradia",
      amountCents: 9_900n,
      paidCents: 0n,
      remainingCents: 9_900n,
      dueDate: "2027-01-10",
      budgetMonth: "2027-01",
      paymentStatus: "unpaid" as const,
      overdue: true,
    };
    const deferredJan = {
      ...overdueJan,
      id: priorId,
      description: "Conta já adiada",
    };
    const febOverview = overview("2027-02", 10_000n, 10_000n, {
      bills: [overdueJan, overdue2026, deferredJan],
    });
    mocks.read.mockResolvedValue({
      bills: [bill({ id: priorId, dueDate: "2027-01-10", amountCents: 9_900n })],
      settlements: [settlement({ scheduledMonth: "2027-02" })],
    });
    const result = await composition.getPaymentProjection(owner, "2027-02", "2027-02-15", febOverview);
    expect(result.overduePriorBills.map(row => row.id)).toEqual([overdue2026.id, overdueJan.id]);
    expect(result.bills.map(row => row.id)).toEqual([priorId]);
    expect(result.notices).toContain(
      "Há contas vencidas de meses anteriores ainda em aberto; elas permanecem visíveis para pagamento sem alterar a competência original.",
    );
  });
});
