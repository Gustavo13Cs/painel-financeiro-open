import "server-only";
import { Pool } from "pg";
import { createDatabase } from "@/server/db/client";
import { getFinanceServices } from "@/server/composition";
import { ensureSheetSources, getSheetsRepository, getSheetSyncService, salarySourceIds } from "@/server/sheets-composition";
import { ensureBankSources, getBankRepository } from "@/server/bank-composition";
import { PgBudgetRepository } from "@/modules/budget/infrastructure/pg-budget-repository";
import { PgMonthSettings } from "@/modules/overview/infrastructure/pg-month-settings";
import { calculateMonthOverview } from "@/modules/overview/domain/month-overview";
import { monthlyCardDetails } from "@/modules/overview/domain/monthly-card-details";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_SHEET_WRITE_CENTS } from "@/modules/sheets/domain/sheet-plan";
import { sheetProjectionBaseline } from "@/modules/sheets/domain/sheet-projection";
import { getCardsWorkspace } from "@/server/cards-composition";
import { getPurchasesRepository } from "@/server/purchases-composition";
import { calculateSpendingReport } from "@/modules/purchases/domain/spending-report";
import { getPlanningBillsRepository } from "@/server/planning-bills-composition";
import { getInstallmentsRepository } from "@/server/installments-composition";
import { personalCardProjections, personalInstallmentCommitments } from "@/modules/overview/domain/personal-card-projection";
import { subscriptionWorkspace } from "@/server/subscriptions-composition";
import { subscriptionPreviewComposition } from "@/server/subscription-projection";
import { projectSubscriptionCommitments } from "@/modules/subscriptions/domain/subscription-projection";
export { normalizeMonthSettingDescription } from "@/modules/overview/infrastructure/pg-month-settings";

let resources: { settings: PgMonthSettings; budget: PgBudgetRepository } | undefined;
function repositories() {
  if (!resources) {
    if (!process.env.DATABASE_URL) throw new Error("Banco de dados não configurado.");
    const database = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }));
    resources = { settings: new PgMonthSettings(database), budget: new PgBudgetRepository(database) };
  }
  return resources;
}
export function getMonthSettingsRepository() { return repositories().settings; }

/** Reads local observations. Only missing planning months trigger the authorized initial import. */
export async function getMonthOverview(context: OwnerContext, selected: string, today: string, initialize = true, includeCardDetails = initialize) {
  const month = parseYearMonth(selected);
  const [manual, bills, registeredCards] = await Promise.all([
    repositories().budget.getMonth(context, month), getFinanceServices().bills.list(context, month, today),
    getCardsWorkspace(context, month, today, initialize),
  ]);
  const sheets = getSheetsRepository();
  const unified = month >= "2027-01";
  // A historical view can show card details without adding them to its manual budget.
  const loadCards = unified || initialize && registeredCards.cards.length > 0;
  const [sheetSources, sources, settings] = await Promise.all([
    unified ? ensureSheetSources(context) : [],
    unified || loadCards && registeredCards.cards.some(card => card.sourceId) ? ensureBankSources(context) : [],
    unified ? repositories().settings.list(context, month) : [],
  ]);
  const sheetSource = sheetSources.find(source => String(source.year) === month.slice(0, 4));
  let cells = sheetSource ? await sheets.listCells(context, sheetSource.id, month) : [];
  let importFailed = false;
  if (initialize && sheetSource && cells.length === 0 && await sheets.getGrant(context)) {
    try { await getSheetSyncService().ensureYear(context, sheetSource.id); }
    catch { importFailed = true; }
    cells = await sheets.listCells(context, sheetSource.id, month);
  }
  const [official, open, purchases, installmentWorkspace, planning] = await Promise.all([
    unified ? Promise.all(sources.map(source => getBankRepository().listStatements(context, source.id, month))) : [],
    Promise.all(sources.map(source => getBankRepository().listOpenPreviews(context, source.id, month))),
    loadCards ? getPurchasesRepository(context).then(repo => repo.workspace(context, month)) : null,
    loadCards ? getInstallmentsRepository(context).then(repo => repo.workspace(context, month, today)) : null,
    unified ? getPlanningBillsRepository(context) : null,
  ]);
  const statements = official.flat(), previews = open.flat();
  const spendingWorkspace = unified ? purchases : null;
  const origins = planning ? await planning.listOrigins(context, month) : [];
  const billPlanLinks = (spendingWorkspace?.directExpenses ?? []).map(detail => ({
    billId: detail.billId, planKey: detail.planKey ?? origins.find(origin => origin.billId === detail.billId)?.planKey ?? null,
    linkedToInvoice: detail.linkedToInvoice,
  }));
  for (const origin of origins) {
    if (!billPlanLinks.some(detail => detail.billId === origin.billId)) billPlanLinks.push({ ...origin,
      linkedToInvoice: registeredCards.linkedBillIds.includes(origin.billId) });
  }
  const bankPurchases = purchases?.bankPurchases ?? purchases?.purchases ?? [];
  const subscription = loadCards ? await subscriptionWorkspace(context, bankPurchases, month) : null;
  const effectivePurchases = subscription?.purchases ?? bankPurchases;
  const personal = personalCardProjections({ month, registry: registeredCards, sources, previews, statements,
    purchases: effectivePurchases, installments: installmentWorkspace, today });
  const commitments = personalInstallmentCommitments(installmentWorkspace, effectivePurchases, registeredCards, month);
  const subscriptionProjection = projectSubscriptionCommitments({ occurrences: subscription?.occurrences ?? [], projections: personal, installments: commitments,
    composition: subscriptionPreviewComposition(month, registeredCards.cards, previews, effectivePurchases,
      { installments: installmentWorkspace, today }) });
  const overview = calculateMonthOverview({ month, cells: cells.map(cell => ({ ...cell, amountCents: sheetProjectionBaseline(cell) })), sources, settings: settings.filter(setting => setting.active),
    registeredCards, billPlanLinks, personalCardProjections: subscriptionProjection.projections,
    installmentCommitments: subscriptionProjection.commitments,
    manualIncomeCents: manual.incomeCents, manualBills: bills,
    statements, previews,
  });
  if (importFailed) overview.notices.push("Não foi possível carregar os meses da planilha agora. Os dados já salvos foram preservados; confira Integrações.");
  if (unified && subscriptionProjection.notices.length) {
    overview.notices.push(...subscriptionProjection.notices);
    overview.summary.coverage = "incomplete";
    overview.cardExportEligible = false;
  }
  if (unified && personal.some(row => (row.forecastThirdPartyCents ?? 0n) > 0n)) overview.notices.push("A projeção das próximas parcelas mantém a parte de terceiros do plano conferido. Essa previsão não altera as compras originais nem comprova recebimento.");
  if (planning && await planning.needsReview(context, month)) {
    overview.notices.push("Uma previsão da planilha mudou após a conta ser confirmada ou receber pagamento, ou deixou de ter valor. O registro local foi preservado; confira a conta e o planejamento.");
    overview.summary.coverage = "incomplete";
  }
  const spendingReport = spendingWorkspace ? calculateSpendingReport({ month, cells, workspace: spendingWorkspace, invoiceTotals: spendingWorkspace.invoiceTotals }) : null;
  const salaryCell = cells.find(cell => cell.key === "salario" && cell.kind === "income");
  const salary = salaryCell && { ...salaryCell, sourceIds: salarySourceIds(sheetSources, month) };
  return { ...overview, salary, settings, bills: !unified ? bills : bills.filter(bill => !registeredCards.linkedBillIds.includes(bill.id)), cardsWorkspace: registeredCards, spendingReport, billPlanLinks,
    monthlyCardDetails: includeCardDetails ? monthlyCardDetails({ month, sources, previews, cards: registeredCards.cards, invoices: registeredCards.invoices,
      purchases: purchases?.purchases ?? [], subscriptions: subscription?.occurrences ?? [], installments: installmentWorkspace,
      commitments: subscriptionProjection.commitments }) : [],
    subscriptionOccurrences: subscription?.occurrences ?? [] };
}

export type SyncOverviewResult = {
  written: number;
  unchanged: number;
  deferred: { month: string; key: string; reason: "missing-month" | "missing-cell" | "readonly" | "conflict" | "pending" | "coverage" }[];
};

/** Absolute writes: repeats cannot add the same invoice twice. Conflicts stay in Sheets review. */
export async function syncOverviewToSheets(context: OwnerContext, sourceId: string, today: string, onlyMonth?: string): Promise<SyncOverviewResult> {
  const result: SyncOverviewResult = { written: 0, unchanged: 0, deferred: [] };
  const selected = onlyMonth === undefined ? undefined : parseYearMonth(onlyMonth);
  const repo = getSheetsRepository();
  const source = await repo.getSource(context, sourceId);
  if (!source) throw new DomainError("sheet_source_missing", "Configure a fonte autorizada antes de enviar os ajustes à planilha.");
  if (source.year < 2027) return result;
  if (selected !== undefined && !selected.startsWith(`${source.year}-`)) {
    throw new DomainError("sheet_month_mismatch", "Escolha um mês do ano desta planilha.");
  }
  if (!await repo.getGrant(context)) throw new DomainError("sheets_reauthorization_required", "Conecte o Google para enviar os ajustes à planilha.");
  const cells = await repo.listCells(context, sourceId);
  const months = selected === undefined ? [...new Set(cells.map(cell => cell.month))] : [selected];
  if (months.length === 0) {
    for (let number = 1; number <= 12; number++) result.deferred.push({ month: `${source.year}-${String(number).padStart(2, "0")}`, key: "*", reason: "missing-month" });
  }
  for (const month of months) {
    if (!cells.some(cell => cell.month === month)) {
      result.deferred.push({ month, key: "*", reason: "missing-month" });
      continue;
    }
    const overview = await getMonthOverview(context, month, today, false);
    const targets = new Map(overview.settings.filter(setting => setting.active && setting.key !== "other-cards")
      .map(setting => [setting.key, setting.amountCents]));
    if (!targets.has("cartao")) {
      if (overview.cardExportEligible === true) targets.set("cartao", overview.cardTotalCents);
      else if (overview.settings.some(setting => setting.active && setting.key === "other-cards")
        || overview.cardRows.length > 0 || overview.cardBasis === "installment-forecast"
        || overview.cardBasis === "apis-and-other-cards" || overview.cardBasis === "registered-cards") {
        result.deferred.push({ month, key: "cartao", reason: "coverage" });
      }
    }
    for (const [key, amountCents] of targets) {
      if (amountCents < 0n || amountCents > MAX_SHEET_WRITE_CENTS) {
        throw new DomainError("sheet_projection_out_of_range", "O total da integração não cabe nesta célula de planejamento. Confira os créditos e a precisão em Faturas.");
      }
      const cell = (await repo.listCells(context, sourceId, month)).find(entry => entry.key === key);
      if (!cell) { result.deferred.push({ month, key, reason: "missing-cell" }); continue; }
      if (cell.state !== "synced") { result.deferred.push({ month, key, reason: cell.state }); continue; }
      if (!cell.writable) { result.deferred.push({ month, key, reason: "readonly" }); continue; }
      const expectedSetting = overview.settings.find(setting => setting.key === key);
      const derivedCard = key === "cartao" && expectedSetting?.active !== true;
      const unchanged = cell.amountCents === amountCents;
      const clearManualReceipt = !derivedCard && (cell.projectionBaselineCents != null || cell.projectionWrittenCents != null);
      if (unchanged && !clearManualReceipt) { result.unchanged += 1; continue; }
      await getSheetSyncService().edit(context, { sourceId, month, key, amountCents, revision: cell.revision,
        ...(derivedCard ? { projectionBaselineCents: sheetProjectionBaseline(cell) } : {}),
      }, async () => {
        const latest = await getMonthOverview(context, month, today, false);
        const currentSetting = latest.settings.find(setting => setting.key === key);
        if (currentSetting?.revision !== expectedSetting?.revision || currentSetting?.active !== expectedSetting?.active) return false;
        if (currentSetting?.active) return currentSetting.amountCents === amountCents;
        return key === "cartao" && latest.cardExportEligible === true && latest.cardTotalCents === amountCents;
      });
      if (unchanged) result.unchanged += 1;
      else result.written += 1;
    }
  }
  // Local overrides may have just changed a Sheet cell. Refresh its derived
  // forecast after the edit lease ends, before returning the updated month.
  await (await getPlanningBillsRepository(context)).sync(context, sourceId);
  return result;
}
