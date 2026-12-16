import Link from "next/link";
import { FileQuestion } from "lucide-react";
import { Brand } from "@/components/ui/brand";

export default function NotFound() {
  return (
    <main className="entry">
      <Brand />
      <div className="empty-icon" aria-hidden="true" style={{ marginTop: 48 }}>
        <FileQuestion size={24} />
      </div>
      <h1>Página não encontrada</h1>
      <p>Confira o endereço ou volte ao seu painel.</p>
      <Link className="button" href="/painel">
        Ir ao painel
      </Link>
    </main>
  );
}
