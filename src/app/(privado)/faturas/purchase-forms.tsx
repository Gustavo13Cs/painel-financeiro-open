"use client";

import { useState } from "react";
import { SpendingCommandForm, SpendingConfirmation, SpendingHidden } from "../spending-forms";
import { linkPurchaseReferenceAction, setPurchaseResponsibilityAction } from "./purchase-actions";

type PurchaseId={sourceId:string;accountId:string;transactionId:string};
export function PurchaseResponsibilityForm({identity,description,revision,fingerprint,decision,label,amount,month}: {
  identity:PurchaseId;description:string;revision:number;fingerprint:string;decision:"own"|"third-party"|"inherit";label:string|null;amount:string;month:string|null;
}) {
  const [selected,setSelected]=useState(decision);
  return <SpendingCommandForm action={setPurchaseResponsibilityAction} label={`Responsabilidade da compra ${description}`} submit="Salvar responsabilidade">
    {values=><><SpendingHidden values={{...identity,revision,fingerprint,month:month??""}} />
      <label><span className="field-label">Responsabilidade da compra</span><select name="decision" aria-label="Responsabilidade da compra" value={selected} onChange={event=>setSelected(event.target.value as typeof selected)}>
        <option value="own">Minha compra</option><option value="third-party">Parte de terceiro</option><option value="inherit">Usar padrão do parcelamento ou própria</option>
      </select></label>
      {selected==="third-party"?<>
        <label><span className="field-label">Pessoa responsável</span><input name="label" required maxLength={100} defaultValue={values?.label??label??""} /></label>
        <label><span className="field-label">Parte de terceiro nesta compra (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount??amount} /></label>
      </>:null}
      <p className="field-note">A atribuição desta compra prevalece sobre o plano. O total cobrado pelo cartão permanece bruto. Isto não registra recebimento da outra pessoa.</p>
    </>}
  </SpendingCommandForm>;
}
export function PurchaseReferenceForm({identity,description,plans,month}:{identity:PurchaseId;description:string;plans:{value:string;label:string}[];month:string|null}) {
  return <SpendingCommandForm action={linkPurchaseReferenceAction} label={`Vincular referência de ${description}`} submit="Vincular referência ao plano">
    {values=><><SpendingHidden values={{...identity,month:month??""}} />
      <label><span className="field-label">Plano da mesma compra</span><select name="plan" aria-label="Plano da mesma compra" required defaultValue={values?.plan??""}>
        <option value="" disabled>Escolha o plano conferido</option>{plans.map(plan=><option key={plan.value} value={plan.value}>{plan.label}</option>)}
      </select></label>
      <SpendingConfirmation checked={values?.confirmed==="on"}>Conferi que este lançamento é a referência do plano escolhido. Nomes e valores parecidos não comprovam o vínculo.</SpendingConfirmation>
    </>}
  </SpendingCommandForm>;
}
