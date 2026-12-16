"use client";

import { useActionState, useId, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { setExpectedClosingDateAction, syncBankAction, type BankActionState } from "./actions";

const initial: BankActionState = { status: "idle", message: "" };

function Submit({ children, pendingLabel, refresh = false }: { children: ReactNode; pendingLabel: string; refresh?: boolean }) {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} aria-busy={pending}>
    {pending
      ? <LoaderCircle size={16} className="button-spinner" aria-hidden="true" />
      : refresh ? <RefreshCw size={16} aria-hidden="true" /> : null}
    {pending ? pendingLabel : children}
  </button>;
}

export function SyncBankForm({ sourceId, disabled = false, purchases = false }: {
  sourceId: string; disabled?: boolean; purchases?: boolean;
}) {
  const [state, action, pending] = useActionState(syncBankAction, initial);
  return <form action={action} className="sync-controls bank-sync">
    <input type="hidden" name="sourceId" value={sourceId} />
    {disabled ? <button type="button" disabled>Configure a conexão para consultar</button>
      : <Submit pendingLabel="Consultando…" refresh>{purchases ? "Atualizar compras" : "Consultar faturas"}</Submit>}
    {!pending && state.message ? <span className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
      role={state.status === "error" ? "alert" : "status"}>{state.message}</span> : null}
  </form>;
}

export function ExpectedClosingDateForm({ sourceId, accountId, accountLabel, periodKey, defaultDate }: {
  sourceId: string; accountId: string; accountLabel: string; periodKey: string; defaultDate: string | null;
}) {
  const [state, action] = useActionState(setExpectedClosingDateAction, initial);
  const field = useId();
  return <details className="bank-closing-editor"><summary>{defaultDate ? "Alterar previsão" : "Informar previsão"}</summary>
    <form action={action} className="finance-form" aria-label={`Prever fechamento de ${accountLabel}`}>
      <input type="hidden" name="sourceId" value={sourceId} /><input type="hidden" name="accountId" value={accountId} />
      <input type="hidden" name="periodKey" value={periodKey} />
      <label htmlFor={field}><span className="field-label">Fechamento previsto</span>
        <input id={field} name="expectedClosingDate" type="date" defaultValue={defaultDate ?? ""} aria-describedby={`${field}-note`} />
      </label>
      <p className="field-note" id={`${field}-note`}>Informado por você; dados oficiais prevalecem. Deixe em branco para remover a previsão.</p>
      <Submit pendingLabel="Salvando…">Salvar previsão</Submit>
      {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
        role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null}
    </form>
  </details>;
}
