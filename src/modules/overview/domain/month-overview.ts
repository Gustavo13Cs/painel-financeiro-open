import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";
import type { PersonalCardProjection } from "./personal-card-projection";

type Institution = "nubank" | "mercado-pago";
type SheetCell = {
  month: string; key: string; label: string; kind: "income" | "expense";
  categoryId: string; amountCents: bigint; state: "synced" | "pending" | "conflict";
};
type ManualBill = {
  id: string; description: string; categoryId: string; amountCents: bigint;
  dueDate: string; paidCents: bigint;
};
type Statement = {
  sourceId: string; accountId: string; billId: string; accountLabel: string;
  totalCents: bigint; currency: string; dueDate: string; closingDate: string | null; observedVersion: number;
};
type Preview = {
  sourceId: string; accountId: string; accountLabel: string; totalCents: bigint;
  periodKey: string; observedVersion: number; resolvedBillId: string | null; expectedClosingDate: string | null;
  originalTotalCents?: bigint;
  check?: { current: boolean; active?: boolean; totalCents: bigint; checkedOn: string };
};
type Source = {
  id: string; institution: Institution; lastSuccessfulSync: Date | null;
  lastError: string | null; lastCompletedVersion: number;
};

export type RegisteredCardProjectionInput = {
  cards: readonly { id: string; name: string; sourceId: string | null; accountId: string | null }[];
  invoices: readonly {
    id: string; cardId: string; month: string; amountCents: bigint;
    apiAmountCents: bigint | null; manualAmountCents: bigint | null; dueDate: string; apiBillId: string | null;
    paidCents: bigint; overpaidCents: bigint; current: boolean; needsReview: boolean; linkedBillId: string | null;
  }[];
  coverage: { confirmed: boolean; cardIds: readonly string[] };
  linkedBillIds: readonly string[];
};

export type MonthOverviewInput = {
  month: string;
  cells: readonly SheetCell[];
  manualIncomeCents: bigint;
  /** Only independently created expenses: the caller must not include imported copies of Sheet rows. */
  manualBills: readonly ManualBill[];
  statements: readonly Statement[];
  previews: readonly Preview[];
  sources: readonly Source[];
  settings: readonly { key: string; amountCents: bigint }[];
  registeredCards?: RegisteredCardProjectionInput;
  /** Planning-only monthly subtotals. Already grouped by card; never realized expenses. */
  installmentCommitments?: readonly { cardId: string; amountCents: bigint; needsReview: boolean }[];
  /** Personal amounts derived from exact membership of current bank aggregates. */
  personalCardProjections?: readonly PersonalCardProjection[];
  /** Explicit links only; a consumption category is not a link to an aggregate Sheet column. */
  billPlanLinks?: readonly { billId: string; planKey: string | null; linkedToInvoice: boolean }[];
};

export type OverviewPlannedRow = {
  key: string; label: string; categoryId: string; amountCents: bigint;
  source: "sheet" | "manual" | "manual-override";
  payable: boolean; dueDate: string | null; paidCents: bigint | null;
  manualBillId: string | null; includedInSummary: boolean;
};
export type OverviewCardRow = {
  key: string; kind: "closed" | "preview"; institution: Institution;
  sourceId: string; accountId: string; billId: string | null; accountLabel: string;
  amountCents: bigint; dueDate: string | null; closingDate: string | null;
  expectedClosingDate: string | null; current: boolean; needsReview: boolean; includedInCardTotal: boolean;
  receivedAmountCents?: bigint; adjustedAmountCents?: bigint; ownerCheckedOn?: string;
  personalAmountCents?: bigint; thirdPartyAmountCents?: bigint;
};
export type MonthOverview = {
  month: string; unified: boolean;
  summary: {
    incomeCents: bigint; projectedExpenseCents: bigint; projectedSurplusCents: bigint;
    coverage: "complete" | "incomplete";
  };
  plannedRows: OverviewPlannedRow[];
  cardRows: OverviewCardRow[];
  cardTotalCents: bigint;
  cardNeedsReview: boolean;
  cardExportEligible?: boolean;
  cardBasis: "manual-override" | "registered-cards" | "apis-and-other-cards" | "sheet-fallback" | "installment-forecast" | "personal-card-forecast" | "unavailable" | "legacy";
  notices: string[];
};

function invalid(): never {
  throw new DomainError("overview_invalid_data", "Não foi possível conferir as origens da projeção deste mês.");
}

function amount(value: bigint, signed = false, aggregate = false) {
  if (typeof value !== "bigint" || (!aggregate && value > MAX_CENTS)
    || value < (signed ? -MAX_CENTS - 1n : 0n)) invalid();
}

function manualRows(input: MonthOverviewInput): OverviewPlannedRow[] {
  const ids = new Set<string>();
  const linkedIds = input.month >= "2027-01" ? input.registeredCards?.linkedBillIds ?? [] : [];
  if (linkedIds.some(id => typeof id !== "string" || !id.trim()) || new Set(linkedIds).size !== linkedIds.length) invalid();
  const linked = new Set(linkedIds);
  return input.manualBills.flatMap(bill => {
    if (!bill.id || ids.has(bill.id) || !bill.description.trim() || !bill.categoryId) invalid();
    ids.add(bill.id);
    const dueMonth = parseLocalDate(bill.dueDate).slice(0, 7);
    amount(bill.amountCents); amount(bill.paidCents);
    if (bill.amountCents === 0n || bill.paidCents > bill.amountCents) invalid();
    // A reconciled bill is the same invoice, not another monthly expense.
    if (linked.has(bill.id)) return [];
    const plannedLink = input.month >= "2027-01" && input.billPlanLinks?.some(link => link.billId === bill.id && link.planKey !== null && !link.linkedToInvoice);
    const includedInSummary = dueMonth === input.month && !plannedLink;
    if (dueMonth !== input.month && !(dueMonth < input.month && bill.paidCents < bill.amountCents)) return [];
    return [{
      key: `manual:${bill.id}`, label: bill.description, categoryId: bill.categoryId,
      amountCents: bill.amountCents, source: "manual", payable: true,
      dueDate: bill.dueDate, paidCents: bill.paidCents, manualBillId: bill.id, includedInSummary,
    }];
  });
}

function cardBreakdown(input: MonthOverviewInput, notices: Set<string>) {
  const sourceMap = new Map<string, Source>();
  const institutions = new Set<Institution>();
  for (const source of input.sources) {
    if (!source.id || sourceMap.has(source.id) || institutions.has(source.institution)
      || !["nubank", "mercado-pago"].includes(source.institution)) invalid();
    sourceMap.set(source.id, source); institutions.add(source.institution);
  }
  const current = (source: Source, version: number) => source.lastError === null
    && source.lastSuccessfulSync instanceof Date && Number.isFinite(source.lastSuccessfulSync.getTime())
    && Number.isInteger(source.lastCompletedVersion) && source.lastCompletedVersion > 0
    && version === source.lastCompletedVersion;
  const rows: OverviewCardRow[] = [];
  const identities = new Set<string>();
  let unusableObservation = false;
  for (const statement of input.statements) {
    if (parseLocalDate(statement.dueDate).slice(0, 7) !== input.month) continue;
    const source = sourceMap.get(statement.sourceId);
    if (!source) { unusableObservation = true; notices.add("Há observações fora das fontes configuradas; elas não integram a projeção."); continue; }
    if (statement.currency !== "BRL") { unusableObservation = true; notices.add("Há faturas em outra moeda fora da projeção em reais."); continue; }
    amount(statement.totalCents, true);
    if (statement.closingDate !== null) parseLocalDate(statement.closingDate);
    if (!statement.accountId || !statement.billId || !statement.accountLabel.trim()) invalid();
    const key = `closed:${statement.sourceId}/${statement.accountId}/${statement.billId}`;
    if (identities.has(key)) invalid();
    identities.add(key);
    const isCurrent = current(source, statement.observedVersion);
    rows.push({ key, kind: "closed", institution: source.institution, sourceId: source.id,
      accountId: statement.accountId, billId: statement.billId, accountLabel: statement.accountLabel,
      amountCents: statement.totalCents, dueDate: statement.dueDate, closingDate: statement.closingDate,
      expectedClosingDate: null, current: isCurrent, needsReview: !isCurrent, includedInCardTotal: false });
  }
  for (const preview of input.previews) {
    if (preview.resolvedBillId !== null) continue;
    if (preview.periodKey !== "unassigned" && parseYearMonth(preview.periodKey) !== input.month) continue;
    const source = sourceMap.get(preview.sourceId);
    if (!source) { unusableObservation = true; notices.add("Há observações fora das fontes configuradas; elas não integram a projeção."); continue; }
    amount(preview.totalCents, true);
    if (!preview.accountId || !preview.accountLabel.trim()) invalid();
    if (preview.expectedClosingDate !== null) parseLocalDate(preview.expectedClosingDate);
    const key = `preview:${preview.sourceId}/${preview.accountId}/${preview.periodKey}`;
    if (identities.has(key)) invalid();
    identities.add(key);
    const isCurrent = current(source, preview.observedVersion);
    const checked = isCurrent && preview.check?.current === true && preview.check.active !== false;
    const received = preview.originalTotalCents ?? preview.totalCents;
    amount(received, true);
    if (checked) { amount(preview.check!.totalCents); parseLocalDate(preview.check!.checkedOn); }
    rows.push({ key, kind: "preview", institution: source.institution, sourceId: source.id,
      accountId: preview.accountId, billId: null, accountLabel: preview.accountLabel,
      amountCents: checked ? preview.check!.totalCents : received, dueDate: null, closingDate: null,
      ...(checked ? { receivedAmountCents: received, ownerCheckedOn: preview.check!.checkedOn } : {}),
      ...(received !== preview.totalCents ? { adjustedAmountCents: preview.totalCents } : {}),
      expectedClosingDate: preview.expectedClosingDate, current: isCurrent,
      needsReview: true, includedInCardTotal: false });
  }
  const previews = rows.filter(row => row.kind === "preview");
  for (const preview of previews) {
    const closed = rows.filter(row => row.kind === "closed" && row.sourceId === preview.sourceId && row.accountId === preview.accountId);
    if (closed.length > 0) {
      closed.forEach(row => { row.needsReview = true; });
      notices.add("Há fatura fechada e prévia sem vínculo da mesma conta; os valores não foram somados.");
    }
  }
  if (previews.length > 0) notices.add("Prévias são parciais dos lançamentos disponíveis e não substituem o total de todos os cartões.");
  if (rows.some(row => !row.current)) notices.add("Há observações bancárias antigas ou com falha na última consulta.");
  if (input.sources.length > 0 && !input.registeredCards?.coverage.confirmed) {
    notices.add("Sem cadastro de cobertura esperada por cartão, confira quais cartões cada instituição disponibilizou.");
  }
  const officialCoverage = !unusableObservation && previews.length === 0 && rows.every(row => row.current && !row.needsReview)
    && (["nubank", "mercado-pago"] as const).every(institution => rows.some(row => row.kind === "closed" && row.institution === institution));
  return { rows, officialCoverage };
}

function registeredCardProjection(input: MonthOverviewInput, rows: readonly OverviewCardRow[]) {
  const registry = input.registeredCards!;
  const cards = new Map<string, RegisteredCardProjectionInput["cards"][number]>();
  const bindings = new Set<string>();
  for (const card of registry.cards) {
    if (!card.id || cards.has(card.id) || !card.name.trim()
      || (card.sourceId === null) !== (card.accountId === null)) invalid();
    cards.set(card.id, card);
    if (card.sourceId !== null && card.accountId !== null) {
      if (!card.sourceId || !card.accountId) invalid();
      const binding = card.sourceId + "/" + card.accountId;
      if (bindings.has(binding)) invalid();
      bindings.add(binding);
    }
  }
  const invoiceIds = new Set<string>();
  for (const invoice of registry.invoices) {
    if (!invoice.id || invoiceIds.has(invoice.id) || !cards.has(invoice.cardId)
      || typeof invoice.current !== "boolean" || typeof invoice.needsReview !== "boolean") invalid();
    invoiceIds.add(invoice.id);
    if (parseLocalDate(invoice.dueDate).slice(0, 7) !== parseYearMonth(invoice.month)) invalid();
    amount(invoice.amountCents, true); amount(invoice.paidCents); amount(invoice.overpaidCents);
    if (invoice.apiAmountCents !== null) amount(invoice.apiAmountCents, true);
    if (invoice.manualAmountCents !== null) amount(invoice.manualAmountCents);
  }
  const expectedIds = [...cards.keys()].sort();
  let complete = registry.coverage.cardIds.length === expectedIds.length
    && registry.coverage.cardIds.every((id, index) => id === expectedIds[index]);
  let totalCents = 0n;
  for (const card of cards.values()) {
    const invoices = registry.invoices.filter(invoice => invoice.cardId === card.id && invoice.month === input.month);
    if (invoices.length !== 1) { complete = false; continue; }
    const invoice = invoices[0]!;
    const selected = invoice.manualAmountCents ?? invoice.apiAmountCents;
    if (selected === null || selected !== invoice.amountCents || invoice.needsReview || invoice.overpaidCents > 0n) {
      complete = false; continue;
    }
    if (invoice.manualAmountCents === null) {
      const source = input.sources.find(candidate => candidate.id === card.sourceId);
      const candidates = input.statements.filter(statement => statement.sourceId === card.sourceId
        && statement.accountId === card.accountId && statement.dueDate.slice(0, 7) === input.month
        && statement.observedVersion === source?.lastCompletedVersion);
      const statement = candidates[0];
      const ambiguousPreview = rows.some(row => row.kind === "preview" && row.sourceId === card.sourceId && row.accountId === card.accountId);
      if (!invoice.current || card.sourceId === null || card.accountId === null || !invoice.apiBillId
        || candidates.length !== 1 || !statement || statement.billId !== invoice.apiBillId
        || statement.currency !== "BRL" || statement.totalCents !== selected || statement.dueDate !== invoice.dueDate
        || !source || source.lastError !== null || !(source.lastSuccessfulSync instanceof Date)
        || !Number.isFinite(source.lastSuccessfulSync.getTime()) || !Number.isInteger(source.lastCompletedVersion)
        || source.lastCompletedVersion < 1 || statement.observedVersion !== source.lastCompletedVersion || ambiguousPreview) {
        complete = false; continue;
      }
    }
    const personal = input.personalCardProjections?.find(row => row.cardId === card.id && row.invoiceId === invoice.id && !row.needsReview);
    totalCents += personal?.amountCents ?? selected;
  }
  return { complete, totalCents };
}

/** A partial lower bound: one effective invoice OR the projected installments of each card. */
function installmentMinimum(input: MonthOverviewInput, rows: readonly OverviewCardRow[]) {
  const commitments = input.installmentCommitments ?? [];
  if (commitments.length > 1000) invalid();
  const unique = new Set<string>();
  for (const commitment of commitments) {
    if (!commitment.cardId || unique.has(commitment.cardId) || typeof commitment.needsReview !== "boolean") invalid();
    amount(commitment.amountCents, false, true); unique.add(commitment.cardId);
  }
  const projections = input.personalCardProjections ?? [];
  const projectionIds = new Set<string>();
  for (const projection of projections) {
    if (!projection.cardId || projectionIds.has(projection.cardId)) invalid();
    amount(projection.amountCents, true); amount(projection.thirdPartyCents); projectionIds.add(projection.cardId);
  }
  if (commitments.length === 0 && projections.length === 0) return 0n;
  const registry = input.registeredCards;
  const known = new Map<string, bigint>();
  const cardIds = new Set<string>();
  for (const card of registry?.cards ?? []) {
    if (!card.id || cardIds.has(card.id)) invalid();
    cardIds.add(card.id);
    const invoices = registry!.invoices.filter(invoice => invoice.cardId === card.id && invoice.month === input.month);
    if (invoices.length !== 1) continue;
    const invoice = invoices[0]!;
    amount(invoice.amountCents, true); amount(invoice.overpaidCents);
    if (invoice.manualAmountCents !== null) amount(invoice.manualAmountCents);
    if (invoice.apiAmountCents !== null) amount(invoice.apiAmountCents, true);
    if (parseLocalDate(invoice.dueDate).slice(0, 7) !== input.month || invoice.needsReview || invoice.overpaidCents > 0n) continue;
    const selected = invoice.manualAmountCents ?? invoice.apiAmountCents;
    if (selected === null || selected !== invoice.amountCents) continue;
    if (invoice.manualAmountCents === null) {
      const source = input.sources.find(source => source.id === card.sourceId);
      if (!invoice.current || !source || source.lastError !== null || !(source.lastSuccessfulSync instanceof Date)
        || !Number.isFinite(source.lastSuccessfulSync.getTime()) || source.lastCompletedVersion < 1 || !invoice.apiBillId) continue;
      const candidates = input.statements.filter(statement => statement.sourceId === card.sourceId && statement.accountId === card.accountId
        && statement.dueDate.slice(0, 7) === input.month && statement.observedVersion === source.lastCompletedVersion);
      const candidate = candidates[0];
      if (candidates.length !== 1 || !candidate || candidate.billId !== invoice.apiBillId || candidate.currency !== "BRL"
        || candidate.totalCents !== selected || candidate.dueDate !== invoice.dueDate
        || rows.some(row => row.kind === "preview" && row.sourceId === card.sourceId && row.accountId === card.accountId)) continue;
    }
    // A credit on one card does not prove another card's future debt is settled.
    const personal = projections.find(row => row.cardId === card.id && row.invoiceId === invoice.id && !row.needsReview);
    const selectedPersonal = personal?.amountCents ?? selected;
    known.set(card.id, selectedPersonal > 0n ? selectedPersonal : 0n);
  }
  let usesForecast = false;
  const officialIds = new Set(known.keys());
  for (const projection of projections) {
    if (registry && !cardIds.has(projection.cardId)) invalid();
    if (projection.needsReview || known.has(projection.cardId)) continue;
    known.set(projection.cardId, projection.amountCents > 0n ? projection.amountCents : 0n);
    usesForecast = true;
  }
  for (const commitment of commitments) {
    if (registry && !cardIds.has(commitment.cardId)) invalid();
    if (commitment.needsReview || officialIds.has(commitment.cardId)) continue;
    const existing = known.get(commitment.cardId) ?? 0n;
    known.set(commitment.cardId, existing > commitment.amountCents ? existing : commitment.amountCents);
    usesForecast ||= commitment.amountCents > 0n;
  }
  return usesForecast ? [...known.values()].reduce((sum, value) => sum + value, 0n) : 0n;
}

/** Source precedence for a projection; it never creates bills, infers payments or matches descriptions. */
export function calculateMonthOverview(input: MonthOverviewInput): MonthOverview {
  parseYearMonth(input.month);
  amount(input.manualIncomeCents, false, true);
  const manual = manualRows(input);
  const manualExpenses = manual.filter(row => row.includedInSummary).reduce((sum, row) => sum + row.amountCents, 0n);
  const result: MonthOverview = {
    month: input.month, unified: input.month >= "2027-01",
    summary: { incomeCents: input.manualIncomeCents, projectedExpenseCents: manualExpenses,
      projectedSurplusCents: input.manualIncomeCents - manualExpenses, coverage: "complete" },
    plannedRows: manual, cardRows: [], cardTotalCents: 0n, cardNeedsReview: false,
    cardBasis: "legacy", cardExportEligible: false, notices: [],
  };
  if (!result.unified) return result;
  const notices = new Set<string>();
  const linkedTotals = new Map<string, bigint>();
  const linkedBillIds = new Set<string>();
  for (const link of input.billPlanLinks ?? []) {
    if (linkedBillIds.has(link.billId)) invalid();
    linkedBillIds.add(link.billId);
    if (link.planKey === null || link.linkedToInvoice) continue;
    if (!["agua", "luz", "internet", "doacoes", "tv", "outros", "parcela-veiculo"].includes(link.planKey)) invalid();
    const bill = input.manualBills.find(bill => bill.id === link.billId);
    if (!bill || input.registeredCards?.linkedBillIds.includes(bill.id) || bill.dueDate.slice(0, 7) !== input.month) continue;
    linkedTotals.set(link.planKey, (linkedTotals.get(link.planKey) ?? 0n) + bill.amountCents);
  }
  const columns = new Map<string, (typeof SHEET_COLUMNS)[number]>(SHEET_COLUMNS.map(column => [column.key, column]));
  const settings = new Map<string, bigint>();
  for (const setting of input.settings) {
    if ((!columns.has(setting.key) && setting.key !== "other-cards") || settings.has(setting.key)) invalid();
    amount(setting.amountCents);
    settings.set(setting.key, setting.amountCents);
  }
  const cells = new Map<string, SheetCell>();
  for (const cell of input.cells) {
    if (parseYearMonth(cell.month) !== input.month) continue;
    const column = columns.get(cell.key);
    if (!column || cells.has(cell.key) || cell.kind !== column.kind || !cell.label.trim()) invalid();
    amount(cell.amountCents);
    cells.set(cell.key, cell);
  }
  if (SHEET_COLUMNS.some(column => column.key !== "cartao" && !cells.has(column.key) && !settings.has(column.key))) {
    result.summary.coverage = "incomplete";
    notices.add("O planejamento Sheets deste mês está incompleto ou ainda não foi ativado.");
  }
  for (const column of SHEET_COLUMNS) {
    const cell = cells.get(column.key);
    const override = settings.get(column.key);
    const forecast = override ?? cell?.amountCents;
    const linked = linkedTotals.get(column.key);
    const value = linked === undefined || (forecast !== undefined && forecast >= linked) ? forecast : linked;
    if (value === undefined || column.key === "cartao") continue;
    if (override === undefined && cell?.state !== "synced") {
      result.summary.coverage = "incomplete";
      notices.add("Há valores da planilha pendentes de sincronização ou revisão; a projeção usa a versão local.");
    }
    if (column.kind === "income") { result.summary.incomeCents += value; continue; }
    result.plannedRows.push({ key: column.key, label: cell?.label ?? column.label,
      categoryId: cell?.categoryId ?? column.key, amountCents: value,
      source: override !== undefined || (linked !== undefined && linked > (forecast ?? 0n)) ? "manual-override" : "sheet", payable: false,
      dueDate: null, paidCents: null, manualBillId: null, includedInSummary: true });
  }
  const cards = cardBreakdown(input, notices);
  result.cardRows = cards.rows;
  for (const row of result.cardRows) {
    const card = input.registeredCards?.cards.find(card => card.sourceId === row.sourceId && card.accountId === row.accountId);
    const personal = row.current ? input.personalCardProjections?.find(projection => projection.cardId === card?.id && !projection.needsReview
      && (row.kind === "preview" ? row.key === `preview:${row.sourceId}/${row.accountId}/${input.month}`
        : projection.invoiceId !== null && input.registeredCards?.invoices.some(invoice => invoice.id === projection.invoiceId && invoice.apiBillId === row.billId))) : undefined;
    if (personal && personal.thirdPartyCents > 0n) {
      row.personalAmountCents = personal.amountCents; row.thirdPartyAmountCents = personal.thirdPartyCents;
    }
  }
  const installmentFloor = installmentMinimum(input, cards.rows);
  const personalReview = input.personalCardProjections?.some(row => row.needsReview)
    || input.installmentCommitments?.some(row => row.needsReview);
  const override = settings.get("cartao");
  const otherCards = settings.get("other-cards");
  const fallback = cells.get("cartao")?.amountCents;
  const registeredMode = input.registeredCards?.coverage.confirmed === true;
  const registered = registeredMode && override === undefined ? registeredCardProjection(input, cards.rows) : null;
  if (override !== undefined) {
    result.cardTotalCents = override;
    result.cardBasis = "manual-override";
    result.cardExportEligible = true;
  } else if (registered?.complete) {
    result.cardTotalCents = registered.totalCents;
    result.cardBasis = "registered-cards";
    result.cardExportEligible = !input.personalCardProjections?.some(row => row.needsReview);
    if (registered.totalCents < 0n) notices.add("Créditos oficiais reduzem o total de cartões; não foram tratados como receita.");
  } else if (!registeredMode && otherCards !== undefined && cards.officialCoverage) {
    result.cardTotalCents = cards.rows.reduce((sum, row) => {
      const card = input.registeredCards?.cards.find(card => card.sourceId === row.sourceId && card.accountId === row.accountId);
      const personal = input.personalCardProjections?.find(projection => projection.cardId === card?.id && !projection.needsReview);
      return sum + (personal?.amountCents ?? row.amountCents);
    }, otherCards);
    result.cardBasis = "apis-and-other-cards";
    result.cardExportEligible = !input.personalCardProjections?.some(row => row.needsReview);
    cards.rows.forEach(row => { row.includedInCardTotal = true; });
    if (cards.rows.some(row => row.amountCents < 0n)) notices.add("Créditos oficiais reduzem o total de cartões; não foram tratados como receita.");
  } else {
    result.cardTotalCents = fallback ?? 0n;
    result.cardBasis = fallback === undefined ? "unavailable" : "sheet-fallback";
    result.cardNeedsReview = true;
    result.summary.coverage = "incomplete";
    if (registeredMode) {
      notices.add("Confirme a cobertura dos cartões e revise as faturas deste mês antes de substituir a provisão agregada.");
    } else {
      if (otherCards === undefined) notices.add("Informe o total dos demais cartões, inclusive zero quando aplicável, antes de substituir a provisão da planilha pelas APIs.");
      if (!cards.officialCoverage) notices.add("Ainda não há faturas oficiais atuais e sem ambiguidades das duas instituições para substituir a provisão de todos os cartões.");
    }
    if (fallback === undefined) notices.add("Sem provisão de Cartão ou total manual, o total projetado não cobre todos os cartões.");
    if (cells.get("cartao")?.state !== "synced") notices.add("A provisão de Cartão está ausente ou tem sincronização pendente de revisão.");
  }
  if ((result.cardBasis === "sheet-fallback" || result.cardBasis === "unavailable") && installmentFloor > result.cardTotalCents) {
    result.cardTotalCents = installmentFloor;
    result.cardBasis = input.personalCardProjections?.some(row => !row.needsReview) ? "personal-card-forecast" : "installment-forecast";
    result.cardExportEligible = !personalReview;
    result.cardNeedsReview = true;
    result.summary.coverage = "incomplete";
    notices.add("A projeção usa o maior valor entre a provisão da planilha e os compromissos conhecidos dos cartões. Cada cartão usa sua fatura atual ou suas parcelas previstas, sem somá-las novamente.");
    notices.add("Parcelas previstas são um compromisso parcial, não o total oficial da fatura nem consumo realizado; outras compras e encargos podem aumentar esse valor.");
  }
  if ((result.cardBasis === "sheet-fallback" || result.cardBasis === "unavailable") && !personalReview
    && (input.personalCardProjections?.some(row => !row.needsReview)
      || input.installmentCommitments?.some(row => !row.needsReview))) result.cardExportEligible = true;
  if (input.personalCardProjections?.some(row => row.thirdPartyCents > 0n)) {
    notices.add("A projeção pessoal exclui partes de terceiros identificadas nas compras desta fatura. A fatura bruta e o valor devido ao cartão continuam preservados; a atribuição não comprova recebimento.");
  }
  if (personalReview) notices.add("Há divisões de terceiros ou vínculos de parcelas a conferir. Um total conferido menor que o parcial não comprova quais compras foram retiradas; o envio automático da projeção pessoal aguarda revisão.");
  if (manual.some(row => row.includedInSummary)) notices.add("Contas sem vínculo com o planejamento são despesas adicionais; não houve associação automática por categoria, descrição ou valor.");
  if (linkedTotals.size) notices.add("Contas associadas ao planejamento compõem a mesma linha uma vez. A projeção preserva o maior valor entre a provisão e as contas registradas; consumo confirmado fica em Análises.");
  result.summary.projectedExpenseCents = result.plannedRows.filter(row => row.includedInSummary)
    .reduce((sum, row) => sum + row.amountCents, result.cardTotalCents);
  result.summary.projectedSurplusCents = result.summary.incomeCents - result.summary.projectedExpenseCents;
  result.notices = [...notices];
  return result;
}
