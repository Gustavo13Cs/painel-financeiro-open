import Link from "next/link";
export function CardTabs({ month, subscriptions = false }: { month: string; subscriptions?: boolean }) {
  return <nav className="card-tabs" aria-label="Seções de Cartões">
    <Link href={`/cartoes?mes=${month}`} aria-current={!subscriptions ? "page" : undefined}>Faturas e cartões</Link>
    <Link href={`/cartoes/assinaturas?mes=${month}`} aria-current={subscriptions ? "page" : undefined}>Assinaturas</Link>
  </nav>;
}
