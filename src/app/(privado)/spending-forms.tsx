"use client";

import { useActionState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState } from "./actions";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";

export type FormValues = Record<string, string> | undefined;
type Command = (previous: ActionState, form: FormData) => Promise<ActionState>;

export function SpendingFormFooter({ label, removeLabel, state, children }: {
  label: string; removeLabel?: string; state: ActionState; children?: ReactNode;
}) {
  const { pending } = useFormStatus();
  return <>
    <div className="integration-actions"><button type="submit" name="intent" value="save" disabled={pending} aria-busy={pending}>{pending ? "Salvando…" : label}</button>
      {removeLabel ? <button type="submit" className="button-secondary" name="intent" value="remove" disabled={pending} formNoValidate>{removeLabel}</button> : null}
    </div>
    {state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`} role={state.status === "error" ? "alert" : "status"}>
      <span>{state.message} {children}</span>
    </p> : null}
  </>;
}

export function SpendingCommandForm({ action, label, submit, removeLabel, children }: {
  action: Command; label: string; submit: string; removeLabel?: string; children: (values: FormValues) => ReactNode;
}) {
  const [state, run] = useActionState(action, { status: "idle", message: "" } as ActionState);
  return <form action={run} className="finance-form" aria-label={label}>{children(state.values)}
    <SpendingFormFooter label={submit} removeLabel={removeLabel} state={state} />
  </form>;
}

export function SpendingHidden({ values }: { values: Record<string, string | number> }) {
  return Object.entries(values).map(([name, value]) => <input type="hidden" name={name} value={value} key={name} />);
}

export function CategoryField({ value, allowApi = false, forBill = false }: { value?: string; allowApi?: boolean; forBill?: boolean }) {
  return <label><span className="field-label">Categoria de consumo</span><select name="categoryId" aria-label="Categoria de consumo" defaultValue={value ?? (forBill ? "outros" : "sem-categoria")}>
    {allowApi ? <option value="">Usar categoria da API</option> : null}
    {Object.entries(CATEGORY_LABELS).map(([id, label]) => forBill && id === "sem-categoria" ? null : <option key={id} value={id}>{label}</option>)}
  </select></label>;
}

export function SpendingConfirmation({ children, checked = false }: { children: ReactNode; checked?: boolean }) {
  return <label className="spending-confirmation"><input type="checkbox" name="confirmed" required defaultChecked={checked} /><span>{children}</span></label>;
}
