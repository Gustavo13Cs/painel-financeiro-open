"use client";

import { useId, useState } from "react";
import { formatMoney } from "@/shared/money/money";

export type PieCategory = { id: string; label: string; amountCents: string };
const colors = ["#48545e", "#6f9189", "#af8b6d", "#849bb2", "#9c9d75", "#ad8a91", "#a4aab2", "#d3d6db"];

function percentage(amount: bigint, total: bigint) {
  const points = (amount * 10000n + total / 2n) / total;
  return `${points / 100n},${(points % 100n).toString().padStart(2, "0")}%`;
}

/** Only bounded basis points become Number, exclusively for SVG geometry. */
function sector(start: number, end: number) {
  if (end - start >= 10000) return "M160 32a128 128 0 1 1 0 256a128 128 0 1 1 0-256Z";
  const radians = (point: number) => point / 10000 * Math.PI * 2 - Math.PI / 2;
  const x = (point: number) => 160 + 128 * Math.cos(radians(point));
  const y = (point: number) => 160 + 128 * Math.sin(radians(point));
  return `M160 160L${x(start)} ${y(start)}A128 128 0 ${end - start > 5000 ? 1 : 0} 1 ${x(end)} ${y(end)}Z`;
}

export function ExpensePieChart({ categories, selected, onSelect, partial }: {
  categories: PieCategory[]; selected: string | null; onSelect: (id: string | null) => void; partial: boolean;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const title = useId();
  const slices = categories.map(category => ({ ...category, cents: BigInt(category.amountCents) })).filter(category => category.cents > 0n);
  const total = slices.reduce((sum, category) => sum + category.cents, 0n);
  const focused = slices.find(category => category.id === (hovered ?? selected));
  const geometry = slices.reduce<(typeof slices[number] & { start: number; end: number; color: string })[]>((segments, category, index) => {
    const start = segments.at(-1)?.end ?? 0;
    const end = index === slices.length - 1 ? 10000 : start + Number(category.cents * 10000n / total);
    return [...segments, { ...category, start, end, color: colors[index % colors.length] ?? "#48545e" }];
  }, []);
  return <div className="spending-pie">
    <div className="spending-pie-visual">
      {total > 0n ? <svg viewBox="0 0 320 320" role="group" aria-labelledby={title}>
        <title id={title}>{`Despesas confirmadas por categoria${partial ? ", dados parciais" : ""}`}</title>
        {geometry.map(category => {
          const active = selected === null || selected === category.id;
          return <path key={category.id} d={sector(category.start, category.end)} fill={category.color}
            className={`spending-pie-slice${active ? "" : " is-muted"}`} role="button" tabIndex={0}
            aria-label={`${category.label}: ${formatMoney(category.cents)}, ${percentage(category.cents, total)}`}
            aria-pressed={selected === category.id} onPointerEnter={() => setHovered(category.id)} onPointerLeave={() => setHovered(null)}
            onFocus={() => setHovered(category.id)} onBlur={() => setHovered(null)}
            onClick={() => onSelect(selected === category.id ? null : category.id)}
            onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(selected === category.id ? null : category.id); } if (event.key === "Escape") onSelect(null); }}>
            <title>{`${category.label}: ${formatMoney(category.cents)}`}</title>
          </path>;
        })}
      </svg> : <div className="spending-pie-empty"><p>A composição aparece quando houver despesas confirmadas.</p></div>}
      <p className="spending-pie-tooltip" aria-live="polite">{focused ? <><strong>{focused.label}</strong><span>{formatMoney(focused.cents)} · {percentage(focused.cents, total)}</span></> : <><strong>{formatMoney(total)}</strong><span>em débitos confirmados{partial ? " · parcial" : ""}</span></>}</p>
    </div>
    <div className="spending-pie-legend" aria-label="Filtrar despesas por categoria">
      {slices.map((category, index) => <button type="button" key={category.id} aria-pressed={selected === category.id}
        onClick={() => onSelect(selected === category.id ? null : category.id)}>
        <span className="spending-color" style={{ background: colors[index % colors.length] }} aria-hidden="true" />
        <span>{category.label}</span><strong>{formatMoney(category.cents)}</strong><span>{percentage(category.cents, total)}</span>
      </button>)}
      {selected ? <button type="button" className="spending-reset" onClick={() => onSelect(null)}>Mostrar todas as categorias</button> : null}
    </div>
  </div>;
}
