"use client";

import { useActionState, useId } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState } from "./actions";
import { saveProjectionSettlementAction } from "./projection-actions";

const initial: ActionState = { status: "idle", message: "" };

function ProjectionButton() {
  const { pending } = useFormStatus();
  return <button type="submit" className="button-secondary button-small" disabled={pending} aria-busy={pending}>
    {pending ? "Salvando…" : "Salvar projeção"}
  </button>;
}

export function ProjectionSettlementForm({ itemKey, month, label, consideredPaid, revision, fingerprint }: {
  itemKey: string;
  month: string;
  label: string;
  consideredPaid: boolean;
  revision: number;
  fingerprint: string;
}) {
  const [state, action, pending] = useActionState(saveProjectionSettlementAction, initial);
  const noteId = useId();
  return <form action={action} className="finance-form payment-projection-form" aria-label={`Projeção de ${label}`}>
    <input type="hidden" name="key" value={itemKey} />
    <input type="hidden" name="month" value={month} />
    <input type="hidden" name="revision" value={revision} />
    <input type="hidden" name="fingerprint" value={fingerprint} />
    <label className="spending-confirmation">
      <input key={String(consideredPaid)} type="checkbox" name="consideredPaid" value="true"
        defaultChecked={consideredPaid} disabled={pending} aria-describedby={noteId} />
      <span>Pagar neste mês<span className="sr-only">: {label}</span></span>
    </label>
    <p className="field-note" id={noteId}>Desmarque para prever o pagamento no próximo mês.</p>
    <ProjectionButton />
    {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
      role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null}
  </form>;
}
