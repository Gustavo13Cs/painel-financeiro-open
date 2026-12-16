"use client";
import { SpendingCommandForm, SpendingHidden } from "../../spending-forms";
import { saveSubscriptionAction } from "./actions";

export type SubscriptionFormDefaults = { id?: string; revision: number; name: string; merchantKeys: string[]; cardId: string; amount: string;
  thirdPartyLabel: string; thirdPartyAmount: string; active: boolean };
export function SubscriptionForm({ operationKey, month, cards, defaults, label }: { operationKey: string; month: string; cards: { id: string; name: string }[];
  defaults?: SubscriptionFormDefaults; label: string }) {
  return <SpendingCommandForm action={saveSubscriptionAction} label={label} submit={defaults?.id ? "Salvar alterações" : "Cadastrar assinatura"}>
    {values => <>
      <SpendingHidden values={{ operationKey, id: defaults?.id ?? "", revision: defaults?.revision ?? 0 }} />
      <label><span className="field-label">Nome da assinatura</span><input name="name" required maxLength={120} defaultValue={values?.name ?? defaults?.name ?? ""} /></label>
      <div className="subscription-form-pair">
        <label><span className="field-label">Cartão da assinatura</span><select name="cardId" aria-label="Cartão da assinatura" required defaultValue={values?.cardId ?? defaults?.cardId ?? cards[0]?.id}>
          {cards.map(card => <option key={card.id} value={card.id}>{card.name}</option>)}
        </select></label>
        <label><span className="field-label">Valor mensal previsto (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount ?? defaults?.amount ?? ""} /></label>
      </div>
      <div className="subscription-form-pair">
        <label><span className="field-label">A partir da fatura de</span><input name="fromMonth" type="month" required defaultValue={values?.fromMonth ?? month} /></label>
        <label><span className="field-label">Estado a partir desse mês</span><select name="state" aria-label="Estado a partir desse mês" defaultValue={values?.state ?? (defaults?.active === false ? "paused" : "active")}>
          <option value="active">Ativa — prever todo mês</option><option value="paused">Pausada ou cancelada</option>
        </select></label>
      </div>
      <fieldset className="subscription-share"><legend>Dividir com outra pessoa</legend>
        <div className="subscription-form-pair">
          <label><span className="field-label">Pessoa responsável</span><input name="thirdPartyLabel" maxLength={100} defaultValue={values?.thirdPartyLabel ?? defaults?.thirdPartyLabel ?? ""} /></label>
          <label><span className="field-label">Valor mensal da outra pessoa (R$)</span><input name="thirdPartyAmount" inputMode="decimal" maxLength={32} defaultValue={values?.thirdPartyAmount ?? defaults?.thirdPartyAmount ?? "0,00"} /></label>
        </div>
        <p className="field-note">Sua parte será o valor total menos essa divisão. O valor a receber não é considerado recebido automaticamente.</p>
      </fieldset>
      <label><span className="field-label">Nome como aparece na fatura</span><textarea className="finance-textarea" name="merchantKeys" aria-label="Nome como aparece na fatura" required rows={2} maxLength={1452} defaultValue={values?.merchantKeys ?? defaults?.merchantKeys.join("\n") ?? ""} /></label>
      <p className="field-note">Um nome exato por linha. O cartão e o mês também serão conferidos antes de associar a cobrança.</p>
      <p className="field-note">A vigência usa o mês da fatura. Alterações preservam as condições dos meses anteriores.</p>
    </>}
  </SpendingCommandForm>;
}
