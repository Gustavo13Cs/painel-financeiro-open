import "server-only";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db/client";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { DomainError } from "@/shared/domain/domain-error";
import { parseLocalDate, parseYearMonth, todayInSaoPaulo } from "@/shared/dates/calendar";
import { providerPurchaseCategory } from "@/modules/purchases/domain/provider-category";
import type { CreateInstallmentPlanInput, InstallmentsRepository, LinkInstallmentObservationInput, LinkInstallmentReferenceInput, SetInstallmentResponsibilityInput, UpdateInstallmentPlanInput } from "../application/installments-repository";
import { installmentError, installmentRevision, installmentUuid, projectInstallments, shiftInstallmentMonth, validateInstallmentPlan, validateInstallmentResponsibility,
  type InstallmentCandidate, type InstallmentIdentity, type InstallmentObservation, type InstallmentPlan, type InstallmentPlanInput } from "../domain/installment-plan";

type Reader = Pick<Database, "execute">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type PlanRow = Omit<InstallmentPlan, "needsReview" | "installmentCents" | "anchorRefunded" | "responsibility"> & {
  installmentCents: string; originalAnchorCents: string | null; thirdPartyLabel: string | null; thirdPartyCents: string;
};
type LinkRow = InstallmentIdentity & { planId: string; installmentNumber: number };
type EffectiveRow = InstallmentIdentity & {
  cardId: string | null; cardName: string | null; description: string | null; categoryId: string | null; providerCategory: string | null;
  month: string | null; amountCents: string | null; currency: string; kind: string; status: "POSTED" | "PENDING";
  observedKind: string; observedStatus: "POSTED" | "PENDING"; observedAmountCents: string | null;
  installmentNumber: number | null; totalInstallments: number | null; purchaseDate: string | null;
  observedVersion: number; lastCompletedVersion: number; lastError: string | null; hasSuccess: boolean;
  manuallyConfirmed: boolean;
};
type EffectiveObservation = Omit<EffectiveRow, "amountCents"> & { amountCents: bigint | null; current: boolean; sourceCurrent: boolean; needsReview: boolean; refundConfirmed: boolean };
const query = async <T>(reader: Reader, statement: SQL) => (await reader.execute(statement)).rows as T[];
const planSelect = sql`select p.id,p.card_id as "cardId",c.name as "cardName",p.description,p.category_id as "categoryId",
  left(p.anchor_month::text,7) as "anchorMonth",p.anchor_number as "anchorNumber",p.total_installments as "totalInstallments",
  p.installment_cents::text as "installmentCents",p.source_id as "sourceId",p.account_id as "accountId",p.transaction_id as "transactionId",
  p.third_party_label as "thirdPartyLabel",p.third_party_cents::text as "thirdPartyCents",
  p.manual_purchase_id as "manualPurchaseId",p.manual_override as "manualOverride",p.active,p.revision,
  (not p.active and case when jsonb_typeof(p.creation_payload->'previewWithdrawal')='boolean'
    then (p.creation_payload->>'previewWithdrawal')::boolean
    else coalesce(p.creation_payload->'active'='false'::jsonb,false) end) as "previewWithdrawn",
  p.creation_payload->>'installmentCents' as "originalAnchorCents"
  from installment_plans p join payment_cards c on c.owner_id=p.owner_id and c.id=p.card_id`;
const observationSelect = sql`select o.source_id as "sourceId",o.account_id as "accountId",o.transaction_id as "transactionId",
  c.id as "cardId",c.name as "cardName",o.description,
  case when a.active then a.category_id else null end as "categoryId",o.provider_category as "providerCategory",
  coalesce(case when a.active then left(a.month_start::text,7) else null end,left(b.due_date::text,7),o.forecast_month) as month,
  coalesce(case when a.active then a.amount_cents else null end,o.amount_cents)::text as "amountCents",o.currency,
  o.kind as "observedKind",o.status as "observedStatus",o.amount_cents::text as "observedAmountCents",
  case when o.kind='payment' then 'payment' else coalesce(case when a.active then a.kind else null end,o.kind) end as kind,
  coalesce(case when a.active then a.status else null end,o.status) as status,
  o.installment_number as "installmentNumber",o.total_installments as "totalInstallments",o.purchase_date::text as "purchaseDate",
  o.observed_version as "observedVersion",s.last_completed_version as "lastCompletedVersion",s.last_error as "lastError",
  s.last_successful_sync_at is not null as "hasSuccess",
  coalesce(a.active and a.amount_cents is not null and a.month_start is not null and a.status='POSTED' and a.kind='purchase',false) as "manuallyConfirmed"
  from bank_purchase_observations o
  join bank_sources s on s.owner_id=o.owner_id and s.id=o.source_id
  left join payment_cards c on c.owner_id=o.owner_id and c.source_id=o.source_id and c.account_id=o.account_id
  left join purchase_adjustments a on a.owner_id=o.owner_id and a.source_id=o.source_id and a.account_id=o.account_id and a.transaction_id=o.transaction_id
  left join bank_statement_observations b on b.owner_id=o.owner_id and b.source_id=o.source_id and b.account_id=o.account_id and b.bill_id=o.bill_id`;
const identity = (value: InstallmentIdentity) => `${value.sourceId}/${value.accountId}/${value.transactionId}`;
function normalizeIdentity(value: InstallmentIdentity): InstallmentIdentity {
  return { sourceId: installmentUuid(value.sourceId), accountId: installmentUuid(value.accountId), transactionId: installmentUuid(value.transactionId) };
}
function samePayload(a: Record<string, unknown>, b: Record<string, unknown>) {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => a[key] === b[key]);
}
function duplicate(error: unknown): never {
  const value = error as { code?: string; cause?: { code?: string } };
  if (value?.code === "23505" || value?.cause?.code === "23505") installmentError("installment_anchor_exists");
  throw error;
}

/** Explicit plans only. Similar descriptions, amounts and dates never establish a group. */
export class PgInstallmentsRepository implements InstallmentsRepository {
  private readonly allowed: Set<string>;
  constructor(private readonly database: Database, allowedSourceIds: readonly string[] = [], private readonly now = () => new Date()) {
    this.allowed = new Set(allowedSourceIds.map(installmentUuid));
  }
  private async lock(tx: Transaction, owner: OwnerContext) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'installments:' + owner.ownerId},0))`);
  }
  private async financialContext(reader: Reader, owner: OwnerContext, id: string) {
    const [plan]=await query<PlanRow>(reader,sql`${planSelect} where p.owner_id=${owner.ownerId} and p.id=${id}`);
    if(!plan) installmentError("installment_not_found");
    const rows=await query<EffectiveRow>(reader,sql`${observationSelect} where o.owner_id=${owner.ownerId} and (
      o.source_id=${plan.sourceId} and o.account_id=${plan.accountId} and o.transaction_id=${plan.transactionId}
      or exists(select 1 from installment_observation_links l where l.owner_id=o.owner_id and l.plan_id=${id}
        and l.source_id=o.source_id and l.account_id=o.account_id and l.transaction_id=o.transaction_id)
      or exists(select 1 from manual_purchases m where m.owner_id=o.owner_id and m.id=${plan.manualPurchaseId}
        and m.linked_source_id=o.source_id and m.linked_account_id=o.account_id and m.linked_transaction_id=o.transaction_id)) limit 1001`);
    if(rows.length>1000) installmentError();
    const end=shiftInstallmentMonth(plan.anchorMonth,plan.totalInstallments-plan.anchorNumber)!;
    const years=[Number(plan.anchorMonth.slice(0,4)),Number(end.slice(0,4)),...rows.flatMap(row=>row.month===null?[]:[Number(row.month.slice(0,4))])];
    return{from:Math.min(...years),through:Math.max(...years),sourceIds:[...new Set(rows.map(row=>row.sourceId))].sort()};
  }
  /** Sheet leases precede the owner/plan locks, matching the exporter lock order. */
  private async lockFinancialAttribution(tx: Transaction, owner: OwnerContext, id?: string, nextPlan?: InstallmentPlanInput, extraObservation?: InstallmentIdentity) {
    const context=async()=>{
      const value=id===undefined?{from:9999,through:1,sourceIds:[] as string[]}:await this.financialContext(tx,owner,id);
      if(nextPlan){
        const end=shiftInstallmentMonth(nextPlan.anchorMonth,nextPlan.totalInstallments-nextPlan.anchorNumber)!;
        value.from=Math.min(value.from,Number(nextPlan.anchorMonth.slice(0,4)),Number(end.slice(0,4)));
        value.through=Math.max(value.through,Number(nextPlan.anchorMonth.slice(0,4)),Number(end.slice(0,4)));
      }
      if(extraObservation){
        const observation=await this.observation(tx,owner,extraObservation);
        if(!observation) installmentError("installment_not_found");
        if(observation.month!==null){value.from=Math.min(value.from,Number(observation.month.slice(0,4)));value.through=Math.max(value.through,Number(observation.month.slice(0,4)));}
        value.sourceIds=[...new Set([...value.sourceIds,observation.sourceId])].sort();
      }
      return value;
    };
    const initial=await context();
    const sheets=await query<{busy:boolean}>(tx,sql`select lease_until>clock_timestamp() as busy from sheet_sources
      where owner_id=${owner.ownerId} and year between ${Math.max(2027,initial.from)} and ${initial.through} order by year for update`);
    if(sheets.some(row=>row.busy)) throw new DomainError("sheet_sync_busy","Uma sincronização está em andamento. Aguarde e tente novamente.");
    await this.lock(tx,owner);
    const current=await context();
    if(current.sourceIds.length>0)await tx.execute(sql`select id from bank_sources where owner_id=${owner.ownerId}
      and id in (${sql.join(current.sourceIds.map(sourceId=>sql`${sourceId}::uuid`),sql`, `)}) order by id for share`);
    const locked=await context();
    if(locked.from<initial.from||locked.through>initial.through) installmentError("installment_stale_revision");
  }
  private effective(raw: EffectiveRow, today: string): EffectiveObservation {
    const amountCents = raw.amountCents === null ? null : BigInt(raw.amountCents);
    const sourceCurrent = this.allowed.has(raw.sourceId) && raw.lastError === null && raw.hasSuccess && raw.observedVersion === raw.lastCompletedVersion;
    const current = this.allowed.has(raw.sourceId) && (raw.manuallyConfirmed || sourceCurrent);
    // A published refund remains known when a later sync fails or the source is disconnected.
    // A version that has not been published cannot establish that evidence.
    const refundConfirmed = raw.hasSuccess && raw.observedVersion > 0 && raw.observedVersion <= raw.lastCompletedVersion
      && raw.observedKind === "refund" && raw.observedStatus === "POSTED" && raw.currency === "BRL"
      && raw.observedAmountCents !== null && BigInt(raw.observedAmountCents) < 0n && raw.purchaseDate !== null && raw.purchaseDate <= today;
    const needsReview = !current || raw.cardId === null || raw.month === null || amountCents === null || amountCents <= 0n
      || raw.kind !== "purchase" || raw.currency !== "BRL" && !raw.manuallyConfirmed
      || raw.status === "POSTED" && raw.purchaseDate !== null && raw.purchaseDate > today;
    return { ...raw, amountCents, current, sourceCurrent, needsReview, refundConfirmed };
  }
  private canAnchor(observation: EffectiveObservation, today: string): boolean {
    return this.canDismiss(observation) && !observation.needsReview && observation.status === "POSTED"
      && observation.purchaseDate !== null && observation.purchaseDate <= today;
  }
  private canDismiss(observation: EffectiveObservation): boolean {
    // Withdrawal is an explicit owner decision, not evidence that a pending/future purchase happened.
    return observation.current && observation.cardId !== null && observation.month !== null
      && observation.kind === "purchase" && observation.observedKind !== "refund" && observation.currency === "BRL"
      && observation.amountCents !== null && observation.amountCents > 0n
      && observation.installmentNumber !== null && observation.installmentNumber >= 1
      && observation.totalInstallments !== null && observation.totalInstallments >= 2 && observation.totalInstallments <= 1000
      && observation.installmentNumber <= observation.totalInstallments;
  }
  private async observation(reader: Reader, owner: OwnerContext, input: InstallmentIdentity): Promise<EffectiveObservation | undefined> {
    const [raw] = await query<EffectiveRow>(reader, sql`${observationSelect} where o.owner_id=${owner.ownerId} and o.source_id=${input.sourceId}
      and o.account_id=${input.accountId} and o.transaction_id=${input.transactionId}`);
    return raw ? this.effective(raw, todayInSaoPaulo(this.now())) : undefined;
  }
  private async card(reader: Reader, owner: OwnerContext, id: string) {
    const [card] = await query<{ id: string; sourceId: string | null; accountId: string | null }>(reader, sql`select id,source_id as "sourceId",account_id as "accountId" from payment_cards where owner_id=${owner.ownerId} and id=${id} for share`);
    if (!card) installmentError("installment_not_found");
    return card;
  }
  private async plan(tx: Transaction, owner: OwnerContext, id: string, revision?: number) {
    const [plan] = await query<PlanRow>(tx, sql`${planSelect} where p.owner_id=${owner.ownerId} and p.id=${id} for update of p`);
    if (!plan) installmentError("installment_not_found");
    if (revision !== undefined && plan.revision !== revision) installmentError("installment_stale_revision");
    return plan;
  }
  async create(owner: OwnerContext, input: CreateInstallmentPlanInput): Promise<{ id: string }> {
    const value = validateInstallmentPlan(input), operation = installmentUuid(input.operationKey);
    const active = input.active ?? true;
    if (input.confirmed !== true || typeof active !== "boolean") installmentError();
    const anchor = input.observation ? normalizeIdentity(input.observation) : null;
    const manualPurchaseId = input.manualPurchaseId ? installmentUuid(input.manualPurchaseId) : null;
    if (anchor && manualPurchaseId) installmentError();
    const payload = { ...value, installmentCents: value.installmentCents.toString(), sourceId: anchor?.sourceId ?? null,
      accountId: anchor?.accountId ?? null, transactionId: anchor?.transactionId ?? null, manualPurchaseId, active };
    try {
      return await this.database.transaction(async tx => {
        await this.lockFinancialAttribution(tx, owner, undefined, value, anchor??undefined);
        const [previous] = await query<{ id: string; creationPayload: Record<string, unknown> }>(tx, sql`select id,creation_payload as "creationPayload" from installment_plans where owner_id=${owner.ownerId} and operation_key=${operation}`);
        if (previous) {
          // This operational flag is mutable; all original creation fields remain part of the receipt.
          const originalPayload = { ...previous.creationPayload };
          delete originalPayload.previewWithdrawal;
          const previousPayload = Object.hasOwn(originalPayload, "active") ? originalPayload : { ...originalPayload, active: true };
          if (!samePayload(previousPayload, payload)) installmentError("installment_operation_conflict");
          return { id: previous.id };
        }
        const [count] = await query<{ count: string }>(tx, sql`select count(*)::text as count from installment_plans where owner_id=${owner.ownerId}`);
        if (BigInt(count?.count ?? "0") >= 1000n) installmentError();
        await this.card(tx, owner, value.cardId);
        if (anchor) {
          const observation = await this.observation(tx, owner, anchor);
          if (!observation) installmentError("installment_not_found");
          const eligible = active ? this.canAnchor(observation, todayInSaoPaulo(this.now())) : this.canDismiss(observation);
          if (!eligible || observation.cardId !== value.cardId || observation.month !== value.anchorMonth
            || observation.amountCents !== value.installmentCents || observation.installmentNumber !== value.anchorNumber
            || observation.totalInstallments !== value.totalInstallments) installmentError("installment_observation_invalid");
          const used = await query(tx, sql`select 1 from installment_observation_links where owner_id=${owner.ownerId} and source_id=${anchor.sourceId} and account_id=${anchor.accountId} and transaction_id=${anchor.transactionId}`);
          if (used.length) installmentError("installment_observation_conflict");
          const manualAnchor = await query(tx, sql`select 1 from installment_plans p join manual_purchases m on m.owner_id=p.owner_id and m.id=p.manual_purchase_id
            where p.owner_id=${owner.ownerId} and m.linked_source_id=${anchor.sourceId} and m.linked_account_id=${anchor.accountId} and m.linked_transaction_id=${anchor.transactionId}`);
          if (manualAnchor.length) installmentError("installment_anchor_exists");
        }
        if (manualPurchaseId) {
          const [purchase] = await query<{ cardId: string; kind: string; linked: string | null }>(tx, sql`select card_id as "cardId",kind,linked_transaction_id as linked from manual_purchases where owner_id=${owner.ownerId} and id=${manualPurchaseId} for share`);
          if (!purchase) installmentError("installment_not_found");
          if (purchase.cardId !== value.cardId || purchase.kind !== "purchase" || purchase.linked !== null) installmentError("installment_observation_invalid");
        }
        const [created] = await query<{ id: string }>(tx, sql`insert into installment_plans(owner_id,card_id,operation_key,creation_payload,description,category_id,
          anchor_month,anchor_number,total_installments,installment_cents,source_id,account_id,transaction_id,manual_purchase_id,manual_override,active)
          values(${owner.ownerId},${value.cardId},${operation},${JSON.stringify(payload)}::jsonb,${value.description},${value.categoryId},${value.anchorMonth + "-01"},
          ${value.anchorNumber},${value.totalInstallments},${value.installmentCents},${anchor?.sourceId ?? null},${anchor?.accountId ?? null},${anchor?.transactionId ?? null},${manualPurchaseId},${anchor === null},${active}) returning id`);
        if (!created) installmentError();
        return created;
      });
    } catch (error) { return duplicate(error); }
  }
  async update(owner: OwnerContext, input: UpdateInstallmentPlanInput): Promise<void> {
    const value = validateInstallmentPlan(input), id = installmentUuid(input.id), revision = installmentRevision(input.revision);
    await this.database.transaction(async tx => {
      await this.lockFinancialAttribution(tx, owner, id, value);
      const plan = await this.plan(tx, owner, id, revision);
      validateInstallmentResponsibility(plan.thirdPartyLabel === null ? null : { label: plan.thirdPartyLabel, amountCents: BigInt(plan.thirdPartyCents) }, value.installmentCents);
      await this.card(tx, owner, value.cardId);
      // Keep explicit links on the same physical card; changing a bound card would silently reassign evidence.
      if ((plan.sourceId !== null || plan.manualPurchaseId !== null) && value.cardId !== plan.cardId) installmentError("installment_observation_conflict");
      const links = await query<{ installmentNumber: number }>(tx, sql`select installment_number as "installmentNumber" from installment_observation_links where owner_id=${owner.ownerId} and plan_id=${id}`);
      if (links.length > 0 && value.cardId !== plan.cardId) installmentError("installment_observation_conflict");
      if (links.some(link => link.installmentNumber <= value.anchorNumber || link.installmentNumber > value.totalInstallments)) installmentError("installment_observation_conflict");
      await tx.execute(sql`update installment_plans set card_id=${value.cardId},description=${value.description},category_id=${value.categoryId},anchor_month=${value.anchorMonth + "-01"},
        anchor_number=${value.anchorNumber},total_installments=${value.totalInstallments},installment_cents=${value.installmentCents},manual_override=true,revision=revision+1
        where owner_id=${owner.ownerId} and id=${id}`);
    });
  }
  async setResponsibility(owner: OwnerContext, input: SetInstallmentResponsibilityInput): Promise<void> {
    const id = installmentUuid(input.id), revision = installmentRevision(input.revision);
    await this.database.transaction(async tx => {
      await this.lockFinancialAttribution(tx, owner, id);
      const plan = await this.plan(tx, owner, id);
      const responsibility = validateInstallmentResponsibility(input.responsibility, BigInt(plan.installmentCents));
      const label = responsibility?.label ?? null, cents = responsibility?.amountCents ?? 0n;
      // The exact same assignment is an idempotent retry; a different assignment still requires CAS.
      if (plan.thirdPartyLabel === label && BigInt(plan.thirdPartyCents) === cents) return;
      if (plan.revision !== revision) installmentError("installment_stale_revision");
      await tx.execute(sql`update installment_plans set third_party_label=${label},third_party_cents=${cents},revision=revision+1
        where owner_id=${owner.ownerId} and id=${id}`);
    });
  }
  async setActive(owner: OwnerContext, input: { id: string; revision: number; active: boolean; cancelled?: boolean }): Promise<void> {
    const id = installmentUuid(input.id), revision = installmentRevision(input.revision);
    const cancelled = input.cancelled === undefined ? false : input.cancelled;
    if (typeof input.active !== "boolean" || typeof cancelled !== "boolean") installmentError();
    const previewWithdrawal = !input.active && cancelled;
    await this.database.transaction(async tx => {
      await this.lockFinancialAttribution(tx, owner, id);
      const plan = await this.plan(tx, owner, id);
      if (plan.active === input.active && (plan.previewWithdrawn ?? false) === previewWithdrawal) return;
      if (plan.revision !== revision) installmentError("installment_stale_revision");
      if (input.active && plan.sourceId !== null) {
        const anchor = await this.observation(tx, owner, { sourceId: plan.sourceId, accountId: plan.accountId!, transactionId: plan.transactionId! });
        if (!anchor || !this.canAnchor(anchor, todayInSaoPaulo(this.now())) || anchor.cardId !== plan.cardId) installmentError("installment_observation_invalid");
      }
      await tx.execute(sql`update installment_plans set active=${input.active},
        creation_payload=jsonb_set(creation_payload,'{previewWithdrawal}',${JSON.stringify(previewWithdrawal)}::jsonb,true),
        revision=revision+1 where owner_id=${owner.ownerId} and id=${id}`);
    });
  }
  async linkObservation(owner: OwnerContext, input: LinkInstallmentObservationInput): Promise<void> {
    const id = installmentUuid(input.id), revision = installmentRevision(input.revision), anchor = normalizeIdentity(input);
    if (input.confirmed !== true || !Number.isInteger(input.installmentNumber) || input.installmentNumber < 1 || input.installmentNumber > 1000) installmentError();
    await this.database.transaction(async tx => {
      await this.lockFinancialAttribution(tx, owner, id, undefined, anchor);
      const plan = await this.plan(tx, owner, id);
      const [previous] = await query<LinkRow>(tx, sql`select plan_id as "planId",installment_number as "installmentNumber",source_id as "sourceId",account_id as "accountId",transaction_id as "transactionId" from installment_observation_links where owner_id=${owner.ownerId} and plan_id=${id} and installment_number=${input.installmentNumber}`);
      if (previous && identity(previous) === identity(anchor)) return;
      if (plan.revision !== revision) installmentError("installment_stale_revision");
      const observation = await this.observation(tx, owner, anchor);
      if (!observation) installmentError("installment_not_found");
      if (observation.needsReview || observation.cardId !== plan.cardId || observation.installmentNumber !== input.installmentNumber
        || observation.totalInstallments !== plan.totalInstallments || input.installmentNumber <= plan.anchorNumber || input.installmentNumber > plan.totalInstallments) installmentError("installment_observation_invalid");
      const anchors = await query(tx, sql`select 1 from installment_plans where owner_id=${owner.ownerId} and source_id=${anchor.sourceId} and account_id=${anchor.accountId} and transaction_id=${anchor.transactionId}`);
      if (anchors.length) installmentError("installment_observation_conflict");
      const used = await query(tx, sql`select 1 from installment_observation_links where owner_id=${owner.ownerId} and source_id=${anchor.sourceId} and account_id=${anchor.accountId} and transaction_id=${anchor.transactionId}`);
      if (used.length) installmentError("installment_observation_conflict");
      await tx.execute(sql`insert into installment_observation_links(owner_id,plan_id,installment_number,source_id,account_id,transaction_id)
        values(${owner.ownerId},${id},${input.installmentNumber},${anchor.sourceId},${anchor.accountId},${anchor.transactionId})
        on conflict(owner_id,plan_id,installment_number) do update set source_id=excluded.source_id,account_id=excluded.account_id,transaction_id=excluded.transaction_id`);
      await tx.execute(sql`update installment_plans set revision=revision+1 where owner_id=${owner.ownerId} and id=${id}`);
    });
  }
  async linkReference(owner: OwnerContext, input: LinkInstallmentReferenceInput): Promise<void> {
    const id = installmentUuid(input.id), revision = installmentRevision(input.revision), anchor = normalizeIdentity(input);
    if (input.confirmed !== true) installmentError();
    await this.database.transaction(async tx => {
      await this.lockFinancialAttribution(tx, owner, id, undefined, anchor);
      const plan = await this.plan(tx, owner, id);
      if (plan.sourceId === anchor.sourceId && plan.accountId === anchor.accountId && plan.transactionId === anchor.transactionId) return;
      if (plan.revision !== revision) installmentError("installment_stale_revision");
      if (plan.sourceId !== null || plan.manualPurchaseId !== null || !plan.active) installmentError("installment_observation_conflict");
      const observation = await this.observation(tx, owner, anchor);
      // An explicit link to a pending reference establishes identity only. It never confirms a purchase/payment.
      if (!observation || observation.needsReview || !this.canDismiss(observation) || observation.cardId !== plan.cardId
        || observation.month !== plan.anchorMonth || observation.installmentNumber !== plan.anchorNumber
        || observation.totalInstallments !== plan.totalInstallments || observation.amountCents !== BigInt(plan.installmentCents)) installmentError("installment_observation_invalid");
      const existing = await query(tx,sql`select 1 from installment_plans p left join manual_purchases m on m.owner_id=p.owner_id and m.id=p.manual_purchase_id
        where p.owner_id=${owner.ownerId} and (p.source_id=${anchor.sourceId} and p.account_id=${anchor.accountId} and p.transaction_id=${anchor.transactionId}
          or m.linked_source_id=${anchor.sourceId} and m.linked_account_id=${anchor.accountId} and m.linked_transaction_id=${anchor.transactionId})
        union all select 1 from installment_observation_links where owner_id=${owner.ownerId} and source_id=${anchor.sourceId} and account_id=${anchor.accountId} and transaction_id=${anchor.transactionId}`);
      if (existing.length > 0) installmentError("installment_observation_conflict");
      await tx.execute(sql`update installment_plans set source_id=${anchor.sourceId},account_id=${anchor.accountId},transaction_id=${anchor.transactionId},revision=revision+1
        where owner_id=${owner.ownerId} and id=${id}`);
    });
  }
  async workspace(owner: OwnerContext, fromMonth: string, today: string) {
    parseYearMonth(fromMonth); parseLocalDate(today);
    return this.database.transaction(async tx => {
      const rows = await query<PlanRow>(tx, sql`${planSelect} where p.owner_id=${owner.ownerId} order by p.active desc,p.anchor_month,p.id limit 1001`);
      const raw = await query<EffectiveRow>(tx, sql`${observationSelect} where o.owner_id=${owner.ownerId} limit 10001`);
      const links = await query<LinkRow>(tx, sql`select plan_id as "planId",installment_number as "installmentNumber",source_id as "sourceId",account_id as "accountId",transaction_id as "transactionId" from installment_observation_links where owner_id=${owner.ownerId} limit 10001`);
      const manualAnchors = await query<InstallmentIdentity & { planId: string }>(tx, sql`select p.id as "planId",m.linked_source_id as "sourceId",m.linked_account_id as "accountId",m.linked_transaction_id as "transactionId"
        from installment_plans p join manual_purchases m on m.owner_id=p.owner_id and m.id=p.manual_purchase_id
        where p.owner_id=${owner.ownerId} and m.linked_transaction_id is not null limit 1001`);
      if (rows.length > 1000 || raw.length > 10000 || links.length > 10000) installmentError();
      const observations = new Map(raw.map(value => { const effective = this.effective(value, today); return [identity(value), effective]; }));
      const plans: InstallmentPlan[] = rows.map(row => {
        const { originalAnchorCents, thirdPartyLabel, thirdPartyCents, ...stored } = row;
        const base: InstallmentPlan = { ...stored, installmentCents: BigInt(row.installmentCents), needsReview: false,
          responsibility: thirdPartyLabel === null ? null : { label: thirdPartyLabel, amountCents: BigInt(thirdPartyCents) } };
        const bankAnchor = row.sourceId !== null ? { sourceId: row.sourceId, accountId: row.accountId!, transactionId: row.transactionId! } : manualAnchors.find(anchor => anchor.planId === row.id);
        const anchor = bankAnchor ? observations.get(identity(bankAnchor)) : undefined;
        if (anchor?.refundConfirmed) {
          // The immutable creation receipt preserves the original amount even after manual edits.
          const original = originalAnchorCents !== null && /^[1-9]\d{0,18}$/u.test(originalAnchorCents) ? BigInt(originalAnchorCents) : null;
          if (row.sourceId !== null && original !== null && -BigInt(anchor.observedAmountCents!) === original) return { ...base, anchorRefunded: true, needsReview: !anchor.sourceCurrent };
          return { ...base, needsReview: true };
        }
        // A manual field adjustment cannot turn an old or incomplete refund into current evidence.
        if (anchor?.observedKind === "refund") return { ...base, needsReview: true };
        if (row.sourceId === null || row.manualOverride) return base;
        if (!anchor || anchor.needsReview || anchor.cardId !== row.cardId || anchor.installmentNumber === null || anchor.totalInstallments === null) return { ...base, needsReview: true };
        const effective: InstallmentPlanInput = { ...base, anchorMonth: anchor.month!, anchorNumber: anchor.installmentNumber, totalInstallments: anchor.totalInstallments, installmentCents: anchor.amountCents!, categoryId: anchor.categoryId ?? providerPurchaseCategory(anchor.providerCategory) };
        try { return { ...base, ...validateInstallmentPlan(effective) }; } catch { return { ...base, needsReview: true }; }
      });
      const groups = new Map<string, InstallmentPlan[]>();
      for (const plan of plans.filter(plan => plan.active)) {
        const anchor = plan.sourceId !== null ? { sourceId: plan.sourceId, accountId: plan.accountId!, transactionId: plan.transactionId! } : manualAnchors.find(anchor => anchor.planId === plan.id);
        if (!anchor) continue;
        const key = identity(anchor);
        groups.set(key, [...(groups.get(key) ?? []), plan]);
      }
      for (const group of groups.values()) if (group.length > 1) group.forEach(plan => { plan.needsReview = true; });
      for (const plan of plans) if (links.some(link => link.planId === plan.id
        && (link.installmentNumber <= plan.anchorNumber || link.installmentNumber > plan.totalInstallments))) plan.needsReview = true;
      const linked: InstallmentObservation[] = links.map(link => {
        const observed = observations.get(identity(link));
        const plan = plans.find(plan => plan.id === link.planId);
        return { ...link, month: observed?.month ?? null, amountCents: observed?.amountCents !== null && observed?.amountCents !== undefined && observed.amountCents > 0n ? observed.amountCents : null,
          current: observed?.current ?? false, needsReview: observed === undefined || observed.needsReview
            || observed.cardId !== plan?.cardId || observed.installmentNumber !== link.installmentNumber || observed.totalInstallments !== plan?.totalInstallments,
          status: observed?.status ?? "PENDING" };
      });
      const used = new Set([...rows.filter(row => row.sourceId !== null).map(row => identity({ sourceId: row.sourceId!, accountId: row.accountId!, transactionId: row.transactionId! })), ...links.map(identity), ...manualAnchors.map(identity)]);
      const available = [...observations.values()].filter(row => !used.has(identity(row)));
      const candidate = (row: EffectiveObservation): InstallmentCandidate => ({ sourceId: row.sourceId, accountId: row.accountId, transactionId: row.transactionId, cardId: row.cardId!, cardName: row.cardName!,
          description: row.description ?? "Compra parcelada", categoryId: row.categoryId ?? providerPurchaseCategory(row.providerCategory), month: row.month!,
          amountCents: row.amountCents!, installmentNumber: row.installmentNumber!, totalInstallments: row.totalInstallments! });
      const sortCandidates = (a: InstallmentCandidate, b: InstallmentCandidate) => b.month.localeCompare(a.month) || a.transactionId.localeCompare(b.transactionId);
      const candidates = available.filter(row => this.canAnchor(row, today)).map(candidate).sort(sortCandidates);
      const dismissalCandidates = available.filter(row => this.canDismiss(row)).map(candidate).sort(sortCandidates);
      return { ...projectInstallments(plans, linked, fromMonth, today), candidates, dismissalCandidates };
    }, { isolationLevel: "repeatable read" });
  }
}
