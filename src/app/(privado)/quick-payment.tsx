"use client";

import { Check, LoaderCircle, X } from "lucide-react";
import { createContext, useContext, useEffect, useState, useTransition, type ReactNode } from "react";
import { quickPaymentAction, type QuickCommand } from "./quick-payment-action";

type Feedback = { message: string; undo?: QuickCommand; error?: boolean };
const Notify = createContext<(notice: Feedback) => void>(() => {});

async function save(command: QuickCommand, name: string): Promise<Feedback> {
  try {
    const result = await quickPaymentAction(command);
    if (result.error) return { message: result.error, error: true };
    if (command.intent === "undo") return { message: "Marcação desfeita." };
    if (command.intent === "unmark-signal") return { message: "Marcação visual removida." };
    if (command.intent === "mark-signal") {
      return {
        message: `${name} · Marcado como pago (aguardando confirmação da API).`,
        undo: result.undo ?? { intent: "unmark-signal", kind: "card-signal", cardId: command.cardId, month: command.month },
      };
    }
    if (command.kind === "forecast") {
      return { message: `${name} · Pagamento registrado.`, undo: result.undo };
    }
    const { id, kind, idempotencyKey } = command;
    return { message: `${name} · Pagamento registrado.`, undo: { intent: "undo", id, kind, idempotencyKey } };
  } catch {
    return { message: "Não foi possível confirmar a alteração. Atualize a lista para conferir.", error: true };
  }
}

// An overdue item can leave the list, or the last payment can advance the default month.
export function PaymentFeedback({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<Feedback | null>(null);
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    if (!notice || pending || notice.error) return;
    const timeout = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(timeout);
  }, [notice, pending]);
  const undo = notice?.undo;
  return (
    <Notify.Provider value={setNotice}>
      {children}
      {notice && (
        <div className="payment-notice">
          <span role={notice.error ? "alert" : "status"}>{notice.message}</span>
          {undo && <button type="button" disabled={pending} onClick={() => startTransition(async () => {
            const result = await save(undo, "");
            setNotice(current => current === notice ? result : current);
          })}>{pending ? "Desfazendo…" : "Desfazer"}</button>}
          <button type="button" aria-label="Fechar aviso" onClick={() => setNotice(null)}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </Notify.Provider>
  );
}

export function QuickPayment({ command, name, amount }: { command: QuickCommand; name: string; amount?: string }) {
  const notify = useContext(Notify);
  const [pending, startTransition] = useTransition();
  const checked = command.intent === "undo" || command.intent === "unmark-signal";
  const isSignal = command.kind === "card-signal";
  const amountSuffix = amount ? ` · ${amount}` : "";
  const label = isSignal
    ? checked
      ? `Remover marcação visual de ${name}`
      : `Marcar como pago (aguardando API) · ${name}${amountSuffix}`
    : checked
      ? `Desfazer pagamento de ${name}${amountSuffix}`
      : `Marcar como pago hoje · ${name}${amountSuffix}`;
  return (
    <button type="button" role="checkbox" aria-checked={checked} aria-label={label} title={label}
      aria-busy={pending} disabled={pending} className={`payment-check${isSignal ? " is-signal" : ""}`}
      onClick={() => startTransition(async () => notify(await save(command, name)))}>
      {pending ? <LoaderCircle size={23} aria-hidden="true" /> :
        <span aria-hidden="true">{checked && <Check size={16} strokeWidth={3} />}</span>}
    </button>
  );
}
