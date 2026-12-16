"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";

const months = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const yearLabel = (year: number) => String(year).padStart(4, "0");
const monthValue = (year: number, index: number) => `${yearLabel(year)}-${String(index + 1).padStart(2, "0")}`;
const monthLabel = (value: string) => `${months[Number(value.slice(5)) - 1]} de ${value.slice(0, 4)}`;
const hydrationSubscription = () => () => {};
const clientReady = () => true;
const serverReady = () => false;

export function MonthPicker({ month, label, currentMonth }: { month: string; label: string; currentMonth: string }) {
  // Native popovers must wait until React can handle their toggle events.
  const hydrated = useSyncExternalStore(hydrationSubscription, clientReady, serverReady);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(month);
  const [viewYear, setViewYear] = useState(Number(month.slice(0, 4)));
  const [showYears, setShowYears] = useState(false);
  const [open, setOpen] = useState(false);
  const [tabStop, setTabStop] = useState(Number(month.slice(5)) - 1);
  const yearStart = Math.min(9988, Math.floor((viewYear - 1) / 12) * 12 + 1);
  const years = Array.from({ length: 12 }, (_, index) => yearStart + index);

  // Native popovers supply light dismiss, Escape, focus return and the top layer.
  useEffect(() => {
    if (!open) return;
    function position() {
      const panel = popover.current;
      const button = trigger.current;
      if (!panel || !button) return;
      const viewport = window.visualViewport;
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const offsetLeft = viewport?.offsetLeft ?? 0;
      const offsetTop = viewport?.offsetTop ?? 0;
      const rect = button.getBoundingClientRect();
      const panelWidth = Math.min(320, width - 24);
      const left = Math.max(offsetLeft + 12, Math.min(rect.right - panelWidth, offsetLeft + width - panelWidth - 12));
      panel.style.width = `${panelWidth}px`;
      panel.style.maxHeight = `${height - 24}px`;
      const panelHeight = panel.offsetHeight;
      const below = rect.bottom + 8;
      const top = below + panelHeight <= offsetTop + height - 12 ? below : rect.top - panelHeight - 8;
      panel.style.left = `${left}px`;
      panel.style.top = `${Math.max(offsetTop + 12, Math.min(top, offsetTop + height - panelHeight - 12))}px`;
    }
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [open, showYears]);

  function focusOption(index: number) {
    setTabStop(index);
    requestAnimationFrame(() => popover.current?.querySelector<HTMLButtonElement>(`[data-option-index="${index}"]`)?.focus());
  }

  function choose(value: string) {
    setSelected(value);
    popover.current?.hidePopover();
    trigger.current?.focus();
  }

  function chooseYear(event: MouseEvent<HTMLButtonElement>) {
    setViewYear(Number(event.currentTarget.dataset.year));
    setShowYears(false);
    focusOption(Number(selected.slice(5)) - 1);
  }

  function navigateOptions(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !target.hasAttribute("data-option-index")) return;
    const index = Number(target.dataset.optionIndex);
    const movement: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 };
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = 11;
    else if (event.key in movement) next = Math.max(0, Math.min(11, index + movement[event.key]!));
    else return;
    event.preventDefault();
    focusOption(next);
  }

  return (
    <form method="get" className="month-selector">
      <label id={`${id}-label`} htmlFor={`${id}-trigger`}>{label}</label>
      <input type="hidden" name="mes" value={selected} />
      <button
        ref={trigger}
        id={`${id}-trigger`}
        type="button"
        disabled={!hydrated}
        className="month-picker-trigger"
        aria-labelledby={`${id}-label ${id}-value`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={`${id}-popover`}
        popoverTarget={`${id}-popover`}
        onClick={() => {
          if (open) return;
          setViewYear(Number(selected.slice(0, 4)));
          setShowYears(false);
          setTabStop(Number(selected.slice(5)) - 1);
        }}
      >
        <CalendarDays size={17} aria-hidden="true" />
        <span id={`${id}-value`}>{monthLabel(selected)}</span>
        <ChevronDown size={15} className="month-picker-chevron" aria-hidden="true" />
      </button>
      <button className="button-secondary month-picker-submit" type="submit">Consultar</button>
      <div
        ref={popover}
        id={`${id}-popover`}
        popover="auto"
        role="dialog"
        aria-label={`Escolher mês: ${label}`}
        className="month-picker-popover"
        onToggle={(event) => {
          const isOpen = event.newState === "open";
          setOpen(isOpen);
          if (isOpen) focusOption(Number(selected.slice(5)) - 1);
        }}
      >
        <div className="month-picker-heading">
          <button
            type="button" className="month-picker-arrow"
            aria-label={showYears ? "Anos anteriores" : "Ano anterior"}
            disabled={showYears ? yearStart === 1 : viewYear === 1}
            onClick={() => setViewYear(showYears ? Math.max(1, yearStart - 12) : viewYear - 1)}
          ><ChevronLeft size={17} aria-hidden="true" /></button>
          <button type="button" className="month-picker-year" aria-label={showYears ? "Voltar aos meses" : "Escolher ano"}
            aria-expanded={showYears}
            onClick={() => {
              const next = !showYears;
              setShowYears(next);
              focusOption(next ? viewYear - yearStart : Number(selected.slice(5)) - 1);
            }}
          ><span aria-live="polite" aria-atomic="true">{showYears ? `${yearLabel(yearStart)} — ${yearLabel(yearStart + 11)}` : yearLabel(viewYear)}</span><ChevronDown size={14} aria-hidden="true" /></button>
          <button
            type="button" className="month-picker-arrow"
            aria-label={showYears ? "Próximos anos" : "Próximo ano"}
            disabled={showYears ? yearStart + 11 === 9999 : viewYear === 9999}
            onClick={() => setViewYear(showYears ? Math.min(9999, yearStart + 12) : viewYear + 1)}
          ><ChevronRight size={17} aria-hidden="true" /></button>
        </div>
        <div className="month-picker-grid" role="group" aria-label={showYears ? "Anos disponíveis" : `Meses de ${yearLabel(viewYear)}`} onKeyDown={navigateOptions}>
          {showYears ? years.map((year, index) => (
            <button type="button" key={year} data-year={year} data-option-index={index} tabIndex={tabStop === index ? 0 : -1}
              aria-pressed={viewYear === year} className="month-picker-option" onFocus={() => setTabStop(index)}
              onClick={chooseYear}
            >{yearLabel(year)}</button>
          )) : months.map((name, index) => {
            const value = monthValue(viewYear, index);
            const active = value === selected;
            return <button type="button" key={name} data-option-index={index} tabIndex={tabStop === index ? 0 : -1}
              aria-label={monthLabel(value)} aria-pressed={active} aria-current={value === currentMonth ? "date" : undefined}
              className="month-picker-option" onFocus={() => setTabStop(index)} onClick={() => choose(value)}
            >{name}{active ? <Check size={12} className="month-picker-check" aria-hidden="true" /> : null}
              {value === currentMonth ? <span className="month-picker-today-dot" aria-hidden="true" /> : null}
            </button>;
          })}
        </div>
        <div className="month-picker-footer">
          <button type="button" className="month-picker-today" onClick={() => choose(currentMonth)}><CalendarDays size={15} aria-hidden="true" />Mês atual</button>
          <span>{monthLabel(currentMonth)}</span>
        </div>
      </div>
    </form>
  );
}
