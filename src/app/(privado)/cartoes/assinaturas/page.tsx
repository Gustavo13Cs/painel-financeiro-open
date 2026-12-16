import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import Link from "next/link";
import { PageHeading } from "@/components/ui/page-heading";
import { requireOwnerContext } from "@/server/auth/owner";
import { resolveFinanceMonth } from "@/server/finance-month";
import { getCardsWorkspace } from "@/server/cards-composition";
import { getPurchasesRepository } from "@/server/purchases-composition";
import { subscriptionWorkspace } from "@/server/subscriptions-composition";
import { effectiveSubscriptionTerms } from "@/modules/subscriptions/domain/subscription";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { formatMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import { MonthSelector } from "../../month-selector";
import { CardTabs } from "../subscriptions-tabs";
import { SubscriptionForm } from "./subscription-form";

export const dynamic = "force-dynamic";
function inputMoney(value: bigint) { return `${value / 100n},${String(value % 100n).padStart(2, "0")}`; }
export default async function SubscriptionsPage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const owner = await requireOwnerContext(), today = todayInSaoPaulo();
  let month: string;
  try { month = await resolveFinanceMonth(owner, (await searchParams).mes, today); }
  catch (error) { if (error instanceof DomainError && error.code === "invalid_month") notFound(); throw error; }
  const registry = await getCardsWorkspace(owner, month, today);
  const purchases = await (await getPurchasesRepository(owner)).listBankPurchases(owner, month);
  const workspace = await subscriptionWorkspace(owner, purchases, month);
  const cards = registry.cards.map(({ id, name }) => ({ id, name }));
  const valid = workspace.occurrences.filter(row => row.state !== "review");
  const total = valid.reduce((sum, row) => sum + row.grossCents, 0n), third = valid.reduce((sum, row) => sum + row.thirdPartyCents, 0n);
  return <>
    <PageHeading title="Assinaturas" description="Seus compromissos mensais, previstos antes da cobrança chegar."><MonthSelector month={month} label="Mês da fatura" /></PageHeading>
    <CardTabs month={month} subscriptions />
    <div className="subscriptions-surface">
      <section className="panel source-panel subscriptions-summary" aria-labelledby="subscriptions-summary"><h2 id="subscriptions-summary">Assinaturas neste mês</h2>
        <dl className="subscription-totals"><div><dt>Total mensal conhecido</dt><dd>{formatMoney(total)}</dd></div><div><dt>Sua parte</dt><dd>{formatMoney(total - third)}</dd></div><div><dt>A receber de terceiros</dt><dd>{formatMoney(third)}</dd></div></dl>
        <p className="field-note">Valores em revisão ficam fora destes subtotais. O orçamento considera cada cobrança uma vez; esta tela não soma outra despesa nem registra recebimento.</p>
        <div className="subscriptions-summary-links">
          <a className="button button-secondary button-small" href="#new-subscription">Cadastrar outra assinatura</a>
          <Link className="text-link" href={`/painel?mes=${month}`}>Conferir orçamento do mês</Link>
        </div>
      </section>
      <section className="subscriptions-section" aria-labelledby="subscriptions-list"><div className="section-heading"><div><h2 id="subscriptions-list">Suas assinaturas <span className="count-badge">{workspace.subscriptions.length}</span></h2><p>Uma mudança vale a partir da fatura escolhida. Os meses anteriores mantêm seu histórico.</p></div></div>
        {workspace.subscriptions.length ? <div className="subscription-list">{workspace.subscriptions.map(subscription => {
          const occurrence = workspace.occurrences.find(row => row.subscriptionId === subscription.id);
          const terms = effectiveSubscriptionTerms(subscription, month) ?? subscription.terms[0]!;
          const card = cards.find(card => card.id === terms.cardId);
          return <article key={subscription.id} className="panel source-panel subscription-card" aria-label={`Assinatura ${subscription.name}`}>
            <div className="section-heading"><div><h3>{subscription.name}</h3><p className="field-note">{card?.name ?? "Cartão a conferir"} · mensal</p></div><span className={`status-badge${occurrence?.state === "review" ? " bank-status-error" : ""}`}>{occurrence?.state === "observed" ? "Cobrança identificada" : occurrence?.state === "review" ? "Conferir cobrança" : occurrence ? "Prevista" : terms.fromMonth > month ? `Começa em ${terms.fromMonth.slice(5)}/${terms.fromMonth.slice(0, 4)}` : "Pausada"}</span></div>
            <dl className="subscription-totals"><div><dt>Total</dt><dd>{formatMoney(occurrence?.grossCents ?? terms.amountCents)}</dd></div><div><dt>Sua parte</dt><dd>{formatMoney(occurrence?.personalCents ?? terms.amountCents - terms.thirdPartyCents)}</dd></div></dl>
            {terms.thirdPartyCents > 0n ? <p className="field-note subscription-card-note">{occurrence?.thirdPartyLabel ?? terms.thirdPartyLabel}: {formatMoney(occurrence?.thirdPartyCents ?? terms.thirdPartyCents)} a receber por mês. Recebimento não registrado.</p> : null}
            {occurrence?.state === "review" ? <p className="form-error subscription-card-note">Há cobrança, cartão ou divisão ambígua. Confira os lançamentos antes de considerar a previsão completa.</p> : null}
            {occurrence?.priceChanged ? <p className="field-note subscription-card-note">O valor cobrado mudou. Este mês usa a cobrança real; revise o valor previsto dos próximos meses.</p> : null}
            <div className="subscription-disclosures">
              <details className="subscription-disclosure"><summary>Editar assinatura</summary><SubscriptionForm key={`${subscription.id}-${month}`} operationKey={randomUUID()} month={month} cards={cards} label={`Editar assinatura ${subscription.name}`} defaults={{ id: subscription.id, revision: subscription.revision, name: subscription.name, merchantKeys: subscription.merchantKeys,
                cardId: terms.cardId, amount: inputMoney(terms.amountCents), thirdPartyLabel: terms.thirdPartyLabel ?? "", thirdPartyAmount: inputMoney(terms.thirdPartyCents), active: terms.active }} /></details>
              <details className="subscription-disclosure"><summary>Histórico de condições</summary><ul className="subscription-history-list">{subscription.terms.map(term => <li key={term.fromMonth}>Desde {term.fromMonth.slice(5)}/{term.fromMonth.slice(0, 4)} · {cards.find(card => card.id === term.cardId)?.name ?? "Cartão a conferir"} · {formatMoney(term.amountCents)} · {term.active ? "ativa" : "pausada"}{term.thirdPartyCents > 0n ? ` · ${formatMoney(term.thirdPartyCents)} de terceiro` : ""}</li>)}</ul></details>
            </div>
          </article>;
        })}</div> : <p className="section-note">Cadastre uma assinatura abaixo ou aproveite os serviços identificados no histórico. Ela aparecerá nos próximos meses mesmo antes da cobrança bancária.</p>}
      </section>
      {workspace.suggestions.length ? <section className="panel source-panel subscription-suggestions" aria-labelledby="subscription-suggestions"><h2 id="subscription-suggestions">Identificadas no histórico</h2><p className="panel-description">Serviços reconhecidos pelo nome da cobrança. O último cartão e valor disponíveis já estão preenchidos para você conferir.</p>
        <div className="subscription-suggestion-list">
          {workspace.suggestions.map(suggestion => <details className="subscription-disclosure" key={suggestion.name}><summary>Adicionar {suggestion.name} · {formatMoney(suggestion.amountCents)}</summary><p className="field-note">{suggestion.observations} cobrança(s) no histórico. Última compra em {suggestion.purchaseDate.split("-").reverse().join("/")}.</p>
            <SubscriptionForm operationKey={randomUUID()} month={month} cards={cards} label={`Cadastrar ${suggestion.name}`} defaults={{ revision: 0, ...suggestion, amount: inputMoney(suggestion.amountCents), thirdPartyLabel: "", thirdPartyAmount: "0,00", active: true }} />
          </details>)}
        </div>
      </section> : null}
      <section id="new-subscription" tabIndex={-1} className="panel source-panel subscription-create" aria-labelledby="new-subscription-title"><h2 id="new-subscription-title">Cadastrar outra assinatura</h2><p className="panel-description">Use para um serviço que ainda não apareceu no histórico.</p>
        {cards.length ? <SubscriptionForm operationKey={randomUUID()} month={month} cards={cards} label="Cadastrar assinatura manual" /> : <p className="section-note">Cadastre um cartão antes de adicionar assinaturas.</p>}
      </section>
    </div>
  </>;
}
