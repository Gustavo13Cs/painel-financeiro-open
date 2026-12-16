import Link from "next/link";
import { LockKeyhole, ShieldCheck } from "lucide-react";
import { Brand } from "@/components/ui/brand";
import { requireOwnerContext } from "@/server/auth/owner";
import { SignOutButton } from "./sign-out-button";
import { AppNavigation, CurrentSection } from "./app-navigation";
import { PaymentFeedback } from "./quick-payment";
import "./payments.css";

export const dynamic = "force-dynamic";

export default async function PrivateLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requireOwnerContext();
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <aside className="app-sidebar">
        <Link
          className="brand"
          href="/painel"
          aria-label="Painel financeiro pessoal"
        >
          <Brand />
        </Link>
        <AppNavigation />
        <div className="sidebar-bottom">
          <div className="sidebar-privacy">
            <ShieldCheck size={20} aria-hidden="true" />
            <div>
              <strong>Seu espaço pessoal</strong>
              <span>Acesso exclusivo do proprietário</span>
            </div>
          </div>
          <SignOutButton />
        </div>
      </aside>
      <div className="app-content">
        <header className="workspace-bar">
          <CurrentSection />
          <span className="private-badge">
            <LockKeyhole size={13} aria-hidden="true" />
            Ambiente privado
          </span>
        </header>
        <main id="main-content" className="workspace">
          <PaymentFeedback>{children}</PaymentFeedback>
        </main>
        <footer className="app-footer">
          <span>Painel financeiro pessoal</span>
          <span>Os pagamentos continuam nas suas instituições.</span>
        </footer>
      </div>
    </div>
  );
}
