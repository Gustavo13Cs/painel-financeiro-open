"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronRight, CreditCard, WalletCards, LayoutDashboard, ReceiptText, FileSpreadsheet, Link2, ShoppingBag, ChartPie, ChartNoAxesCombined, ListFilter, CalendarDays } from "lucide-react";

const destinations = [
  { href: "/painel", label: "Visão do mês", icon: LayoutDashboard },
  { href: "/contas", label: "Contas", icon: ReceiptText },
  { href: "/cartoes", label: "Cartões", icon: WalletCards },
  { href: "/compras", label: "Compras", icon: ShoppingBag },
  { href: "/parcelas", label: "Parcelas futuras", icon: CalendarDays },
  { href: "/analises", label: "Análises", icon: ChartPie },
  { href: "/investimentos", label: "Investimentos", icon: ChartNoAxesCombined },
  { href: "/mercado", label: "Mercado", icon: ListFilter },
  { href: "/faturas", label: "Faturas", icon: CreditCard },
  { href: "/planejamento", label: "Planejamento", icon: FileSpreadsheet },
  { href: "/integracoes", label: "Integrações", icon: Link2 },
];

export function AppNavigation() {
  const pathname = usePathname();
  const selected = useSearchParams().get("mes");
  const month = selected && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/u.test(selected) ? selected : null;
  const navigation = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navigation.current;
    if (!nav || !window.matchMedia("(max-width: 720px)").matches) return;
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (!active) return;
    const offset = active.getBoundingClientRect().left - nav.getBoundingClientRect().left;
    nav.scrollLeft += offset - (nav.clientWidth - active.offsetWidth) / 2;
  }, [pathname]);
  return (
    <nav ref={navigation} className="sidebar-nav" aria-label="Navegação principal">
      {destinations.map(({ href, label, icon: Icon }) => (
        <Link
          key={href}
          href={month && !["/mercado", "/integracoes"].includes(href) ? `${href}?mes=${month}` : href}
          aria-current={pathname === href || href === "/cartoes" && pathname.startsWith("/cartoes/") ? "page" : undefined}
        >
          <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
          <span>{label}</span>
          <span className="nav-indicator" aria-hidden="true" />
        </Link>
      ))}
    </nav>
  );
}

export function CurrentSection() {
  const pathname = usePathname();
  const destination = destinations.find(({ href }) => pathname === href);
  return (
    <p className="workspace-breadcrumb">
      Meu espaço
      <ChevronRight size={14} aria-hidden="true" />
      <span>{destination?.label ?? "Painel financeiro"}</span>
    </p>
  );
}
