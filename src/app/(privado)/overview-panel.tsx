import Link from "next/link";
import { Info } from "lucide-react";
import type { MonthOverview } from "@/modules/overview/domain/month-overview";
import { formatMoney } from "@/shared/money/money";
import { MonthSettingForm } from "./overview-forms";
import { BankLiveRefresh } from "./faturas/bank-live-refresh";

export type MonthSetting = { key: string; amountCents: bigint; revision: number; active: boolean; description?: string | null };

type OverviewWithSettings = MonthOverview & {
  settings: MonthSetting[];
  cardsWorkspace?: { coverage: { confirmed: boolean } };
};

function inputMoney(cents: bigint) {
  return `${cents / 100n},${(cents % 100n).toString().padStart(2, "0")}`;
}

function dateLabel(value: string | null) {
  return value ? value.split("-").reverse().join("/") : "Não informado";
}

const cardBasis = {
  "registered-cards": "Cartões cadastrados · valores manuais prioritários e faturas oficiais",
  "manual-override": "Total ajustado por você · prioridade manual",
  "apis-and-other-cards": "Faturas oficiais das APIs + outros cartões informados",
  "sheet-fallback": "Provisão da planilha · detalhamento ainda em revisão",
  "installment-forecast": "Parcelas acompanhadas · previsão parcial sem duplicar a provisão",
  "personal-card-forecast": "Parte pessoal dos cartões · previsão parcial conferida com os dados disponíveis",
  unavailable: "Total dos cartões ainda não definido",
  legacy: "Histórico anterior à unificação",
} as const;

export function SettingDescription({ setting }: { setting: MonthSetting | undefined }) {
  return setting?.active && setting.description ? <p className="field-note" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
    <span className="sr-only">Descrição do ajuste: </span>{setting.description}
  </p> : null;
}

export function PlanningAdjustment({ row, setting, month }: {
  row: MonthOverview["plannedRows"][number]; setting: MonthSetting | undefined; month: string;
}) {
  return <details className="plan-cell-editor"><summary>Ajustar previsão</summary>
    <MonthSettingForm key={`${row.key}-${setting?.revision ?? 0}`} month={month} settingKey={row.key}
      label={`${row.label} — valor do mês (R$)`} value={setting?.active ? inputMoney(setting.amountCents) : undefined}
      initialAmount={inputMoney(row.amountCents)}
      revision={setting?.revision} description={setting?.active ? setting.description : undefined}
      note="O ajuste manual tem prioridade no painel até você removê-lo. Não indica pagamento." />
  </details>;
}

export function OverviewPanel({ overview, showPlanning = true }: { overview: OverviewWithSettings; showPlanning?: boolean }) {
  if (!overview.unified) return null;
  const rows = overview.plannedRows.filter((row) => !row.payable && row.key !== "cartao");
  const settings = new Map(overview.settings.map((setting) => [setting.key, setting]));
  const others = settings.get("other-cards");
  const cardOverride = settings.get("cartao");
  const registeredMode = overview.cardsWorkspace?.coverage.confirmed ?? false;
  return <>
    <BankLiveRefresh />
    {overview.notices.length ? <details className="section-note">
      <summary>{overview.summary.coverage === "incomplete" ? "Projeção com informações a conferir" : "Conferir a composição dos valores"}</summary>
      {overview.notices.map((notice) => <p key={notice}>{notice}</p>)}
    </details> : null}
    {showPlanning ? <section className="panel bank-statements" aria-labelledby="unified-planning-title">
      <div className="section-heading"><div>
        <h2 id="unified-planning-title">Contas do planejamento <span className="count-badge">{rows.length}</span></h2>
        <p>Valores do mês incluídos uma vez na projeção.</p>
      </div><Link className="button button-secondary button-small" href={`/planejamento?mes=${overview.month}`}>Ver planilha</Link></div>
      {rows.length ? rows.map((row) => {
        const setting = settings.get(row.key);
        return <div className="plan-value-row" key={row.key}>
          <div><span className="eyebrow">{row.source === "manual-override" ? "Ajuste manual" : "Google Sheets"}</span>
            <h3>{row.label}</h3><p className="field-note">Sem vencimento informado · planejamento</p>
            <SettingDescription setting={setting} />
          </div>
          <strong className="plan-amount">{formatMoney(row.amountCents)}</strong>
          <PlanningAdjustment row={row} setting={setting} month={overview.month} />
        </div>;
      }) : <p className="panel-footnote">O planejamento deste mês ainda não foi carregado. Confira a conexão Google Sheets em Integrações.</p>}
      <p className="panel-footnote">A planilha não informa vencimentos nem comprova quitação. Registre pagamentos apenas nas contas com vencimento confirmado.</p>
    </section> : null}
    <section className="panel bank-statements" aria-labelledby="unified-cards-title">
      <div className="section-heading"><div>
        <h2 id="unified-cards-title">Cartões no mês</h2>
        <p>{cardBasis[overview.cardBasis]}</p>
        <SettingDescription setting={cardOverride} />
      </div><strong className="plan-amount" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>{overview.cardBasis === "unavailable" ? "A conferir" : formatMoney(overview.cardTotalCents)}</strong></div>
      {overview.cardNeedsReview ? <p className="panel-footnote">
        <Info size={14} aria-hidden="true" /> {overview.cardExportEligible && overview.cardBasis !== "manual-override"
          ? "A previsão pessoal usa o maior valor entre a provisão pessoal e os compromissos conhecidos. A composição ainda é parcial; os valores brutos abaixo não são adicionados novamente."
          : "O total da planilha já reúne todos os cartões. As observações abaixo não são somadas novamente a ele. O total passará a seguir as APIs quando ambas as faturas oficiais estiverem disponíveis e o valor dos demais cartões estiver definido."}
      </p> : null}
      {overview.cardRows.length ? <table className="bank-statements-table">
        <caption className="sr-only">Detalhamento dos cartões de {overview.month}</caption>
        <thead><tr><th scope="col">Instituição e cartão</th><th scope="col">Vencimento</th><th scope="col">Fechamento</th><th scope="col">Total ou parcial</th><th scope="col">Na projeção</th></tr></thead>
        <tbody>{overview.cardRows.map((row) => <tr key={row.key}>
          <td className="bank-statement-identity"><span className="bank-institution-name">{row.institution === "nubank" ? "Nubank" : "Mercado Pago"}</span><p>{row.accountLabel}</p>
            <span className="status-badge">{row.kind === "closed" ? "Fatura fechada" : row.ownerCheckedOn ? "Conferido no aplicativo" : "Parcial · prévia"}</span>
            {!row.current ? <p className="field-note">Não retornada na consulta atual</p> : null}
          </td>
          <td><span className="bank-field-label" aria-hidden="true">Vencimento</span>{dateLabel(row.dueDate)}</td>
          <td><span className="bank-field-label" aria-hidden="true">Fechamento</span>{dateLabel(row.closingDate ?? row.expectedClosingDate)}{row.closingDate === null && row.expectedClosingDate ? <p className="field-note">Previsão informada por você</p> : null}</td>
          <td className="bank-statement-total"><span className="bank-field-label" aria-hidden="true">Total ou parcial</span><strong>{formatMoney(row.amountCents)}</strong>
            {row.ownerCheckedOn ? <p className="field-note">Conferido por você em {dateLabel(row.ownerCheckedOn)}. Parcial da conexão: {formatMoney(row.receivedAmountCents!)}.</p>
              : row.kind === "preview" ? <p className="field-note">Lançamentos disponíveis; pode mudar.</p> : null}
            {row.adjustedAmountCents !== undefined ? <p className="field-note">Após retiradas por cancelamento: {formatMoney(row.adjustedAmountCents)} (ajuste local).</p> : null}
            {row.thirdPartyAmountCents !== undefined ? <p className="field-note">De terceiros: {formatMoney(row.thirdPartyAmountCents)} · sua parte: {formatMoney(row.personalAmountCents!)}.</p> : null}
          </td>
          <td className="bank-observed"><span className="bank-field-label" aria-hidden="true">Na projeção</span>{row.includedInCardTotal ? "Incluída uma vez" : "Detalhamento, sem somar ao total"}{row.needsReview ? <p className="field-note">Vínculo ou cobertura a conferir</p> : null}</td>
        </tr>)}</tbody>
      </table> : <p className="panel-footnote">As integrações ainda não disponibilizaram faturas para este mês. A provisão da planilha é preservada.</p>}
      {others?.active && !registeredMode ? <div className="plan-value-row">
        <div><span className="eyebrow">Informado por você</span><h3>Outros cartões</h3><p className="field-note">Cartões sem integração neste mês</p><SettingDescription setting={others} /></div>
        <strong className="plan-amount">{formatMoney(others.amountCents)}</strong>
        <p className="field-note">{overview.cardBasis === "apis-and-other-cards" ? "Incluído uma vez no total"
          : overview.cardBasis === "manual-override" ? "Detalhamento; o total manual tem prioridade"
          : "Cobertura a conferir; sem somar à provisão"}</p>
      </div> : null}
      <div className="panel-footnote">
        <details className="plan-cell-editor"><summary>Configurar outros cartões e ajustes</summary>
          {registeredMode ? <p>Os cartões individuais substituem o antigo total de Outros cartões. <Link href={`/cartoes?mes=${overview.month}`}>Confira o cadastro e a cobertura do mês.</Link></p> : <>
          <p>Informe o total das faturas dos cartões que não estão nas APIs do Nubank e Mercado Pago neste mês. Use zero se não houver outros cartões.</p>
          <MonthSettingForm key={`other-cards-${others?.revision ?? 0}`} month={overview.month} settingKey="other-cards"
            label="Valor dos outros cartões (R$)" value={others?.active ? inputMoney(others.amountCents) : undefined}
            revision={others?.revision} description={others?.active ? others.description : undefined}
            note="Inclua todos os cartões sem integração. Este valor compõe o total apenas com cobertura oficial das duas APIs." />
          </>}
          <details className="plan-cell-editor"><summary>Definir um total manual para todos os cartões</summary>
            <MonthSettingForm key={`cartao-${cardOverride?.revision ?? 0}`} month={overview.month} settingKey="cartao"
              label="Total de todos os cartões (R$)" value={cardOverride?.active ? inputMoney(cardOverride.amountCents) : undefined}
              revision={cardOverride?.revision} description={cardOverride?.active ? cardOverride.description : undefined}
              note="Substitui o total da planilha e das APIs no painel. Remova o ajuste para voltar às integrações." />
          </details>
        </details>
      </div>
      <p className="panel-footnote">Faturas e prévias não comprovam pagamento. Para cartões integrados, as compras chegam pela API; não cadastre a mesma compra novamente como conta adicional. <Link href={`/faturas?mes=${overview.month}`}>Ver faturas e consultas</Link></p>
    </section>
  </>;
}
