import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { getSpendingReportWorkspace } from "@/server/purchases-composition";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";
import { confirmedDirectExpenses, confirmedSpendingPurchases, spendingCategoryId } from "@/modules/purchases/domain/spending-report";
import { personalSpendingAmount } from "@/modules/purchases/domain/purchase-responsibility";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import { MonthSelector } from "../month-selector";
import { BankLiveRefresh } from "../faturas/bank-live-refresh";
import { ReportSummaryPanel } from "../report-summary-panel";
import { BudgetTargetForm, DirectExpenseForm, ExpenseCoverageForm } from "./report-forms";
import { SpendingExplorer, type SpendingDetail } from "./spending-explorer";

export const dynamic = "force-dynamic";
const coverageLabels = { none: "Sem conferência", partial: "Parcial", complete: "Conferido", review: "Revisão necessária" } as const;
function inputMoney(value: bigint | null) { return value === null ? "" : `${value / 100n},${(value % 100n).toString().padStart(2, "0")}`; }
function categoryLabel(key: string) { return CATEGORY_LABELS[key as keyof typeof CATEGORY_LABELS] ?? CATEGORY_LABELS["sem-categoria"]; }

export default async function AnalysisPage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  let month: string;
  try { month = await resolveFinanceMonth(owner, (await searchParams).mes, today); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const workspace = await getSpendingReportWorkspace(owner, month);
  const { report } = workspace;
  const targets = new Map(workspace.targets.map(target => [target.key, target]));
  const coverages = new Map(workspace.coverage.map(coverage => [coverage.key, coverage]));
  const details: SpendingDetail[] = [];
  // Drilldown and chart use the same domain inclusion rules.
  for (const purchase of confirmedSpendingPurchases(workspace)) {
    const personalAmount = personalSpendingAmount(purchase);
    if (personalAmount === null || personalAmount <= 0n || purchase.kind !== "purchase") continue;
    details.push({ id: `${purchase.origin}/${purchase.sourceId ?? ""}/${purchase.accountId ?? ""}/${purchase.id}`, description: purchase.description,
      categoryId: spendingCategoryId(purchase.categoryId), category: categoryLabel(purchase.categoryId), amountCents: personalAmount.toString(), origin: purchase.cardName, date: purchase.purchaseDate });
  }
  for (const bill of confirmedDirectExpenses(workspace)) {
    if (bill.amountCents <= 0n) continue;
    details.push({ id: `bill/${bill.billId}`, description: bill.description, categoryId: spendingCategoryId(bill.categoryId),
      category: categoryLabel(bill.categoryId), amountCents: bill.amountCents.toString(), origin: "Conta confirmada", date: null });
  }
  const planOptions = report.rows.filter(row => row.key !== "cartao" && row.key !== "adicionais").map(row => ({ key: row.key, label: row.label }));
  return <div className="spending-surface">
    <BankLiveRefresh />
    <PageHeading title="Previsto × realizado" description="Compare o orçamento com o consumo confirmado e confira o que ainda falta chegar."><MonthSelector month={month} /></PageHeading>
    <div className="spending-toolbar"><Link className="button button-secondary" href={`/compras?mes=${month}`}>Conferir compras</Link><a className="text-link" href="#spending-by-group">Comparar por grupo</a></div>
    {month < "2027-01" ? <p className="section-note">Referência histórica. A unificação do planejamento começa em janeiro de 2027; a ausência de dados não confirma consumo zero.</p> : null}
    <ReportSummaryPanel report={report} month={month} />
    {report.notices.length ? <details className="section-note"><summary>Conferir cobertura das informações</summary>{report.notices.map(notice => <p key={notice}>{notice}</p>)}</details> : null}
    <SpendingExplorer categories={report.chartCategories.map(category => ({ ...category, amountCents: category.amountCents.toString() }))} details={details} partial={report.overallCoverage !== "complete"} />
    <section id="spending-by-group" className="panel spending-comparison" aria-labelledby="spending-by-group-title" tabIndex={-1}>
      <div className="section-heading"><div><h2 id="spending-by-group-title">Comparação por grupo</h2><p>Diferença final somente depois de conferir a cobertura do grupo.</p></div></div>
      <div className="spending-comparison-head" aria-hidden="true"><span>Grupo</span><span>Previsto</span><span>Realizado líquido</span><span>Diferença</span><span>Conferência</span></div>
      {report.rows.map(row => {
        const target = targets.get(row.key);
        const coverage = coverages.get(row.key);
        return <article className="spending-envelope" key={row.key} aria-label={`Grupo ${row.label}`}>
          <div><h3>{row.label}</h3><span className="status-badge">{coverageLabels[row.coverage]}</span></div>
          <div><span className="purchase-mobile-label">Previsto</span><strong>{row.plannedCents === null ? "Não informado" : formatMoney(row.plannedCents)}</strong>
            {month >= "2027-01" ? <details className="plan-cell-editor"><summary>Ajustar orçamento</summary><BudgetTargetForm key={`${row.key}-${target?.revision ?? 0}`} month={month} planKey={row.key} label={row.label}
              amount={inputMoney(target?.active ? target.amountCents : null)} revision={target?.revision ?? 0} active={target?.active ?? false} /></details>
              : <span className="purchase-meta">Orçamento editável a partir de 2027.</span>}</div>
          <div><span className="purchase-mobile-label">Realizado líquido</span><strong>{row.actualCents === null ? "A conferir" : formatMoney(row.actualCents)}</strong>
            {row.coverage !== "complete" ? <span className="purchase-meta">{row.actualCents === null ? "Sem confirmação de consumo" : "Valor parcial conhecido"}</span> : null}
            {row.creditCents > 0n ? <span className="purchase-meta">Estornos: {formatMoney(row.creditCents)}</span> : null}</div>
          <div><span className="purchase-mobile-label">Previsto − realizado</span><strong>{row.varianceCents === null ? "A conferir" : formatMoney(row.varianceCents)}</strong></div>
          {month >= "2027-01" ? <details className="plan-cell-editor"><summary>Conferir este grupo</summary><ExpenseCoverageForm key={`${row.key}-${coverage?.revision ?? 0}-${row.fingerprint}`} month={month} planKey={row.key} label={row.label}
            revision={coverage?.revision ?? 0} fingerprint={row.fingerprint} confirmed={coverage?.confirmed ?? false} /></details>
            : <span className="field-note spending-historical">Conferência disponível a partir de 2027.</span>}
        </article>;
      })}
      <p className="panel-footnote">A previsão da planilha é o valor atual sincronizado. Um orçamento manual desta análise tem prioridade e permanece separado do consumo.</p>
    </section>
    <section className="panel spending-direct" aria-labelledby="spending-direct-title"><div className="section-heading"><div><h2 id="spending-direct-title">Contas no consumo do mês</h2><p>Confirme o gasto e escolha o grupo do planejamento, sem registrar outro pagamento.</p></div></div>
      {workspace.directExpenses.length ? workspace.directExpenses.map(bill => <div className="spending-direct-row" key={bill.billId}><div><h3>{bill.description}</h3><p className="field-note">{bill.linkedToInvoice ? "Vinculada à fatura: não é contada novamente" : bill.confirmed ? "Gasto confirmado" : "Somente previsão"}</p></div><strong>{formatMoney(bill.amountCents)}</strong>
        {!bill.linkedToInvoice ? <details className="plan-cell-editor"><summary>Classificar e confirmar</summary><DirectExpenseForm key={`${bill.billId}-${bill.revision}`} month={month} bill={bill} planOptions={planOptions} /></details> : null}
      </div>) : <p className="panel-footnote">Nenhuma conta direta cadastrada neste mês. <Link href={`/contas?mes=${month}`}>Ver contas</Link></p>}
    </section>
  </div>;
}
