import { redirect } from "next/navigation";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CalendarDays,
  CircleAlert,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";
import { Brand } from "@/components/ui/brand";
import {
  getOwnerContext,
  isAuthenticationConfigured,
} from "@/server/auth/owner";
import { SignInButton } from "./sign-in-button";

export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  if (await getOwnerContext()) redirect("/painel");
  const available = isAuthenticationConfigured();
  const hasError = Boolean((await searchParams).error);
  return (
    <main className="entry-page">
      <section className="entry-story" aria-labelledby="entry-title">
        <div className="brand">
          <Brand />
        </div>
        <div className="entry-story-content">
          <h1 id="entry-title">
            Seu mês,
            <br />
            com clareza.
          </h1>
          <p>Orçamento, contas e vencimentos em um espaço só seu.</p>
          <div className="entry-ledger">
            <div className="entry-ledger-heading">
              <span>Um lugar para organizar o mês</span>
              <CalendarDays size={17} aria-hidden="true" />
            </div>
            <div className="entry-ledger-row">
              <span className="entry-ledger-icon">
                <ArrowDownLeft size={19} aria-hidden="true" />
              </span>
              <div>
                <strong>Entradas</strong>
                <span>O que compõe seu orçamento</span>
              </div>
              <span className="entry-ledger-rule" />
            </div>
            <div className="entry-ledger-row">
              <span className="entry-ledger-icon">
                <ArrowUpRight size={19} aria-hidden="true" />
              </span>
              <div>
                <strong>Contas e vencimentos</strong>
                <span>O que precisa ser acompanhado</span>
              </div>
              <span className="entry-ledger-rule short" />
            </div>
            <div className="entry-ledger-total">
              <span>Mais contexto para suas decisões.</span>
              <ShieldCheck size={17} aria-hidden="true" />
            </div>
          </div>
        </div>
        <p className="entry-story-footer">
          Planejamento pessoal. Pagamentos feitos nas suas instituições.
        </p>
      </section>
      <section className="entry-access" aria-labelledby="access-title">
        <div className="entry-access-inner">
          <div className="entry-lock" aria-hidden="true">
            <LockKeyhole size={24} strokeWidth={1.5} />
          </div>
          <h2 id="access-title">Acesse seu painel</h2>
          <p className="entry-access-description">
            Entre com sua conta Google autorizada para acompanhar seu mês.
          </p>
          {hasError && (
            <p className="form-error entry-alert" role="alert">
              <CircleAlert size={18} aria-hidden="true" />
              <span>
                Não foi possível concluir o acesso. Verifique a conta autorizada
                e tente novamente.
              </span>
            </p>
          )}
          {available ? (
            <SignInButton />
          ) : (
            <p className="notice entry-alert" role="status">
              <CircleAlert size={18} aria-hidden="true" />
              <span>
                O acesso ainda não está disponível. Tente novamente mais tarde.
              </span>
            </p>
          )}
          <div className="entry-access-note">
            <ShieldCheck size={16} aria-hidden="true" />
            <p>
              Acesso exclusivo do proprietário.
              <br />
              Seus dados ficam no seu espaço privado.
            </p>
          </div>
        </div>
        <p className="entry-access-footer">Organização financeira pessoal</p>
      </section>
    </main>
  );
}
