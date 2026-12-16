"use client";

import { useActionState, useId, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import {
  Check,
  CircleAlert,
  CircleCheck,
  LoaderCircle,
  Plus,
} from "lucide-react";
import {
  addIncomeAction,
  createBillAction,
  deleteBillAction,
  payBillAction,
  resolvePlanningBillReviewAction,
  updateBillAction,
  type ActionState,
} from "./actions";

const initial: ActionState = { status: "idle", message: "" };
const categories = [
  ["moradia", "Moradia"],
  ["alimentacao", "Alimentação"],
  ["transporte", "Transporte"],
  ["saude", "Saúde"],
  ["educacao", "Educação"],
  ["lazer", "Lazer"],
  ["outros", "Outros"],
];
const planLineOptions = [
  ["doacoes", "Doações"],
  ["outros", "Outros"],
  ["agua", "Água"],
  ["luz", "Luz"],
  ["internet", "Internet"],
  ["tv", "TV"],
  ["parcela-veiculo", "Parcela do veículo"],
];

function Submit({
  children,
  confirmation = false,
}: {
  children: ReactNode;
  confirmation?: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending}>
      {pending ? (
        <LoaderCircle size={18} className="button-spinner" aria-hidden="true" />
      ) : confirmation ? (
        <Check size={18} aria-hidden="true" />
      ) : (
        <Plus size={18} aria-hidden="true" />
      )}
      <span>{pending ? "Salvando…" : children}</span>
    </button>
  );
}

function Feedback({ state }: { state: ActionState }) {
  if (!state.message) return null;
  const error = state.status === "error";
  const Icon = error ? CircleAlert : CircleCheck;
  return (
    <p
      className={`form-feedback ${error ? "form-error" : "form-success"}`}
      role={error ? "alert" : "status"}
    >
      <Icon size={18} aria-hidden="true" />
      <span>{state.message}</span>
    </p>
  );
}

function BillRepetitionFields({ values }: { values?: Record<string, string> }) {
  const defaultRepetition = values?.repetition === "count" || values?.repetition === "until" ? values.repetition : "none";
  const [repetition, setRepetition] = useState(defaultRepetition);
  return <>
    <label>
      <span className="field-label">Repetição</span>
      <select name="repetition" aria-label="Repetição" defaultValue={defaultRepetition} onChange={event => setRepetition(event.target.value)}>
        <option value="none">Não repetir</option>
        <option value="count">Repetir mensalmente por quantidade</option>
        <option value="until">Repetir mensalmente até um mês</option>
      </select>
    </label>
    {repetition === "count" ? <label>
      <span className="field-label">Quantidade de parcelas</span>
      <input name="occurrenceCount" type="number" required min={1} max={60} step={1}
        defaultValue={values?.occurrenceCount ?? "2"} />
    </label> : null}
    {repetition === "until" ? <label>
      <span className="field-label">Último mês de vencimento</span>
      <input name="untilMonth" type="month" required defaultValue={values?.untilMonth} />
    </label> : null}
    {repetition !== "none" ? <p className="field-note">
      Informe o valor de cada mês. O primeiro vencimento já conta na quantidade e o mês final está incluído.
      Até 60 contas serão cadastradas, cada uma com seu próprio vencimento e pagamento.
      Em meses mais curtos, usamos o último dia e retomamos o dia original no mês seguinte.
    </p> : null}
  </>;
}

export function BillForm({
  defaultDueDate,
  operationKey,
}: {
  defaultDueDate: string;
  operationKey: string;
}) {
  const [state, action] = useActionState(createBillAction, initial);
  const dueField = useId();
  return (
    <form action={action} className="finance-form" aria-label="Cadastrar conta">
      <input type="hidden" name="idempotencyKey" value={operationKey} />
      <label>
        <span className="field-label">Descrição</span>
        <input
          name="description"
          required
          maxLength={160}
          defaultValue={state.values?.description}
          placeholder="Ex.: aluguel"
        />
      </label>
      <label>
        <span className="field-label">Categoria</span>
        <select
          name="categoryId"
          defaultValue={state.values?.categoryId ?? "outros"}
        >
          {categories.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span className="field-label">Valor previsto (R$)</span>
        <input
          name="amount"
          required
          inputMode="decimal"
          placeholder="0,00"
          defaultValue={state.values?.amount}
        />
      </label>
      <label>
        <span className="field-label" id={`${dueField}-label`}>
          Vencimento
        </span>
        <input
          name="dueDate"
          type="date"
          required
          aria-labelledby={`${dueField}-label`}
          aria-describedby={`${dueField}-note`}
          defaultValue={state.values?.dueDate ?? defaultDueDate}
        />
        <span className="field-note" id={`${dueField}-note`}>
          A conta pertence ao mês do vencimento, mesmo que seja paga depois.
        </span>
      </label>
      <BillRepetitionFields key={`${operationKey}:${JSON.stringify(state)}`} values={state.values} />
      <label>
        <span className="field-label">Linha da planilha (opcional, desde 2027)</span>
        <select name="planKey" defaultValue={state.values?.planKey ?? ""}>
          <option value="">Sem vínculo (despesa adicional)</option>
          {planLineOptions.map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
        <span className="field-note">
          Use para dar vencimento a uma linha prevista (como Doações ou Outros) sem somá-la duas vezes no orçamento.
        </span>
      </label>
      <Submit>Cadastrar conta</Submit>
      <Feedback state={state} />
    </form>
  );
}

export function EditBillForm({
  bill,
}: {
  bill: {
    id: string;
    description: string;
    categoryId: string;
    defaultAmount: string;
    dueDate: string;
    purchase?: { purchaseDate: string; payee: string | null };
    today: string;
    hasPayments: boolean;
  };
}) {
  const [editState, editAction] = useActionState(updateBillAction, initial);
  const [reviewState, reviewAction] = useActionState(resolvePlanningBillReviewAction, initial);
  const [deleteState, deleteAction] = useActionState(deleteBillAction, initial);
  return (
    <div className="bill-management-forms">
      <form action={editAction} className="finance-form" aria-label="Editar conta">
        <input type="hidden" name="billId" value={bill.id} />
        <label>
          <span className="field-label">Descrição da conta</span>
          <input
            name="description"
            required
            maxLength={160}
            defaultValue={editState.values?.description ?? bill.description}
          />
        </label>
        {bill.purchase ? (
          <div className="form-fields-payment">
            <label>
              <span className="field-label">A quem pagar (opcional)</span>
              <input name="payee" maxLength={100} defaultValue={editState.values?.payee ?? bill.purchase.payee ?? ""} />
            </label>
            <label>
              <span className="field-label">Data da compra</span>
              <input name="purchaseDate" type="date" required max={bill.today}
                defaultValue={editState.values?.purchaseDate ?? bill.purchase.purchaseDate} />
            </label>
          </div>
        ) : null}
        <label>
          <span className="field-label">Categoria da conta</span>
          <select name="categoryId" defaultValue={editState.values?.categoryId ?? bill.categoryId}>
            {categories.map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        </label>
        <div className="form-fields-payment">
          <label>
            <span className="field-label">Valor previsto (R$)</span>
            <input
              name="amount"
              required
              inputMode="decimal"
              defaultValue={editState.values?.amount ?? bill.defaultAmount}
            />
          </label>
          <label>
            <span className="field-label">Data de vencimento</span>
            <input
              name="dueDate"
              type="date"
              required
              defaultValue={editState.values?.dueDate ?? bill.dueDate}
            />
          </label>
        </div>
        {bill.dueDate >= "2027-01-01" ? (
          <label>
            <span className="field-label">Vínculo com a planilha</span>
            <select name="planKeyMode" defaultValue={editState.values?.planKeyMode ?? "preserve"}>
              <option value="preserve">Manter vínculo atual</option>
              <option value="none">Sem vínculo (despesa adicional)</option>
              {planLineOptions.map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </label>
        ) : (
          <input type="hidden" name="planKeyMode" value="preserve" />
        )}
        {bill.purchase ? (
          <p className="field-note">Se mudar o valor, o mês do vencimento ou o vínculo com a planilha, confirme o gasto novamente em Análises.</p>
        ) : (
          <label className="checkbox-field">
            <input
              type="checkbox"
              name="applyToFutureSeries"
              defaultChecked={editState.values?.applyToFutureSeries === "on"}
            />
            <span>Aplicar valor e categoria também às próximas contas sem pagamento desta repetição, se houver</span>
          </label>
        )}
        <Submit confirmation>Salvar alterações</Submit>
        <Feedback state={editState} />
      </form>
      {!bill.purchase && bill.dueDate >= "2027-01-01" ? (
        <details className="subscription-disclosure">
          <summary>Resolver divergência com a planilha</summary>
          <form action={reviewAction} className="finance-form" aria-label="Resolver divergência da planilha">
            <input type="hidden" name="billId" value={bill.id} />
            <label>
              <span className="field-label">Qual valor deve prevalecer?</span>
              <select name="choice" defaultValue={reviewState.values?.choice ?? "keep-bill"}>
                <option value="keep-bill">Manter o valor atual desta conta e encerrar aviso</option>
                <option value="use-sheet">Atualizar a conta com o valor atual da planilha</option>
              </select>
            </label>
            <Submit confirmation>Confirmar revisão</Submit>
            <Feedback state={reviewState} />
          </form>
        </details>
      ) : null}
      {!bill.hasPayments ? (
        <details className="subscription-disclosure">
          <summary>Excluir conta sem pagamentos</summary>
          <form action={deleteAction} className="finance-form" aria-label="Excluir conta">
            <input type="hidden" name="billId" value={bill.id} />
            {!bill.purchase ? <label className="checkbox-field">
              <input
                type="checkbox"
                name="applyToFutureSeries"
                defaultChecked={deleteState.values?.applyToFutureSeries === "on"}
              />
              <span>Excluir também as próximas contas sem pagamento desta repetição, se houver</span>
            </label> : null}
            <label className="checkbox-field">
              <input type="checkbox" name="confirmDelete" required />
              <span>Confirmo que desejo remover esta conta</span>
            </label>
            <Submit confirmation>Excluir conta</Submit>
            <Feedback state={deleteState} />
          </form>
        </details>
      ) : (
        <p className="field-note">Contas com pagamentos registrados mantêm seu histórico e não podem ser excluídas.</p>
      )}
    </div>
  );
}

export function IncomeForm({
  month,
  operationKey,
}: {
  month: string;
  operationKey: string;
}) {
  const [state, action] = useActionState(addIncomeAction, initial);
  return (
    <form
      action={action}
      className="finance-form"
      aria-label="Registrar entrada"
    >
      <input type="hidden" name="idempotencyKey" value={operationKey} />
      {month >= "2027-01" ? <label>
        <span className="field-label">Destino da entrada</span>
        <select name="kind" defaultValue={state.values?.kind ?? "extra"}>
          <option value="extra">Extra — enviar à planilha</option>
          <option value="manual">Entrada adicional somente no painel</option>
        </select>
        <span className="field-note">Extras atualizam Ganhos Extras. Não registre novamente o salário ou receitas que já estão na planilha.</span>
      </label> : <input type="hidden" name="kind" value="manual" />}
      <label>
        <span className="field-label">Descrição da entrada</span>
        <input
          name="description"
          required
          maxLength={160}
          defaultValue={state.values?.description}
          placeholder={month >= "2027-01" ? "Ex.: trabalho extra" : "Ex.: salário"}
        />
      </label>
      <label>
        <span className="field-label">Valor da entrada (R$)</span>
        <input
          name="amount"
          required
          inputMode="decimal"
          defaultValue={state.values?.amount}
          placeholder="0,00"
        />
      </label>
      <input type="hidden" name="month" value={month} />
      <p className="field-note">
        Registrada no mês selecionado. Nenhuma movimentação é feita na sua conta
        bancária.
      </p>
      <Submit>Registrar entrada</Submit>
      <Feedback state={state} />
    </form>
  );
}

export function PaymentForm({
  billId,
  defaultAmount,
  today,
  operationKey,
}: {
  billId: string;
  defaultAmount: string;
  today: string;
  operationKey: string;
}) {
  const [state, action] = useActionState(payBillAction, initial);
  return (
    <form
      action={action}
      className="finance-form payment-form"
      aria-label="Registrar pagamento"
    >
      <input type="hidden" name="billId" value={billId} />
      <input type="hidden" name="idempotencyKey" value={operationKey} />
      <div className="form-fields-payment">
        <label>
          <span className="field-label">Valor pago (R$)</span>
          <input
            name="amount"
            required
            inputMode="decimal"
            defaultValue={state.values?.amount ?? defaultAmount}
          />
        </label>
        <label>
          <span className="field-label">Data do pagamento</span>
          <input
            name="paidOn"
            type="date"
            required
            max={today}
            defaultValue={state.values?.paidOn ?? today}
          />
        </label>
      </div>
      <p className="field-note">
        Registre o pagamento realizado na instituição.
      </p>
      <Submit confirmation>Confirmar registro</Submit>
      <Feedback state={state} />
    </form>
  );
}
