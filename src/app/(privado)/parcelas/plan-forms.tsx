"use client";
import { useState } from "react";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";
import { SpendingCommandForm, SpendingConfirmation, SpendingHidden } from "../spending-forms";
import { activateInstallmentAction, createInstallmentAction, dismissInstallmentAction, linkInstallmentAction, setInstallmentResponsibilityAction, updateInstallmentAction } from "./actions";

export type PlanFields = { id?: string; cardId: string; description: string; categoryId: string; anchorMonth: string; anchorNumber: number; totalInstallments: number;
  amount: string; revision?: number; sourceId?: string | null; accountId?: string | null; transactionId?: string | null };

export function InstallmentPlanForm({ cards, month, operationKey, plan, editing = false }: {
  cards: { id: string; name: string }[]; month: string; operationKey: string; plan?: PlanFields; editing?: boolean;
}) {
  return <SpendingCommandForm action={editing ? updateInstallmentAction : createInstallmentAction}
    label={editing ? `Editar parcelamento ${plan?.description}` : plan ? `Projetar parcelas de ${plan.description}` : "Criar plano de parcelas"}
    submit={editing ? "Salvar plano" : "Projetar parcelas"}>
    {values => <>
      <SpendingHidden values={editing ? { id: plan?.id ?? "", revision: plan?.revision ?? 0 } : { operationKey,
        sourceId: plan?.sourceId ?? "", accountId: plan?.accountId ?? "", transactionId: plan?.transactionId ?? "" }} />
      <label><span className="field-label">Cartão do parcelamento</span><select name="cardId" aria-label="Cartão do parcelamento" required defaultValue={values?.cardId ?? plan?.cardId ?? cards[0]?.id}>
        {cards.map(card => <option key={card.id} value={card.id}>{card.name}</option>)}
      </select></label>
      <label><span className="field-label">Descrição da compra parcelada</span><input name="description" required maxLength={160} defaultValue={values?.description ?? plan?.description} /></label>
      <div className="spending-form-pair"><label><span className="field-label">Valor de cada parcela (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount ?? plan?.amount} placeholder="0,00" /></label>
      <label><span className="field-label">Categoria do parcelamento</span><select name="categoryId" aria-label="Categoria do parcelamento" defaultValue={values?.categoryId ?? plan?.categoryId ?? "sem-categoria"}>{Object.entries(CATEGORY_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div>
      <label><span className="field-label">Mês da fatura da parcela de referência</span><input type="month" name="anchorMonth" required defaultValue={values?.anchorMonth ?? plan?.anchorMonth ?? month} /></label>
      <div className="spending-form-pair"><label><span className="field-label">Número da parcela de referência</span><input name="anchorNumber" type="number" required min={1} max={1000} defaultValue={values?.anchorNumber ?? plan?.anchorNumber ?? 1} /></label>
      <label><span className="field-label">Quantidade total de parcelas</span><input name="totalInstallments" type="number" required min={2} max={1000} defaultValue={values?.totalInstallments ?? plan?.totalInstallments ?? 2} /></label></div>
      <p className="field-note">A projeção começa na parcela seguinte à referência. Informe o valor de uma parcela. A compra já conhecida permanece em Compras; este plano não registra outra despesa ou pagamento.</p>
      {!editing ? <SpendingConfirmation checked={values?.confirmed === "on"}>Conferi os dados de uma única compra parcelada.</SpendingConfirmation> : null}
    </>}
  </SpendingCommandForm>;
}
export function InstallmentActiveForm({ id, revision, active, description, cancelPaused = false }: { id: string; revision: number; active: boolean; description: string; cancelPaused?: boolean }) {
  const withdrawing = active || cancelPaused;
  return <SpendingCommandForm action={activateInstallmentAction} label={`${withdrawing ? "Retirar" : "Retomar"} parcelamento ${description}`} submit={withdrawing ? "Retirar da previsão" : "Retomar projeção"}>
    {values => <><SpendingHidden values={{ id, revision, active: String(!withdrawing) }} />
      <p className="field-note">{withdrawing ? "Retira todas as parcelas futuras desta compra e ajusta as prévias pelos lançamentos vinculados. Compras, faturas oficiais e pagamentos permanecem no histórico." : "As parcelas futuras voltam a acompanhar os dados deste plano. Confira se ainda serão cobradas."}</p>
      <SpendingConfirmation checked={values?.confirmed === "on"}>{withdrawing ? "Confirmei que esta compra não terá mais parcelas a pagar." : "Conferi que esta compra ainda tem parcelas a pagar."}</SpendingConfirmation>
    </>}
  </SpendingCommandForm>;
}

export function InstallmentResponsibilityForm({ id, revision, description, label, amount }: {
  id: string; revision: number; description: string; label: string | null; amount: string;
}) {
  return <SpendingCommandForm action={setInstallmentResponsibilityAction} label={`Responsabilidade de ${description}`}
    submit="Salvar responsável" removeLabel={label === null ? undefined : "Remover responsável"}>
    {values => <><SpendingHidden values={{ id, revision }} />
      <label><span className="field-label">Pessoa responsável</span><input name="responsibleLabel" required maxLength={100} defaultValue={values?.responsibleLabel ?? label ?? ""} /></label>
      <label><span className="field-label">Parte de terceiro por parcela (R$)</span><input name="thirdPartyAmount" required inputMode="decimal" maxLength={32} defaultValue={values?.thirdPartyAmount ?? amount} placeholder="0,00" /></label>
      <p className="field-note">Vale para a parcela de referência e as próximas deste plano. A parte pessoal entra no orçamento quando os dados e vínculos estão conferidos. O total bruto da fatura e o valor a pagar ao cartão permanecem integrais; isto não confirma recebimento.</p>
    </>}
  </SpendingCommandForm>;
}

export function InstallmentDismissForm({ plan, operationKey }: { plan: PlanFields; operationKey: string }) {
  return <SpendingCommandForm action={dismissInstallmentAction} label={`Dispensar referência ${plan.description}`} submit="Retirar referência da previsão">
    {values => <><SpendingHidden values={{ operationKey, cardId: plan.cardId, description: plan.description, categoryId: plan.categoryId,
      anchorMonth: plan.anchorMonth, anchorNumber: plan.anchorNumber, totalInstallments: plan.totalInstallments, amount: plan.amount,
      sourceId: plan.sourceId ?? "", accountId: plan.accountId ?? "", transactionId: plan.transactionId ?? "" }} />
      <p className="field-note">Esta referência ficará fora das previsões, mesmo após uma nova sincronização. O lançamento bancário é preservado.</p>
      <SpendingConfirmation checked={values?.confirmed === "on"}>Esta compra foi cancelada ou estornada e não terá parcelas futuras.</SpendingConfirmation>
    </>}
  </SpendingCommandForm>;
}

export function InstallmentCandidatePicker({ card, month, candidates, dismissOnly = false }: {
  card: { id: string; name: string }; month: string; candidates: (PlanFields & { operationKey: string; dismissKey: string })[]; dismissOnly?: boolean;
}) {
  const [selectedId, setSelectedId] = useState(candidates[0]?.transactionId ?? "");
  const selected = candidates.find(candidate => candidate.transactionId === selectedId) ?? candidates[0];
  if (!selected) return null;
  const pickerLabel = dismissOnly ? "Referência pendente ou futura" : "Compra parcelada recebida";
  return <details className="panel source-panel installment-candidate-card" role="group" aria-label={`${dismissOnly ? "Referências pendentes e futuras" : "Referências"} de ${card.name}`}>
    <summary><strong>{card.name}</strong><span>{candidates.length} {candidates.length === 1 ? "referência para conferir" : "referências para conferir"}</span></summary>
    <div className="installment-candidate-content">
      <label><span className="field-label">{pickerLabel}</span><select aria-label={pickerLabel} value={selected.transactionId ?? ""} onChange={event => setSelectedId(event.target.value)}>
        {candidates.map(candidate => <option key={candidate.transactionId} value={candidate.transactionId ?? ""}>{candidate.description} · {candidate.anchorNumber}/{candidate.totalInstallments} · {candidate.anchorMonth.slice(5)}/{candidate.anchorMonth.slice(0, 4)} · R$ {candidate.amount}</option>)}
      </select></label>
      <p className="field-note">{dismissOnly ? "Estas referências ainda não comprovam compras lançadas. Retire somente as que você confirmou terem sido canceladas ou estornadas." : "Escolha uma referência por compra. Lançamentos com nomes parecidos podem ser compras diferentes."}</p>
      <div key={selected.transactionId}>
        {!dismissOnly ? <details className="plan-cell-editor"><summary>Conferir e acompanhar esta compra</summary><InstallmentPlanForm cards={[card]} month={month} operationKey={selected.operationKey} plan={selected} /></details> : null}
        <details className="plan-cell-editor"><summary>Compra cancelada ou estornada</summary><InstallmentDismissForm plan={selected} operationKey={selected.dismissKey} /></details>
      </div>
    </div>
  </details>;
}
export function InstallmentLinkForm({ id, revision, description, candidates }: { id: string; revision: number; description: string; candidates: { value: string; label: string }[] }) {
  return <SpendingCommandForm action={linkInstallmentAction} label={`Associar lançamento a ${description}`} submit="Associar parcela observada">
    {values => <><SpendingHidden values={{ id, revision }} /><label><span className="field-label">Lançamento da mesma compra</span><select required name="observation" aria-label="Lançamento da mesma compra" defaultValue={values?.observation ?? ""}>
      <option value="" disabled>Escolha a parcela conferida</option>{candidates.map(candidate => <option key={candidate.value} value={candidate.value}>{candidate.label}</option>)}
    </select></label><SpendingConfirmation checked={values?.confirmed === "on"}>Confirmei que é a mesma compra, e não outra com nome parecido.</SpendingConfirmation></>}
  </SpendingCommandForm>;
}
