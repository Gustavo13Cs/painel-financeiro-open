"use client";

import { confirmInvoiceUnpaidAction } from "./actions";

import { useActionState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState } from "../actions";
import { createCardAction, updateCardAction, createManualInvoiceAction, setInvoiceOverrideAction,
  payCardInvoiceAction, reconcileInvoiceBillAction, confirmCardCoverageAction, linkOfficialInvoiceAction } from "./actions";

const initial: ActionState = { status: "idle", message: "" };
type Command = (previous: ActionState, form: FormData) => Promise<ActionState>;
type Values = Record<string, string> | undefined;

function Submit({ label, remove = false }: { label: string; remove?: boolean }) {
  const { pending } = useFormStatus();
  return <div className="integration-actions">
    <button type="submit" name="intent" value="save" disabled={pending} aria-busy={pending}>{pending ? "Salvando…" : label}</button>
    {remove ? <button type="submit" className="button-secondary" name="intent" value="remove" disabled={pending} formNoValidate>Usar valor da API</button> : null}
  </div>;
}

function CommandForm({ action, label, submit, remove, children }: {
  action: Command; label: string; submit: string; remove?: boolean; children: (values: Values) => ReactNode;
}) {
  const [state, run] = useActionState(action, initial);
  return <form className="finance-form" action={run} aria-label={label}>
    {children(state.values)}
    <Submit label={submit} remove={remove} />
    {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
      role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null}
  </form>;
}

function Hidden({ values }: { values: Record<string, string | number> }) {
  return Object.entries(values).map(([name, value]) => <input type="hidden" name={name} value={value} key={name} />);
}

export function ConfirmUnpaidForm({ invoiceId, revision, checkRevision, name }: { invoiceId: string; revision: number; checkRevision: number; name: string }) {
  return <CommandForm action={confirmInvoiceUnpaidAction} label={`Conferir pagamento de ${name}`} submit="Confirmar que ainda não paguei">
    {values => <><Hidden values={{ invoiceId, revision, checkRevision }} />
      <Confirmation checked={values?.confirmed === "on"}>Conferi o valor e o vencimento no aplicativo da instituição: esta fatura ainda não recebeu pagamento.</Confirmation>
      <p className="field-note">Registra sua conferência de hoje. Quando pagar, registre o pagamento feito na instituição.</p></>}
  </CommandForm>;
}

function Confirmation({ checked, children }: { checked: boolean; children: ReactNode }) {
  return <label style={{ flexDirection: "row", alignItems: "flex-start", fontWeight: 400 }}>
    <input type="checkbox" name="confirmed" required defaultChecked={checked}
      style={{ width: 18, minHeight: 18, padding: 0, flexShrink: 0, marginTop: 3 }} />
    <span>{children}</span>
  </label>;
}

function CardFields({ values, defaults }: { values: Values; defaults?: { name: string; closingDay: number | null; dueDay: number | null } }) {
  return <>
    <label><span className="field-label">Nome do cartão</span><input name="name" required maxLength={100}
      defaultValue={values?.name ?? defaults?.name} placeholder="Ex.: cartão da loja" /></label>
    <label><span className="field-label">Dia previsto de fechamento</span><input name="closingDay" type="number" min={1} max={31} inputMode="numeric"
      defaultValue={values?.closingDay ?? defaults?.closingDay ?? ""} placeholder="Opcional" /></label>
    <label><span className="field-label">Dia previsto de vencimento</span><input name="dueDay" type="number" min={1} max={31} inputMode="numeric"
      defaultValue={values?.dueDay ?? defaults?.dueDay ?? ""} placeholder="Opcional" /></label>
    <p className="field-note">Dias de referência do cartão. As datas oficiais da fatura têm prioridade; o cadastro não cria faturas automaticamente.</p>
  </>;
}

export function CreateCardForm({ operationKey, month }: { operationKey: string; month: string }) {
  return <CommandForm action={createCardAction} label="Cadastrar cartão" submit="Cadastrar cartão">
    {values => <><Hidden values={{ idempotencyKey: operationKey, month }} /><CardFields values={values} /></>}
  </CommandForm>;
}

export function EditCardForm({ card, month }: {
  card: { id: string; name: string; closingDay: number | null; dueDay: number | null; revision: number }; month: string;
}) {
  return <CommandForm action={updateCardAction} label={`Editar ${card.name}`} submit="Salvar cadastro">
    {values => <><Hidden values={{ cardId: card.id, revision: card.revision, month }} /><CardFields values={values} defaults={card} /></>}
  </CommandForm>;
}

export function CreateInvoiceForm({ cards, month, operationKey }: {
  cards: { id: string; name: string }[]; month: string; operationKey: string;
}) {
  return <CommandForm action={createManualInvoiceAction} label="Registrar fatura manual" submit="Registrar fatura">
    {values => <>
      <Hidden values={{ month, idempotencyKey: operationKey }} />
      <label><span className="field-label">Cartão da fatura</span><select name="cardId" aria-label="Cartão da fatura" required defaultValue={values?.cardId ?? cards[0]?.id}>
        {cards.map(card => <option key={card.id} value={card.id}>{card.name}</option>)}
      </select></label>
      <label><span className="field-label">Total da fatura (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} placeholder="0,00" defaultValue={values?.amount} /></label>
      <label><span className="field-label">Vencimento da fatura</span><input name="dueDate" type="date" required defaultValue={values?.dueDate}
        min={`${month}-01`} max={lastDay(month)} /></label>
      <label><span className="field-label">Fechamento da fatura</span><input name="closingDate" type="date" defaultValue={values?.closingDate} /></label>
      <p className="field-note">Informe o vencimento no mês selecionado. O fechamento é opcional. Confira antes se esta fatura já veio da integração.</p>
    </>}
  </CommandForm>;
}

function lastDay(month: string) {
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5));
  const days = number === 2 ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(number) ? 30 : 31;
  return `${month}-${days}`;
}

export function InvoiceOverrideForm({ invoiceId, cardName, month, amount, revision, hasOverride, removable }: {
  invoiceId: string; cardName: string; month: string; amount: string; revision: number; hasOverride: boolean; removable: boolean;
}) {
  return <CommandForm action={setInvoiceOverrideAction} label={`Ajustar fatura de ${cardName}`} submit="Salvar total manual" remove={removable && hasOverride}>
    {values => <>
      <Hidden values={{ invoiceId, month, revision }} />
      <label><span className="field-label">Total manual da fatura (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount ?? amount} /></label>
      <p className="field-note">Este valor, inclusive zero, tem prioridade sobre a API. {removable ? "Use o valor da API para remover o ajuste quando desejar." : "A fatura manual precisa de um total informado."}</p>
    </>}
  </CommandForm>;
}

export function CardPaymentForm({ invoiceId, cardName, month, remaining, today, operationKey }: {
  invoiceId: string; cardName: string; month: string; remaining: string; today: string; operationKey: string;
}) {
  return <CommandForm action={payCardInvoiceAction} label={`Registrar pagamento de ${cardName}`} submit="Registrar pagamento">
    {values => <>
      <Hidden values={{ invoiceId, month, idempotencyKey: operationKey }} />
      <label><span className="field-label">Valor do pagamento (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount ?? remaining} /></label>
      <label><span className="field-label">Data do pagamento</span><input name="paidOn" type="date" required max={today} defaultValue={values?.paidOn ?? today} /></label>
      <p className="field-note">Registra um pagamento que você já fez na instituição. Reduz o valor em aberto sem criar outra despesa.</p>
    </>}
  </CommandForm>;
}

export function ReconcileBillForm({ invoiceId, cardName, month, bills }: {
  invoiceId: string; cardName: string; month: string; bills: { id: string; description: string; dueDate: string; amount: string }[];
}) {
  return <CommandForm action={reconcileInvoiceBillAction} label={`Vincular conta à fatura de ${cardName}`} submit="Vincular conta existente">
    {values => <>
      <Hidden values={{ invoiceId, month }} />
      <label><span className="field-label">Conta que representa a fatura inteira</span><select name="billId" aria-label="Conta que representa a fatura inteira" required defaultValue={values?.billId ?? ""}>
        <option value="" disabled>Selecione a conta</option>
        {bills.map(bill => <option key={bill.id} value={bill.id}>{bill.description} · {bill.amount} · {bill.dueDate.split("-").reverse().join("/")}</option>)}
      </select></label>
      <Confirmation checked={values?.confirmed === "on"}>Confirmo que a conta selecionada representa esta fatura inteira, e não uma compra avulsa.</Confirmation>
      <p className="field-note">Os pagamentos existentes são preservados. O vínculo evita contar a conta e a fatura duas vezes; não é decidido pelo nome ou pelo valor.</p>
    </>}
  </CommandForm>;
}

export function LinkOfficialForm({ invoiceId, cardName, month, revision, candidates }: {
  invoiceId: string; cardName: string; month: string; revision: number; candidates: { billId: string; amount: string; dueDate: string }[];
}) {
  return <CommandForm action={linkOfficialInvoiceAction} label={`Vincular publicação oficial de ${cardName}`} submit="Vincular fatura oficial">
    {values => <>
      <Hidden values={{ invoiceId, month, revision }} />
      <label><span className="field-label">Fatura oficial correspondente</span><select name="billId" aria-label="Fatura oficial correspondente" required defaultValue={values?.billId ?? ""}>
        <option value="" disabled>Selecione a publicação da API</option>
        {candidates.map(candidate => <option key={candidate.billId} value={candidate.billId}>{candidate.amount} · vencimento {candidate.dueDate.split("-").reverse().join("/")}</option>)}
      </select></label>
      <p className="field-note">A publicação pertence ao mesmo cartão. O total manual permanece prioritário até você optar por usar o valor da API.</p>
    </>}
  </CommandForm>;
}

export function ConfirmCoverageForm({ month, revision }: { month: string; revision: number }) {
  return <CommandForm action={confirmCardCoverageAction} label="Conferir cobertura de cartões" submit="Confirmar todos os cartões">
    {values => <>
      <Hidden values={{ month, revision }} />
      <Confirmation checked={values?.confirmed === "on"}>Confirmo que todos os meus cartões estão cadastrados e suas faturas deste mês estão completas.</Confirmation>
      <p className="field-note">A confirmação considera os cartões cadastrados agora. Cadastrar outro cartão exige nova conferência. O antigo total “Outros cartões” não será somado aos cartões individuais.</p>
    </>}
  </CommandForm>;
}
