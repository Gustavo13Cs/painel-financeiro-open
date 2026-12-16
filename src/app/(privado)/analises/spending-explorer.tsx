"use client";

import { useState } from "react";
import { ExpensePieChart, type PieCategory } from "./expense-pie-chart";
import { formatMoney } from "@/shared/money/money";

export type SpendingDetail = { id: string; description: string; categoryId: string; category: string; amountCents: string; origin: string; date: string | null };

export function SpendingExplorer({ categories, details, partial }: { categories: PieCategory[]; details: SpendingDetail[]; partial: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const active = categories.some(category => category.id === selected) ? selected : null;
  const visible = active ? details.filter(detail => detail.categoryId === active) : details;
  return <section className="panel spending-distribution" aria-labelledby="spending-distribution-title">
    <div className="section-heading"><div><h2 id="spending-distribution-title">Onde o mês foi consumido</h2><p>Débitos confirmados. Selecione uma categoria para conferir os lançamentos.</p></div><span className="status-badge">{partial ? "Composição parcial" : "Cobertura conferida"}</span></div>
    <ExpensePieChart categories={categories} selected={active} onSelect={setSelected} partial={partial} />
    <div className="section-heading"><h3>{active ? `Lançamentos de ${categories.find(category => category.id === active)?.label ?? "categoria"}` : "Lançamentos da composição"}</h3><span className="count-badge">{visible.length}</span></div>
    <div className="spending-drilldown" aria-live="polite">
      {visible.length ? visible.map(detail => <div key={detail.id} className="spending-detail-row">
        <div><strong>{detail.description}</strong><span>{detail.origin} · {detail.category}{detail.date ? ` · ${detail.date.split("-").reverse().join("/")}` : ""}</span></div>
        <strong>{formatMoney(BigInt(detail.amountCents))}</strong>
      </div>) : <p className="panel-footnote">Nenhum débito confirmado nesta seleção. Pendências e estornos ficam fora das fatias.</p>}
    </div>
    <p className="panel-footnote">Estornos são apresentados separadamente no resumo. Pagamentos e totais de fatura não são novas despesas.</p>
  </section>;
}
