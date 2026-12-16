import Link from "next/link";
import { formatMoney } from "@/shared/money/money";
import { ProjectionSettlementForm } from "./projection-forms";

export type PaymentProjectionPanelData = {
  month: string;
  fingerprint: string;
  notices: string[];
  items: {
    key: string;
    kind: "bill" | "cards";
    billId: string | null;
    label: string;
    originMonth: string;
    scheduledMonth: string;
    amountCents: bigint;
    paidInOriginCents: bigint;
    projectedMonthCents: bigint;
    consideredPaid: boolean;
    revision: number;
    canDefer: boolean;
  }[];
};

const monthLabel = (month: string) => `${month.slice(5)}/${month.slice(0, 4)}`;
type ProjectionItem = PaymentProjectionPanelData["items"][number];

export function BillProjectionDetails({ item, projection }: { item: ProjectionItem; projection: PaymentProjectionPanelData }) {
  return <div className="obligation-planning-context payment-projection-context">
    <h4>Pagamento na projeção</h4>
    <p className="field-note">Orçamento de {monthLabel(item.originMonth)}
      {item.originMonth < projection.month ? " · trazido de mês anterior" : ""}. Neste mês: <strong>{formatMoney(item.projectedMonthCents)}</strong>.</p>
    <p className="field-note">{item.consideredPaid ? "Pagamento previsto neste mês" : `Pagamento previsto para ${monthLabel(item.scheduledMonth)}`}.</p>
    {item.canDefer ? <ProjectionSettlementForm itemKey={item.key} month={projection.month} label={`${item.label} · ${monthLabel(item.originMonth)}`}
      consideredPaid={item.consideredPaid} revision={item.revision} fingerprint={projection.fingerprint} />
      : <p className="field-note">Pagamentos reais já cobrem esta conta.</p>}
  </div>;
}

export function PaymentProjectionPanel({ projection }: { projection: PaymentProjectionPanelData }) {
  const cards = projection.items.filter(item => item.kind === "cards");
  return <section className="panel plan-values" aria-labelledby="payment-projection-title">
    <div className="section-heading"><div>
      <h2 id="payment-projection-title">Simulação de pagamentos</h2>
      <p>Os meses anteriores são considerados pagos em dia. Desmarque “Pagar neste mês” nas contas ou nos cartões para prever o pagamento no mês seguinte.</p>
    </div></div>
    {projection.notices.map((notice, index) => <p className="panel-footnote" key={`${index}:${notice}`}>{notice}</p>)}
    {cards.map(item => <div className="plan-value-row payment-projection-row" key={item.key}>
      <div>
        <h3>{item.label}</h3>
        <p className="field-note">Orçamento de {monthLabel(item.originMonth)}
          {item.originMonth < projection.month ? " · trazido de mês anterior" : ""}</p>
        <p className="field-note">{item.consideredPaid ? "Pagamento previsto neste mês" : `Pagamento previsto para ${monthLabel(item.scheduledMonth)}`}</p>
        {item.paidInOriginCents > 0n ? <p className="field-note">Pagamento registrado no mês de origem: {formatMoney(item.paidInOriginCents)}</p> : null}
        <Link className="field-note" href={`/${item.kind === "cards" ? "cartoes" : "contas"}?mes=${item.originMonth}`}>Ver pagamentos reais</Link>
      </div>
      <div>
        <strong className="plan-amount">{formatMoney(item.amountCents)}</strong>
        <p className="field-note">Neste mês: {formatMoney(item.projectedMonthCents)}</p>
      </div>
      {item.canDefer ? <ProjectionSettlementForm itemKey={item.key} month={projection.month} label={`${item.label} · ${monthLabel(item.originMonth)}`}
        consideredPaid={item.consideredPaid} revision={item.revision} fingerprint={projection.fingerprint} />
        : <p className="field-note">Pagamentos reais já cobrem esta conta.</p>}
    </div>)}
    {cards.some(item => !item.canDefer) ? <p className="panel-footnote">A quitação integral do grupo é considerada na data do último pagamento. O rateio de pagamentos parciais entre pessoas deve ser conferido em Cartões.</p> : null}
    <p className="panel-footnote">Estas escolhas alteram apenas a previsão de pagamento. A competência das despesas e os pagamentos reais continuam nos seus registros.</p>
  </section>;
}
