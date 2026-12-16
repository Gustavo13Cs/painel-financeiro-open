import { describe, expect, it } from "vitest";
import type { PurchaseView } from "@/modules/purchases/domain/purchase";
import { calculateCardResponsibilities, normalizePurchaseResponsibility, personalSpendingAmount, purchaseResponsibilityBasis, resolvePurchaseResponsibility,
  type PurchasePlanResponsibility, type StoredPurchaseResponsibility } from "@/modules/purchases/domain/purchase-responsibility";
import { calculateSpendingReport } from "@/modules/purchases/domain/spending-report";
import { MAX_CENTS } from "@/shared/money/money";

const month="2027-01", fingerprint="a".repeat(64);
function purchase(changes:Partial<PurchaseView>={}):PurchaseView {
  return {id:"transaction-fixture",origin:"api",sourceId:"source-fixture",accountId:"account-fixture",observedVersion:1,cardId:"card-fixture",cardName:"Cartão fictício",
    description:"Compra fictícia",purchaseDate:"2026-12-10",transactionDate:"2026-12-10",month,monthBasis:"official",amountCents:50000n,reportedAmount:"500",roundedToCents:false,
    status:"POSTED",kind:"purchase",categoryId:"outros",providerCategory:null,apiBillId:"bill-fixture",invoiceId:"invoice-fixture",installmentNumber:6,totalInstallments:12,
    current:true,hasOverride:false,revision:0,linkedManualId:null,needsReview:false,
    bankObservation:{amountCents:50000n,month,billId:"bill-fixture",currency:"BRL",status:"POSTED",kind:"purchase",current:true},...changes};
}
function stored(value:PurchaseView,changes:Partial<StoredPurchaseResponsibility>={}):StoredPurchaseResponsibility {
  return {sourceId:value.sourceId!,accountId:value.accountId!,transactionId:value.id,decision:"third-party",label:"Pessoa fictícia",amountCents:35000n,basis:purchaseResponsibilityBasis(value),revision:1,...changes};
}
function plan(changes:Partial<PurchasePlanResponsibility>={}):PurchasePlanResponsibility {
  return {sourceId:"source-fixture",accountId:"account-fixture",transactionId:"transaction-fixture",planId:"plan-fixture",cardId:"card-fixture",installmentNumber:6,totalInstallments:12,active:true,label:"Pessoa do plano",amountCents:30000n,...changes};
}
function attributed(value:PurchaseView,record:StoredPurchaseResponsibility|undefined,plans:PurchasePlanResponsibility[]=[]):PurchaseView {
  return {...value,responsibility:resolvePurchaseResponsibility(value,record,plans,fingerprint)};
}

describe("responsabilidade local da compra",()=>{
  it("preserva bruto e divide a compra em centavos, sem duplicar atribuição do plano",()=>{
    const original=purchase(), value=attributed(original,stored(original),[plan()]);
    expect(value.amountCents).toBe(50000n);expect(value.bankObservation?.amountCents).toBe(50000n);
    expect(value.responsibility).toMatchObject({basis:"purchase",thirdPartyCents:35000n,personalCents:15000n,needsReview:false,planId:null});
    expect(calculateCardResponsibilities([value],month)).toEqual([{cardId:"card-fixture",month,grossCents:50000n,thirdPartyCents:35000n,personalCents:15000n,needsReview:false,transactionIds:[value.id]}]);
    expect(original).not.toHaveProperty("responsibility");
  });
  it("herda somente a identidade exata e aceita decisão própria que prevalece sobre o plano",()=>{
    const original=purchase();
    expect(attributed(original,undefined,[plan()]).responsibility).toMatchObject({basis:"plan",thirdPartyCents:30000n,personalCents:20000n,planId:"plan-fixture"});
    expect(resolvePurchaseResponsibility(original,undefined,[plan({transactionId:"other"})],fingerprint)).toMatchObject({basis:"none",thirdPartyCents:0n});
    expect(attributed(original,stored(original,{decision:"own",label:null,amountCents:0n}),[plan()]).responsibility).toMatchObject({basis:"purchase",thirdPartyCents:0n,personalCents:50000n});
    expect(attributed(original,stored(original,{decision:"inherit",label:null,amountCents:0n}),[plan()]).responsibility).toMatchObject({basis:"plan",thirdPartyCents:30000n});
  });
  it.each(["amount","month","bill","currency","installment","total","override","stale"])("mudança material %s preserva atribuição mas não desconta parte incerta",reason=>{
    const original=purchase(), changed=purchase(), bank={...changed.bankObservation!};
    if(reason==="amount")bank.amountCents=60000n;
    if(reason==="month")bank.month="2027-02";
    if(reason==="bill")bank.billId="another-bill";
    if(reason==="currency")bank.currency="USD";
    if(reason==="installment")changed.installmentNumber=7;
    if(reason==="total")changed.totalInstallments=13;
    if(reason==="override")changed.amountCents=45000n;
    if(reason==="stale")bank.current=false;
    const value=attributed({...changed,bankObservation:bank},stored(original));
    expect(value.responsibility).toMatchObject({thirdPartyCents:35000n,personalCents:null,needsReview:true});
    expect(personalSpendingAmount(value)).toBeNull();
  });
  it("novo número de observação com material idêntico não perde classificação",()=>{
    const original=purchase(),value=attributed(purchase({observedVersion:4}),stored(original));
    expect(value.responsibility?.needsReview).toBe(false);
  });
  it("plano ambíguo ou parcela incompatível fica para revisão sem associação por texto",()=>{
    const original=purchase();
    expect(attributed(original,undefined,[plan(),plan({planId:"another"})]).responsibility).toMatchObject({needsReview:true,personalCents:null});
    expect(attributed(original,undefined,[plan({installmentNumber:7})]).responsibility?.needsReview).toBe(true);
  });
  it("exclui pagamento e meses distintos, mantém precisão e não duplica a mesma identidade",()=>{
    const original=purchase(),huge=purchase({amountCents:MAX_CENTS,bankObservation:{...original.bankObservation!,amountCents:MAX_CENTS}});
    const value=attributed(huge,stored(huge,{amountCents:MAX_CENTS-1n}));
    const payment=purchase({id:"payment",bankObservation:{...original.bankObservation!,kind:"payment",amountCents:-50000n}});
    const other=purchase({id:"other-month",bankObservation:{...original.bankObservation!,month:"2027-02"}});
    expect(calculateCardResponsibilities([value,payment,other],month)[0]).toMatchObject({grossCents:MAX_CENTS,thirdPartyCents:MAX_CENTS-1n,personalCents:1n});
    expect(()=>calculateCardResponsibilities([value,value],month)).toThrow();
  });
  it("realizado e pizza usam a parte própria, mas composição concilia com Bill bruta",()=>{
    const original=purchase(),value=attributed(original,stored(original));
    const report=calculateSpendingReport({month,cells:[],workspace:{month,purchases:[value],directExpenses:[],targets:[],coverage:[],notices:[],
      invoiceTotals:[{id:"invoice-fixture",cardId:"card-fixture",month,amountCents:50000n,current:true,needsReview:false,apiBillId:"bill-fixture",manualAmountCents:null}]}});
    expect(report.confirmedDebitCents).toBe(15000n);expect(report.chartCategories).toEqual([{id:"outros",label:"Outros",amountCents:15000n}]);
    expect(report.notices.some(notice=>notice.includes("composição de compras"))).toBe(false);
    expect(personalSpendingAmount(value)).toBe(15000n);
  });
  it.each([{decision:"third-party" as const,label:"",amountCents:1n},{decision:"third-party" as const,label:"Pessoa",amountCents:50001n},
    {decision:"third-party" as const,label:"Pessoa\n",amountCents:1n},{decision:"third-party" as const,label:"Pessoa",amountCents:0n},
    {decision:"own" as const,label:"Pessoa",amountCents:0n}])("recusa divisão inválida %o",value=>expect(()=>normalizePurchaseResponsibility(value,50000n)).toThrow());
});
