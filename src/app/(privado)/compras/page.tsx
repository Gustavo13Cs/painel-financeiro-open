import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { bankConfigReady } from "@/server/bank-composition";
import { getPurchasesWorkspace } from "@/server/purchases-composition";
import { getFinanceServices } from "@/server/composition";
import { CATEGORY_LABELS } from "@/modules/purchases/domain/purchase";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { resolveFinanceMonth } from "@/server/finance-month";
import { DomainError } from "@/shared/domain/domain-error";
import { formatMoney } from "@/shared/money/money";
import { MonthSelector } from "../month-selector";
import { BillsList } from "../bills-list";
import { BankLiveRefresh } from "../faturas/bank-live-refresh";
import { SyncBankForm } from "../faturas/sync-bank-form";
import { LinkManualPurchaseForm, ManualPurchaseForm, PurchaseAdjustmentForm } from "./purchase-forms";

export const dynamic = "force-dynamic";
const kinds = { purchase: "Compra", refund: "Estorno", payment: "Pagamento", unknown: "Natureza a conferir" } as const;
function inputMoney(value: bigint | null) { if (value === null) return ""; const amount = value < 0n ? -value : value; return `${amount / 100n},${(amount % 100n).toString().padStart(2, "0")}`; }
function dateLabel(value: string | null) { return value ? value.split("-").reverse().join("/") : "Não informada"; }
function categoryLabel(key: string) { return CATEGORY_LABELS[key as keyof typeof CATEGORY_LABELS] ?? CATEGORY_LABELS["sem-categoria"]; }

export default async function PurchasesPage({ searchParams }: { searchParams: Promise<{ mes?: string; cartao?: string; categoria?: string; status?: string }> }) {
  const owner = await requireOwnerContext();
  const params = await searchParams;
  const today = todayInSaoPaulo();
  let month: string;
  try { month = await resolveFinanceMonth(owner, params.mes, today); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const workspace = await getPurchasesWorkspace(owner, month);
  const receipts = await getFinanceServices().quickPayments.forList(owner, workspace.directPurchases);
  const cards = workspace.cards.map(card => ({ id: card.id, name: card.name }));
  const sourceId = params.cartao ? workspace.cards.find(card => card.id === params.cartao)?.sourceId : "all";
  const canSync = sourceId && bankConfigReady();
  const visible = workspace.purchases.filter(purchase => (!params.cartao || purchase.cardId === params.cartao)
    && (!params.categoria || purchase.categoryId === params.categoria) && (!params.status || purchase.status === params.status));
  const manual = workspace.purchases.filter(purchase => purchase.origin === "manual");
  return <div className="purchases-surface">
    <BankLiveRefresh />
    <PageHeading title="Compras" description="Confira as compras no cartão e as contas a pagar sem cartão."><MonthSelector month={month} /></PageHeading>
    <div className="spending-toolbar"><a className="button button-secondary" href="#new-purchase">Registrar compra manual</a><Link className="text-link" href={`/parcelas?mes=${month}`}>Projetar parcelas futuras</Link><Link className="text-link" href={`/analises?mes=${month}`}>Ver previsto × realizado</Link></div>
    {workspace.notices.length ? <details className="section-note"><summary>Há informações para conferir</summary>{workspace.notices.map(notice => <p key={notice}>{notice}</p>)}</details> : null}
    <section className="panel purchases-ledger" aria-labelledby="purchases-ledger-title">
      <div className="section-heading">
        <div>
          <h2 id="purchases-ledger-title">Lançamentos do cartão <span className="count-badge">{visible.length}</span></h2>
          <p>{canSync
            ? "O Meu Pluggy atualiza os dados uma vez por dia. Compras recentes podem aparecer só na próxima atualização."
            : "Pagamentos, pendências e estornos mantêm sua própria identificação."}</p>
        </div>
        {canSync ? <SyncBankForm key={sourceId} sourceId={sourceId} purchases /> : null}
      </div>
      <form method="get" className="purchase-filters" aria-label="Filtrar compras"><input type="hidden" name="mes" value={month} />
        <label><span className="field-label">Cartão</span><select name="cartao" aria-label="Filtrar cartão" defaultValue={params.cartao ?? ""}><option value="">Todos os cartões</option>{cards.map(card => <option value={card.id} key={card.id}>{card.name}</option>)}</select></label>
        <label><span className="field-label">Categoria</span><select name="categoria" aria-label="Filtrar categoria" defaultValue={params.categoria ?? ""}><option value="">Todas as categorias</option>{Object.entries(CATEGORY_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label><span className="field-label">Status</span><select name="status" aria-label="Filtrar status" defaultValue={params.status ?? ""}><option value="">Todos os status</option><option value="POSTED">Confirmados na origem</option><option value="PENDING">Pendentes</option></select></label>
        <button type="submit" className="button-secondary">Filtrar</button>
      </form>
      {visible.length ? <table className="purchase-table"><caption className="sr-only">Compras de {month} e lançamentos sem competência confirmada</caption>
        <thead><tr><th scope="col">Lançamento</th><th scope="col">Cartão e competência</th><th scope="col">Categoria</th><th scope="col">Valor</th><th scope="col">Conferência</th></tr></thead>
        <tbody>{visible.map(purchase => {
          const adjustment = purchase.adjustment;
          const override = adjustment?.active ? adjustment : null;
          const candidates = manual.filter(candidate => candidate.cardId === purchase.cardId && candidate.cardId !== null);
          return <tr key={`${purchase.origin}/${purchase.sourceId ?? ""}/${purchase.accountId ?? ""}/${purchase.id}`}>
            <td><span className="purchase-mobile-label">Lançamento</span><strong>{purchase.description}</strong><span className="purchase-meta">{kinds[purchase.kind]} · {purchase.origin === "api" ? "Instituição" : "Registro manual"}</span>
              <span className="purchase-meta">Compra: {dateLabel(purchase.purchaseDate)}</span>{purchase.transactionDate && purchase.transactionDate !== purchase.purchaseDate ? <span className="purchase-meta">Processamento: {dateLabel(purchase.transactionDate)}</span> : null}
              {purchase.installmentNumber !== null ? <span className="purchase-meta">Parcela {purchase.installmentNumber}{purchase.totalInstallments !== null ? ` de ${purchase.totalInstallments}` : ""}</span> : null}
            </td>
            <td><span className="purchase-mobile-label">Cartão e competência</span><span>{purchase.cardName}</span><span className="purchase-meta">{purchase.month ?? "Mês não definido"} · {purchase.monthBasis === "official" ? "oficial" : purchase.monthBasis === "manual" ? "informado por você" : purchase.monthBasis === "forecast" ? "previsão" : "a conferir"}</span>
              <span className="status-badge">{purchase.status === "PENDING" ? "Pendente" : purchase.origin === "manual" ? "Confirmado por você" : "Lançado na origem"}</span>
            </td>
            <td><span className="purchase-mobile-label">Categoria</span>{categoryLabel(purchase.categoryId)}{purchase.providerCategory ? <span className="purchase-meta">Origem: {purchase.providerCategory}</span> : null}</td>
            <td className="purchase-amount"><span className="purchase-mobile-label">Valor</span><strong>{purchase.amountCents === null ? "Não informado" : formatMoney(purchase.amountCents)}</strong>
              {purchase.roundedToCents ? <details className="plan-cell-editor"><summary>Precisão</summary><p className="field-note">Valor recebido: {purchase.reportedAmount} BRL; exibição arredondada em centavos.</p></details> : null}
            </td>
            <td>{purchase.needsReview ? <p className="field-note">Conferência necessária antes de concluir o consumo.</p> : null}
              {!purchase.current && purchase.origin === "api" ? <p className="field-note">Não retornado na consulta atual.</p> : null}
              {purchase.hasOverride ? <span className="status-badge">Ajustes locais</span> : null}
              {purchase.origin === "manual" && purchase.cardId ? <details className="plan-cell-editor"><summary>Editar compra</summary><ManualPurchaseForm cards={cards} month={month} today={today} operationKey={randomUUID()} purchase={{
                id: purchase.id, cardId: purchase.cardId, description: purchase.description, amount: inputMoney(purchase.amountCents), categoryId: purchase.categoryId,
                purchaseDate: purchase.purchaseDate ?? today, month: purchase.month ?? month, status: purchase.status, kind: purchase.kind, revision: purchase.revision,
              }} /></details> : purchase.sourceId && purchase.accountId ? <>
                <details className="plan-cell-editor"><summary>Ajustar lançamento</summary><PurchaseAdjustmentForm id={purchase.id} sourceId={purchase.sourceId} accountId={purchase.accountId}
                  revision={purchase.revision} description={purchase.description} active={purchase.hasOverride} adjustment={{
                    amount: inputMoney(override?.amountCents ?? null), categoryId: override?.categoryId ?? "", month: override?.month ?? "", status: override?.status ?? "", kind: override?.kind ?? "",
                  }} /></details>
                {purchase.linkedManualId ? <p className="field-note">Conciliado com o registro manual; contado uma vez.</p> : candidates.length ? <details className="plan-cell-editor"><summary>Já registrei esta compra</summary><LinkManualPurchaseForm id={purchase.id} sourceId={purchase.sourceId} accountId={purchase.accountId} revision={purchase.revision} description={purchase.description}
                  candidates={candidates.map(candidate => ({ id: candidate.id, label: `${candidate.description} · ${candidate.amountCents === null ? "valor a conferir" : formatMoney(candidate.amountCents)}` }))} /></details> : null}
              </> : null}
            </td>
          </tr>;
        })}</tbody>
      </table> : <div className="empty-state"><h3>Nenhum lançamento nesta seleção</h3><p>Troque o mês ou os filtros, ou registre uma compra manual.</p></div>}
      <p className="panel-footnote">Pendentes, pagamentos, lançamentos sem competência e informações em revisão não são tratados como consumo confirmado automaticamente.</p>
    </section>
    {workspace.directPurchases.length ? (
      <section className="panel bills-panel" aria-labelledby="direct-purchases-title">
        <div className="section-heading"><div>
          <h2 id="direct-purchases-title">Compras sem cartão <span className="count-badge">{workspace.directPurchases.length}</span></h2>
          <p>Toque no círculo para marcar o saldo como pago hoje.</p>
        </div></div>
        <BillsList bills={workspace.directPurchases} today={today} receipts={receipts} />
      </section>
    ) : null}
    <section id="new-purchase" tabIndex={-1} className="panel integration-intro purchase-create" aria-labelledby="new-purchase-title">
      <h2 id="new-purchase-title">Registrar compra manual</h2>
      {!cards.length ? <p>Registre uma compra sem cartão ou <Link className="text-link" href={`/cartoes?mes=${month}`}>cadastre um cartão</Link>.</p> : null}
      <ManualPurchaseForm cards={cards} month={month} today={today} operationKey={randomUUID()} />
    </section>
  </div>;
}
