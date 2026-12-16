"use client";

import Link from "next/link";
import { ArrowDownLeft, Pencil } from "lucide-react";
import { startTransition, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { useFormStatus } from "react-dom";
import { setSalaryAction, type ActionState } from "../actions";

type Salary = {
  sourceId: string;
  revision: number;
  writable: boolean;
  state: "synced" | "pending" | "conflict";
  amount: string;
  otherIncome: string;
  range: { fingerprint: string; count: number; lastMonth: string; skipped: number } | null;
};

const monthLabel = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });
function formatMonth(month: string) {
  return monthLabel.format(new Date(`${month}-01T00:00:00Z`));
}

function SalaryControls({ salary, month, contextId, inputRef, cancel }: {
  salary: Salary;
  month: string;
  contextId: string;
  inputRef: Ref<HTMLInputElement>;
  cancel: () => void;
}) {
  const { pending } = useFormStatus();
  const [amount, setAmount] = useState(salary.amount);
  const [following, setFollowing] = useState(false);
  const { range } = salary;
  const hasFollowing = range && range.count > 1;
  return (
    <>
      <input type="hidden" name="fingerprint" value={range?.fingerprint ?? ""} />
      <div className="salary-context" id={contextId}>
        <strong>Salário de {formatMonth(month)}</strong>
        <p>O novo valor será enviado à planilha. As outras entradas de {salary.otherIncome} continuam iguais.</p>
      </div>
      <label>
        <span className="field-label">Salário do mês (R$)</span>
        <input ref={inputRef} autoFocus required name="amount" inputMode="decimal" autoComplete="off" maxLength={32}
          value={amount} onChange={event => setAmount(event.target.value)} readOnly={pending}
          onFocus={event => event.currentTarget.form?.scrollIntoView({ block: "nearest" })}
          aria-describedby={contextId} />
      </label>
      <fieldset className="salary-scope" disabled={pending}>
        <legend className="field-label">Aplicar a</legend>
        <label>
          <input type="radio" name="scope" value="month" checked={!following} onChange={() => setFollowing(false)} />
          Só este mês
        </label>
        <label>
          <input type="radio" name="scope" value="following" checked={following} onChange={() => setFollowing(true)}
            disabled={!hasFollowing} aria-describedby={`${contextId}-range`} />
          Este mês e os seguintes
        </label>
      </fieldset>
      <div className="salary-buttons">
        <button type="submit" disabled={pending} aria-busy={pending}>{pending ? "Salvando…" : "Salvar salário"}</button>
        <button type="button" className="button-secondary" onClick={cancel} disabled={pending}>Cancelar</button>
      </div>
      <p id={`${contextId}-range`} className="salary-range" aria-live="polite">
        {!hasFollowing ? "Não há outros meses editáveis no planejamento."
          : following ? `O valor será aplicado a ${range.count} meses do planejamento, até ${formatMonth(range.lastMonth)}.` : null}
        {following && range?.skipped ? (range.skipped === 1 ? " 1 mês protegido ou em conflito ficará de fora."
          : ` ${range.skipped} meses protegidos ou em conflito ficarão de fora.`) : null}
      </p>
    </>
  );
}

export function SummaryLedger({ month, income, salary, children }: {
  month: string;
  income: string;
  salary?: Salary;
  children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<Salary | null>(null);
  const [feedback, setFeedback] = useState<ActionState | null>(null);
  const editable = salary?.writable && salary.state !== "conflict";
  const open = editable && draft !== null;

  function close(result: ActionState | null) {
    setDraft(null);
    setFeedback(result);
    trigger.current?.focus();
  }

  async function save(data: FormData) {
    const result = await setSalaryAction(data);
    // Keep confirmation and the revalidated monthly totals in the same transition.
    startTransition(() => {
      if (result.status === "success") close(result);
      else setFeedback(result);
    });
  }

  return (
    <>
      <dl className={open ? "summary-ledger salary-open" : "summary-ledger"}>
        <div>
          <dt className="income-heading">
            Entradas do mês
            {editable ? (
              <button type="button" className="button-quiet salary-trigger" ref={trigger}
                aria-expanded={open} aria-controls={open ? id : undefined}
                onClick={() => {
                  if (open) input.current?.focus();
                  else { setFeedback(null); setDraft(salary); }
                }}>
                <Pencil size={14} aria-hidden="true" />
                <span>Editar salário</span>
              </button>
            ) : salary ? (
              <Link className="salary-review" href={`/planejamento?mes=${month}`}>
                {salary.state === "conflict" ? "Revisar salário" : "Salário protegido"}
              </Link>
            ) : <ArrowDownLeft size={18} aria-hidden="true" />}
          </dt>
          <dd>{income}</dd>
        </div>
        {children}
      </dl>
      {open && (
        <form className="salary-editor" id={id} action={save} aria-label="Editar salário"
          onReset={event => event.preventDefault()}>
          <input type="hidden" name="sourceId" value={draft.sourceId} />
          <input type="hidden" name="month" value={month} />
          <input type="hidden" name="revision" value={draft.revision} />
          <SalaryControls salary={draft} month={month} inputRef={input} contextId={`${id}-context`} cancel={() => close(null)} />
        </form>
      )}
      {feedback && (
        <p className={`salary-feedback form-${feedback.status}`} role={feedback.status === "error" ? "alert" : "status"}>
          {feedback.message}
        </p>
      )}
    </>
  );
}
