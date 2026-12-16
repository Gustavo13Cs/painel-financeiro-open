import { formatMoney } from "@/shared/money/money";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import type { InstallmentPlan } from "@/modules/installments/domain/installment-plan";
import { PurchaseReferenceForm, PurchaseResponsibilityForm } from "./purchase-forms";

function inputMoney(value:bigint){return `${value/100n},${String(value%100n).padStart(2,"0")}`;}
export function InvoicePurchases({purchases,plans,label,expectedIds}: {purchases:PurchaseView[];plans:InstallmentPlan[];label:string;expectedIds?:string[]}) {
  const missing=expectedIds?.filter(id=>!purchases.some(purchase=>purchase.id===id))??[];
  return <details className="bank-invoice-purchases"><summary>Ver compras e atribuir responsabilidade ({purchases.length})</summary>
    <p className="field-note">Lançamentos disponibilizados pela API para esta fatura. A compra continua visível pelo valor bruto, mesmo quando a parte de terceiro sai do cálculo pessoal.</p>
    {missing.length>0?<p className="field-note">{missing.length} lançamentos desta composição não têm detalhe disponível nesta consulta. A ausência não foi tratada como zero.</p>:null}
    {purchases.length?<div className="invoice-purchase-list" aria-label={label}>{purchases.map(purchase=>{
      const bank=purchase.bankObservation, responsibility=purchase.responsibility;
      const editable=bank?.kind==="purchase"&&bank.currency==="BRL"&&bank.amountCents!==null&&bank.amountCents>0n&&purchase.cardId!==null&&purchase.sourceId!==null&&purchase.accountId!==null;
      const identity={sourceId:purchase.sourceId!,accountId:purchase.accountId!,transactionId:purchase.id};
      const candidates=plans.filter(plan=>plan.active&&plan.sourceId===null&&plan.manualPurchaseId===null&&plan.cardId===purchase.cardId
        &&plan.anchorMonth===bank?.month&&plan.anchorNumber===purchase.installmentNumber&&plan.totalInstallments===purchase.totalInstallments);
      return <article className="invoice-purchase" key={`${purchase.sourceId}/${purchase.accountId}/${purchase.id}`} aria-label={`Compra ${purchase.description}`}>
        <div className="section-heading"><div><h4>{purchase.description}</h4><p className="field-note">{purchase.purchaseDate?purchase.purchaseDate.split("-").reverse().join("/"):"Data não informada"}{purchase.installmentNumber!==null?` · parcela ${purchase.installmentNumber}/${purchase.totalInstallments}`:""} · {bank?.status==="PENDING"?"Pendente na instituição":"Lançamento publicado"}</p></div>
          <strong>{bank?.amountCents===null||bank?.amountCents===undefined?"Valor a conferir":formatMoney(bank.amountCents)}</strong></div>
        {bank?.month?<p className="field-note">Período informado para esta compra: {bank.month.slice(5)}/{bank.month.slice(0,4)}.</p>:null}
        {bank?.kind==="payment"?<p className="field-note">Pagamento da fatura: não é uma nova despesa.</p>:null}
        {responsibility&&responsibility.thirdPartyCents>0n?<p className="field-note">{responsibility.label}: {formatMoney(responsibility.thirdPartyCents)} de terceiro · parte própria {responsibility.personalCents===null?"a conferir":formatMoney(responsibility.personalCents)}{responsibility.basis==="plan"?" · herdado do plano vinculado":responsibility.basis==="subscription"?" · herdado da assinatura":" · atribuição desta compra"}.</p>:null}
        {responsibility?.needsReview?<p className="form-error">A compra ou o vínculo mudou. Confira a atribuição antes de retirar esta parte do cálculo pessoal.</p>:null}
        {bank&&!bank.current?<p className="field-note">Lançamento não retornado na consulta atual. O último valor foi preservado.</p>:null}
        {editable&&responsibility?<details className="plan-cell-editor"><summary>{responsibility.thirdPartyCents>0n?"Editar responsabilidade":"Definir se é de terceiro"}</summary>
          <PurchaseResponsibilityForm key={responsibility.fingerprint} identity={identity} description={purchase.description}
            revision={responsibility.revision} fingerprint={responsibility.fingerprint} decision={responsibility.decision} label={responsibility.label}
            amount={inputMoney(responsibility.thirdPartyCents>0n?responsibility.thirdPartyCents:bank.amountCents!)} month={bank.month} />
        </details>:null}
        {editable&&candidates.length>0?<details className="plan-cell-editor"><summary>Vincular a um parcelamento já acompanhado</summary><PurchaseReferenceForm identity={identity} description={purchase.description}
          plans={candidates.map(plan=>({value:`${plan.id}/${plan.revision}`,label:`${plan.description} · ${plan.anchorNumber}/${plan.totalInstallments} · ${plan.anchorMonth}`}))} month={bank?.month??null} /></details>:null}
      </article>;
    })}</div>:<p className="field-note">Nenhuma compra detalhada desta fatura foi disponibilizada. O total da fatura não foi transformado em uma compra artificial.</p>}
  </details>;
}
