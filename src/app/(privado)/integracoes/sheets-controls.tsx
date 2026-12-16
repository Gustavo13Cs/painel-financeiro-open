"use client";

import { useActionState, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { signIn } from "next-auth/react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { activateSheetMonthAction, editSheetCellAction, prepareGoogleConnection, registerPlanningBillsAction, syncSheetsAction, type SheetsActionState } from "./actions";

const initial: SheetsActionState = { status: "idle", message: "" };

function Submit({ children }: { children: ReactNode }) {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} aria-busy={pending}>
    {pending ? <LoaderCircle size={16} className="button-spinner" aria-hidden="true" /> : null}
    {pending ? "Conferindo…" : children}
  </button>;
}

function Feedback({ state }: { state: SheetsActionState }) {
  return state.message ? <p className={`form-feedback ${state.status === "error" ? "form-error" : "form-success"}`}
    role={state.status === "error" ? "alert" : "status"}>{state.message}</p> : null;
}

export function ConnectSheetsButton({ disabled = false }: { disabled?: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function connect() {
    setPending(true); setError("");
    try {
      await prepareGoogleConnection();
      await signIn("google", { callbackUrl: "/integracoes" }, {
        scope: "openid https://www.googleapis.com/auth/spreadsheets", access_type: "offline", prompt: "consent",
      });
    } catch { setError("Não foi possível iniciar a autorização. Atualize a página e tente novamente."); setPending(false); }
  }
  return <div><button type="button" onClick={connect} disabled={disabled || pending} aria-busy={pending}>
    {pending ? "Abrindo Google…" : "Autorizar Google Sheets"}</button>
    {error ? <p className="form-error" role="alert">{error}</p> : null}</div>;
}

export function SyncSheetsForm({ sourceId, disabledReason }: {
  sourceId: string;
  disabledReason?: "disconnected" | "inactive";
}) {
  const [state, action] = useActionState(syncSheetsAction, initial);
  const disabledMessage = disabledReason === "inactive"
    ? "Ative um mês no planejamento"
    : "Conecte o Google para sincronizar";
  return <form action={action} className="sync-controls"><input type="hidden" name="sourceId" value={sourceId} />
    {disabledReason ? <button type="button" disabled>{disabledMessage}</button> : <Submit><RefreshCw size={15} aria-hidden="true" /> Sincronizar agora</Submit>}
    <Feedback state={state} /></form>;
}

export function ActivateMonthForm({ sourceId, month, fingerprint }: { sourceId: string; month: string; fingerprint: string }) {
  const [state, action] = useActionState(activateSheetMonthAction, initial);
  return <form action={action} className="finance-form"><input type="hidden" name="sourceId" value={sourceId} />
    <input type="hidden" name="month" value={month} /><input type="hidden" name="fingerprint" value={fingerprint} />
    <Submit>Ativar sincronização deste mês</Submit><Feedback state={state} /></form>;
}

export type EditablePlanCell = {
  sourceId: string; month: string; key: string; label: string; amount: string;
  revision: number; state: string; remoteAmount: string; remoteCents: string; localFormatted: string; remoteFormatted: string;
};

export function EditPlanCell({ cell }: { cell: EditablePlanCell }) {
  const [state, action] = useActionState(editSheetCellAction, initial);
  return <details className="plan-cell-editor"><summary>{cell.state === "conflict" ? "Revisar conflito" : "Editar valor"}</summary>
    <form action={action} className="finance-form" aria-label={`Editar ${cell.label}`}>
      <input type="hidden" name="sourceId" value={cell.sourceId} /><input type="hidden" name="month" value={cell.month} />
      <input type="hidden" name="key" value={cell.key} /><input type="hidden" name="revision" value={cell.revision} />
      <input type="hidden" name="remoteCents" value={cell.remoteCents} />
      {cell.state === "conflict" ? <>
        <p className="field-note">Seu valor: {cell.localFormatted}. No Google: {cell.remoteFormatted}.</p>
        <input type="hidden" name="amount" value={cell.amount} />
        <label><span className="field-label">Qual valor deve permanecer?</span><select name="choice" defaultValue="remote">
          <option value="remote">Usar valor do Google</option><option value="local">Enviar meu valor ao Google</option>
        </select></label>
      </> : <label><span className="field-label">{cell.label} (R$)</span>
        <input name="amount" required inputMode="decimal" maxLength={30} defaultValue={cell.amount} />
        <span className="field-note">Ao salvar, este valor também será enviado à planilha.</span></label>}
      <Submit>{cell.state === "conflict" ? "Confirmar escolha" : "Salvar na planilha"}</Submit><Feedback state={state} />
    </form></details>;
}

export function RegisterPlanningBillsForm({ sourceId }: { sourceId: string }) {
  const [state, action] = useActionState(registerPlanningBillsAction, initial);
  return <details className="subscription-disclosure">
    <summary>Gerar contas mensais com vencimento (Água, Luz, Internet, TV e Parcela do veículo)</summary>
    <form action={action} className="finance-form" aria-label="Gerar contas mensais da planilha">
      <input type="hidden" name="sourceId" value={sourceId} />
      <label>
        <span className="field-label">Dia de vencimento padrão (1 a 28)</span>
        <input name="dueDay" type="number" required min={1} max={28} step={1} defaultValue="10" />
        <span className="field-note">
          Cria uma conta por mês ativado para as colunas positivas e sincronizadas, sem duplicar registros já existentes.
        </span>
      </label>
      <Submit>Gerar e atualizar contas do ano</Submit>
      <Feedback state={state} />
    </form>
  </details>;
}
