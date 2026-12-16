import { describe, expect, it } from "vitest";
import { parseBankPurchase, validateBankPurchases } from "@/modules/banking/domain/bank-purchase";

const accountId="10000000-0000-4000-8000-000000000001", transactionId="20000000-0000-4000-8000-000000000001";
const transaction=(changes:Record<string,unknown>={})=>({id:transactionId,accountId,description:"Compra fictícia",amount:{decimalSource:"23.456"},currencyCode:"BRL",type:"DEBIT",status:"POSTED",
  date:"2027-01-03T23:30:00-03:00",creditCardMetadata:{purchaseDate:"2026-12-29T23:00:00-03:00",billId:"30000000-0000-4000-8000-000000000001",installmentNumber:2,totalInstallments:3},...changes});
describe("observações de compras do cartão",()=>{
  it("retém decimal exato, datas civis e metadados de parcela sem gerar parcelas",()=>{
    const result=parseBankPurchase(transaction(),accountId);
    expect(result).toMatchObject({transactionId,accountId,amountCents:2346n,reportedAmount:"23.456",roundedToCents:true,purchaseDate:"2026-12-29",transactionDate:"2027-01-03",kind:"purchase",installmentNumber:2,totalInstallments:3});
    expect(()=>validateBankPurchases([result])).not.toThrow();
  });
  it("não cria zero quando amount está ausente e preserva zero informado",()=>{
    expect(parseBankPurchase(transaction({amount:undefined}),accountId)).toMatchObject({amountCents:null,reportedAmount:null});
    expect(parseBankPurchase(transaction({amount:"0.00"}),accountId)).toMatchObject({amountCents:0n,reportedAmount:"0.00"});
  });
  it("não usa valor estrangeiro como BRL nem amountInAccountCurrency em Number",()=>{
    expect(parseBankPurchase(transaction({currencyCode:"USD",amount:"12.34",amountInAccountCurrency:65.1}),accountId)).toMatchObject({currency:"USD",amountCents:null,reportedAmount:"12.34"});
  });
  it.each(["POSTED","PENDING"])("pagamento de fatura %s fica excluído do consumo",status=>{
    expect(parseBankPurchase(transaction({status,type:"CREDIT",amount:"-100",operationType:"PAGAMENTO_FATURA"}),accountId)).toMatchObject({kind:"payment",amountCents:-10000n,status});
  });
  it("CREDIT genérico continua unknown e apenas ESTORNO é refund",()=>{
    expect(parseBankPurchase(transaction({type:"CREDIT",amount:"-10"}),accountId).kind).toBe("unknown");
    expect(parseBankPurchase(transaction({type:"CREDIT",amount:"-10",operationType:"ESTORNO"}),accountId).kind).toBe("refund");
  });
  it("sinal incompatível não transforma valor em despesa conhecida",()=>{
    expect(parseBankPurchase(transaction({type:"CREDIT",amount:"10"}),accountId).amountCents).toBeNull();
    expect(parseBankPurchase(transaction({type:"DEBIT",amount:"-10"}),accountId).amountCents).toBeNull();
    expect(parseBankPurchase(transaction({type:"DEBIT",amount:"10",operationType:"ESTORNO"}),accountId)).toMatchObject({kind:"refund",amountCents:null});
  });
  it("preserva ausências sem inventar datas, previsão ou descrição",()=>{
    expect(parseBankPurchase(transaction({description:undefined,date:"0001-01-01T00:00:00Z",creditCardMetadata:{purchaseDate:"invalid",billForecastDate:"2027-13"}}),accountId))
      .toMatchObject({description:null,purchaseDate:null,transactionDate:null,forecastMonth:null,billId:null});
  });
  it("não retém PAN, participantes, documentos ou JSON completo",()=>{
    const result=parseBankPurchase(transaction({paymentData:{payer:{documentNumber:"private-fixture"}},merchant:{cnpj:"private-fixture"},creditCardMetadata:{cardNumber:"private-fixture"}}),accountId);
    expect(JSON.stringify(result,(_key,value:unknown)=>typeof value==="bigint"?value.toString():value)).not.toContain("private-fixture");
    expect(Object.keys(result)).not.toContain("paymentData");
  });
  it.each([{id:"bad"},{accountId:"30000000-0000-4000-8000-000000000001"},{status:"UNKNOWN"},{amount:23.45},{amount:"NaN"},{creditCardMetadata:[]}])("nega identidade/status/quantia inválida sem payload no erro",override=>{
    expect(()=>parseBankPurchase(transaction(override),accountId)).toThrow();
  });
  it("valida centavos acima de 2^53 sem perda",()=>{
    const result=parseBankPurchase(transaction({amount:"90071992547409.95"}),accountId);
    expect(result.amountCents).toBe(9007199254740995n);
    validateBankPurchases([result]);
  });
  it("nega snapshots duplicados ou com centavos divergentes da origem",()=>{
    const result=parseBankPurchase(transaction(),accountId);
    expect(()=>validateBankPurchases([result,result])).toThrow();
    expect(()=>validateBankPurchases([{...result,amountCents:1n}])).toThrow();
    expect(()=>validateBankPurchases([{...result,kind:"refund"}])).toThrow();
  });
});
