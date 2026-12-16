"use client";

import { useActionState, useId } from "react";
import { useFormStatus } from "react-dom";
import { saveMonthSettingAction } from "./overview-actions";
import type { ActionState } from "./actions";

const initial: ActionState = { status: "idle", message: "" };

function SettingButtons({ hasValue }: { hasValue: boolean }) {
  const { pending } = useFormStatus();
  return <div className="integration-actions">
    <button type="submit" name="intent" value="save" disabled={pending} aria-busy={pending}>
      {pending ? "Salvando…" : "Salvar valor"}
    </button>
    {hasValue ? <button type="submit" className="button-secondary" name="intent" value="remove" disabled={pending} formNoValidate>
      Remover ajuste
    </button> : null}
  </div>;
}

export function MonthSettingForm({ month, settingKey, label, value, initialAmount, revision = 0, note, description }: {
  month: string;
  settingKey: string;
  label: string;
  value?: string;
  initialAmount?: string;
  revision?: number;
  note: string;
  description?: string | null;
}) {
  const [state, action] = useActionState(saveMonthSettingAction, initial);
  const noteId = useId();
  return <form action={action} className="finance-form" aria-label={label}>
    <input type="hidden" name="month" value={month} />
    <input type="hidden" name="key" value={settingKey} />
    <input type="hidden" name="revision" value={revision} />
    <label>
      <span className="field-label">{label}</span>
      <input name="amount" required inputMode="decimal" maxLength={32} placeholder="0,00"
        defaultValue={state.values?.amount ?? value ?? initialAmount} aria-describedby={noteId} />
    </label>
    <p className="field-note" id={noteId}>{note}</p>
    <label>
      <span className="field-label">Descrição do ajuste <span className="field-note">(opcional)</span></span>
      <textarea name="description" className="finance-textarea" rows={3} maxLength={500}
        defaultValue={state.values?.description ?? description ?? ""}
        placeholder="Ex.: inclui uma despesa extra neste mês" aria-describedby={`${noteId}-description`} />
    </label>
    <p className="field-note" id={`${noteId}-description`}>Até 500 caracteres. A descrição fica no painel e não é enviada à planilha.</p>
    <SettingButtons hasValue={value !== undefined} />
    {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
      role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null}
  </form>;
}
