import Link from "next/link";
import type { SpendingReport } from "@/modules/purchases/domain/spending-report";
import { formatMoney } from "@/shared/money/money";

export function ReportSummaryPanel({ report, month }: { report: SpendingReport; month: string }) {
  return <section className="panel spending-summary" aria-labelledby="spending-summary-title">
    <div className="section-heading"><div><h2 id="spending-summary-title">Previsto e confirmado</h2><p>Consumo do mês, separado de faturas e pagamentos.</p></div><Link className="text-link" href={`/analises?mes=${month}`}>Conferir análise</Link></div>
    <dl className="spending-summary-values"><div><dt>Orçamento previsto</dt><dd>{report.plannedTotalCents === null ? "Não informado" : formatMoney(report.plannedTotalCents)}</dd></div>
      <div><dt>Débitos confirmados</dt><dd>{formatMoney(report.confirmedDebitCents)}</dd></div><div><dt>Estornos confirmados</dt><dd>{formatMoney(report.confirmedCreditCents)}</dd></div>
      <div><dt>Consumo líquido conhecido</dt><dd>{formatMoney(report.confirmedNetCents)}</dd></div></dl>
    <p className="panel-footnote">{report.overallCoverage === "complete" ? "Cobertura conferida para os grupos deste mês." : "Dados incompletos: o consumo conhecido ainda não é o total final do mês."} Estes valores não representam saldo bancário.</p>
  </section>;
}
