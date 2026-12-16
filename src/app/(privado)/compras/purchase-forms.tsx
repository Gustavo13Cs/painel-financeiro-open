"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { createDirectPurchaseAction, type ActionState, type DirectPurchaseState } from "../actions";
import { createPurchaseAction, editPurchaseAction, setPurchaseAdjustmentAction, linkManualPurchaseAction } from "./actions";
import { CategoryField, SpendingCommandForm, SpendingConfirmation, SpendingFormFooter, SpendingHidden } from "../spending-forms";

export type ManualPurchaseFields = { id: string; cardId: string; description: string; amount: string; categoryId: string; purchaseDate: string; month: string; status: string; kind: string; revision: number };
export type AdjustmentFields = { amount: string; categoryId: string; month: string; status: string; kind: string };

const initial: ActionState = { status: "idle", message: "" };

export function ManualPurchaseForm({ cards, month, today, operationKey, purchase }: {
  cards: { id: string; name: string }[]; month: string; today: string; operationKey: string; purchase?: ManualPurchaseFields;
}) {
  const [withoutCard, setWithoutCard] = useState(cards.length === 0);
  const direct = !purchase && (withoutCard || cards.length === 0);
  const [cardState, cardAction, cardPending] = useActionState(purchase ? editPurchaseAction : createPurchaseAction, initial);
  const [billState, billAction, billPending] = useActionState<DirectPurchaseState, FormData>(createDirectPurchaseAction, initial);
  const state = direct ? billState : cardState;
  const { values } = state;
  return <>
    {!purchase && cards.length > 0 ? (
      <fieldset className="purchase-method" disabled={billPending || cardPending}>
        <legend className="field-label">Como foi a compra?</legend>
        <label><input type="radio" name="method" value="card" checked={!direct} onChange={() => setWithoutCard(false)} />No cartão</label>
        <label><input type="radio" name="method" value="direct" checked={direct} onChange={() => setWithoutCard(true)} />Sem cartão</label>
      </fieldset>
    ) : null}
    <form className="finance-form" action={direct ? billAction : cardAction}
      aria-label={purchase ? `Editar compra ${purchase.description}` : "Registrar compra manual"}>
      <SpendingHidden values={purchase ? { origin: "manual", id: purchase.id, revision: purchase.revision } : { idempotencyKey: operationKey }} />
      <label><span className="field-label">Descrição da compra</span><input name="description" required maxLength={160} defaultValue={values?.description ?? purchase?.description} placeholder="Ex.: mercado da semana" /></label>
      {direct ? (
        <label key="payee"><span className="field-label">A quem pagar (opcional)</span>
          <input name="payee" maxLength={100} defaultValue={values?.payee} placeholder="Nome de quem vai receber" />
        </label>
      ) : (
        <label key="card"><span className="field-label">Cartão</span><select name="cardId" aria-label="Cartão" required defaultValue={values?.cardId ?? purchase?.cardId ?? cards[0]?.id}>
          {cards.map(card => <option key={card.id} value={card.id}>{card.name}</option>)}
        </select></label>
      )}
      <div className="spending-form-pair">
        <label><span className="field-label">Valor (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} placeholder="0,00" defaultValue={values?.amount ?? purchase?.amount} /></label>
        {direct ? <CategoryField forBill key={values?.categoryId} value={values?.categoryId} /> : (
          <label><span className="field-label">Tipo de lançamento</span><select name="kind" aria-label="Tipo de lançamento" defaultValue={values?.kind ?? purchase?.kind ?? "purchase"}><option value="purchase">Compra</option><option value="refund">Estorno</option></select></label>
        )}
      </div>
      {!direct ? <CategoryField value={values?.categoryId ?? purchase?.categoryId} /> : null}
      <div className="spending-form-pair">
        <label><span className="field-label">Data da compra</span><input name="purchaseDate" type="date" required max={direct ? today : undefined} defaultValue={values?.purchaseDate ?? purchase?.purchaseDate ?? today} /></label>
        {direct ? (
          <label key="due"><span className="field-label">Vencimento</span><input name="dueDate" type="date" required defaultValue={values?.dueDate} aria-describedby="direct-due-note" /></label>
        ) : (
          <label key="month"><span className="field-label">Mês da fatura</span><input name="month" type="month" required defaultValue={values?.month ?? purchase?.month ?? month} /></label>
        )}
      </div>
      {direct ? (
        <p className="field-note" id="direct-due-note">Use como vencimento a data combinada para pagar. A compra entra no orçamento desse mês e fica em aberto em Contas até você registrar o pagamento.</p>
      ) : <>
        <label><span className="field-label">Confirmação do gasto</span><select name="status" aria-label="Confirmação do gasto" defaultValue={values?.status ?? purchase?.status ?? "POSTED"}>
          <option value="POSTED">Confirmado — incluir no realizado</option><option value="PENDING">Pendente — ainda não incluir</option>
        </select></label>
        <p className="field-note">A compra acompanha o mês da fatura e não altera o total dela. Informe estornos com valor positivo. Se a compra aparecer depois na integração, concilie os registros.</p>
      </>}
      <SpendingFormFooter label={purchase ? "Salvar compra" : "Registrar compra"} state={state}>
        {direct && billState.billMonth ? <Link className="text-link" href={`/contas?mes=${billState.billMonth}#registered-bills`}>Ver em Contas</Link> : null}
      </SpendingFormFooter>
    </form>
  </>;
}

export function PurchaseAdjustmentForm({ id, sourceId, accountId, revision, description, adjustment, active }: {
  id: string; sourceId: string; accountId: string; revision: number; description: string; adjustment: AdjustmentFields; active: boolean;
}) {
  return <SpendingCommandForm action={setPurchaseAdjustmentAction} label={`Ajustar lançamento ${description}`} submit="Salvar ajustes locais" removeLabel={active ? "Voltar aos dados da API" : undefined}>
    {values => <>
      <SpendingHidden values={{ origin: "api", id, transactionId: id, sourceId, accountId, revision }} />
      <p className="field-note">Campos vazios seguem a integração. Preencha somente o que deseja corrigir; zero é um ajuste explícito.</p>
      <CategoryField allowApi value={values?.categoryId ?? adjustment.categoryId} />
      <label><span className="field-label">Valor manual (R$)</span><input name="amount" inputMode="decimal" maxLength={32} placeholder="Usar valor da API" defaultValue={values?.amount ?? adjustment.amount} /></label>
      <label><span className="field-label">Competência manual</span><input name="month" type="month" defaultValue={values?.month ?? adjustment.month} /></label>
      <label><span className="field-label">Status manual</span><select name="status" aria-label="Status manual" defaultValue={values?.status ?? adjustment.status}>
        <option value="">Usar status da API</option><option value="POSTED">Confirmado</option><option value="PENDING">Pendente</option>
      </select></label>
      <label><span className="field-label">Natureza manual</span><select name="kind" aria-label="Natureza manual" defaultValue={values?.kind ?? adjustment.kind}>
        <option value="">Usar natureza da API</option><option value="purchase">Compra</option><option value="refund">Estorno</option><option value="payment">Pagamento — fora do consumo</option><option value="unknown">A conferir</option>
      </select></label>
      <p className="field-note">Ao preencher um valor, escolha Compra, Estorno ou Pagamento na natureza manual. Confirmar um lançamento exige uma competência conhecida; categoria ou previsão de fatura não comprovam o gasto.</p>
    </>}
  </SpendingCommandForm>;
}

export function LinkManualPurchaseForm({ id, sourceId, accountId, revision, description, candidates }: {
  id: string; sourceId: string; accountId: string; revision: number; description: string; candidates: { id: string; label: string }[];
}) {
  return <SpendingCommandForm action={linkManualPurchaseAction} label={`Conciliar compra ${description}`} submit="Vincular à compra manual">
    {values => <>
      <SpendingHidden values={{ origin: "api", id, transactionId: id, sourceId, accountId, revision }} />
      <label><span className="field-label">Compra manual correspondente</span><select name="manualId" aria-label="Compra manual correspondente" required defaultValue={values?.manualId ?? ""}>
        <option value="" disabled>Selecione o mesmo lançamento</option>{candidates.map(candidate => <option value={candidate.id} key={candidate.id}>{candidate.label}</option>)}
      </select></label>
      <SpendingConfirmation checked={values?.confirmed === "on"}>Confirmo que os dois registros representam a mesma compra.</SpendingConfirmation>
      <p className="field-note">Os ajustes manuais são preservados e a compra entra uma única vez no consumo. O vínculo não é sugerido pelo nome ou pelo valor.</p>
    </>}
  </SpendingCommandForm>;
}
