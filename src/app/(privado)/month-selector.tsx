import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { MonthPicker } from "@/components/ui/month-picker";

export function MonthSelector({ month, label = "Mês do orçamento" }: { month: string; label?: string }) {
  return <MonthPicker key={month} month={month} label={label} currentMonth={todayInSaoPaulo().slice(0, 7)} />;
}
