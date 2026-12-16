import { notFound } from "next/navigation";
import { randomUUID } from "node:crypto";
import { PageHeading } from "@/components/ui/page-heading";
import { Plus } from "lucide-react";
import { requireOwnerContext } from "@/server/auth/owner";
import { getMonthOverview } from "@/server/overview-composition";
import { getFinanceServices } from "@/server/composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { BillForm } from "../finance-forms";
import { BillsList } from "../bills-list";
import { MonthSelector } from "../month-selector";
import { OverviewPanel } from "../overview-panel";
import { CardsPanel } from "../cards-panel";

export const dynamic = "force-dynamic";

export default async function BillsPage({
  searchParams,
}: {
  searchParams: Promise<{ mes?: string }>;
}) {
  const owner = await requireOwnerContext();
  const today = todayInSaoPaulo();
  let month: string;
  try {
    month = await resolveFinanceMonth(owner, (await searchParams).mes, today);
  } catch (error) {
    if (error instanceof DomainError && error.code === "invalid_month") notFound();
    throw error;
  }
  const overview = await getMonthOverview(owner, month, today);
  const bills = overview.cardsWorkspace.bills;
  const receipts = await getFinanceServices().quickPayments.forList(owner, bills);
  return (
    <>
      <PageHeading
        title="Contas"
        description="Planejamento, cartões e compromissos com vencimento no mesmo mês."
      >
        <MonthSelector month={month} />
      </PageHeading>
      <div className="mobile-quick-actions">
        <a className="button button-secondary button-small" href="#new-bill">
          <Plus size={16} aria-hidden="true" />
          Cadastrar conta
        </a>
      </div>
      <OverviewPanel overview={overview} />
      <CardsPanel workspace={overview.cardsWorkspace} month={month} />
      <div className="bills-page-grid">
        <section
          className="panel bills-panel"
          aria-labelledby="registered-bills"
        >
          <div className="section-heading">
            <div>
              <h2 id="registered-bills">
                Contas com vencimento{" "}
                <span className="count-badge">{bills.length}</span>
              </h2>
              <p>Toque no círculo para marcar o saldo como pago hoje.</p>
            </div>
          </div>
          <BillsList bills={bills} today={today} receipts={receipts} />
          <p className="panel-footnote">
            O mês do vencimento é preservado quando o pagamento acontece depois.
          </p>
        </section>
        <section
          id="new-bill"
          tabIndex={-1}
          className="panel create-bill-panel"
          aria-labelledby="new-bill-title"
        >
          <div className="form-panel-heading">
            <span className="form-panel-icon">
              <Plus size={19} aria-hidden="true" />
            </span>
            <h2 id="new-bill-title">Cadastrar conta</h2>
          </div>
          <p className="panel-description">
            Cadastre uma despesa adicional que ainda não esteja no planejamento nem nas faturas integradas. Para corrigir uma previsão, ajuste o valor acima.
          </p>
          <BillForm
            defaultDueDate={month === today.slice(0, 7) ? today : ""}
            operationKey={randomUUID()}
          />
        </section>
      </div>
    </>
  );
}
