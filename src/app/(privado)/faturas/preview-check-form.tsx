"use client";

import { useActionState, useId } from "react";
import { useFormStatus } from "react-dom";
import { savePreviewCheckAction, type PreviewCheckState } from "./preview-check-actions";

const initial: PreviewCheckState = { status: "idle", message: "" };
function Buttons({ canSave, hasCheck }: { canSave: boolean; hasCheck: boolean }) {
  const { pending } = useFormStatus();
  return <div className="integration-actions">
    {canSave ? <button type="submit" name="intent" value="save" disabled={pending} aria-busy={pending}>{pending ? "Salvando…" : "Salvar total conferido"}</button> : null}
    {hasCheck ? <button type="submit" name="intent" value="remove" className="button-secondary" formNoValidate disabled={pending} aria-busy={pending}>Remover conferência</button> : null}
  </div>;
}

export function PreviewCheckForm({ sourceId, accountId, accountLabel, periodKey, expectedVersion, expectedFingerprint, revision, amount, today, canSave, hasCheck }: {
  sourceId: string; accountId: string; accountLabel: string; periodKey: string; expectedVersion: number; expectedFingerprint: string;
  revision: number; amount: string; today: string; canSave: boolean; hasCheck: boolean;
}) {
  const [state, action] = useActionState(savePreviewCheckAction, initial);
  const id = useId();
  return <form action={action} className="finance-form" aria-label={`Conferir total de ${accountLabel}`}>
    <input type="hidden" name="sourceId" value={sourceId} /><input type="hidden" name="accountId" value={accountId} />
    <input type="hidden" name="periodKey" value={periodKey} /><input type="hidden" name="expectedVersion" value={expectedVersion} />
    <input type="hidden" name="expectedFingerprint" value={expectedFingerprint} /><input type="hidden" name="revision" value={revision} />
    {canSave ? <>
      <label><span className="field-label">Total no aplicativo (R$)</span><input name="total" required inputMode="decimal" maxLength={32}
        defaultValue={state.values?.total ?? amount} /></label>
      <label><span className="field-label">Data da conferência</span><input name="checkedOn" type="date" required max={today}
        defaultValue={state.values?.checkedOn ?? today} /></label>
      <label className="spending-confirmation" htmlFor={id}><input key={expectedFingerprint} id={id} type="checkbox" name="confirmed" required />
        <span>Conferi este total no aplicativo da instituição.</span>
      </label>
      <p className="field-note">Informe o total atual desta fatura no aplicativo. A conferência não registra compra nem pagamento; mudanças nos lançamentos ou no parcial recebido pedem nova conferência.</p>
    </> : <p className="field-note">A prévia ou a conexão precisa ser atualizada antes de conferir outro total.</p>}
    <Buttons canSave={canSave} hasCheck={hasCheck} />
    {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
      role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null}
  </form>;
}
