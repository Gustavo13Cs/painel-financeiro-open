import { beforeEach,describe,expect,it,vi } from "vitest";
import type { ActionState } from "@/app/(privado)/actions";
const mocks=vi.hoisted(()=>({owner:vi.fn(),purchases:vi.fn(),installments:vi.fn(),set:vi.fn(),link:vi.fn(),delivery:vi.fn(),revalidate:vi.fn()}));
vi.mock("@/server/auth/owner",()=>({requireOwnerContext:mocks.owner}));
vi.mock("@/server/purchases-composition",()=>({getPurchasesRepository:mocks.purchases}));
vi.mock("@/server/installments-composition",()=>({getInstallmentsRepository:mocks.installments}));
vi.mock("@/server/responsibility-sheet-delivery",()=>({deliverResponsibilityToSheets:mocks.delivery}));
vi.mock("next/cache",()=>({revalidatePath:mocks.revalidate}));
import { linkPurchaseReferenceAction,setPurchaseResponsibilityAction } from "@/app/(privado)/faturas/purchase-actions";
const id="10000000-0000-4000-8000-000000000001",owner={ownerId:"server-purchase-owner"},initial:ActionState={status:"idle",message:""};
function form(changes:Record<string,string>={}){const value=new FormData();for(const[key,text]of Object.entries({sourceId:id,accountId:id,transactionId:id,revision:"0",fingerprint:"a".repeat(64),decision:"third-party",label:"Pessoa fictícia",amount:"350,00",month:"2027-01",...changes}))value.set(key,text);return value;}
beforeEach(()=>{vi.resetAllMocks();mocks.owner.mockResolvedValue(owner);mocks.purchases.mockResolvedValue({setResponsibility:mocks.set});mocks.installments.mockResolvedValue({linkReference:mocks.link});mocks.delivery.mockResolvedValue(false);});
describe("atribuição da compra na fatura",()=>{
  it("preserva identidade exata e usa proprietário do servidor, enviando somente o mês alterado",async()=>{
    const result=await setPurchaseResponsibilityAction(initial,form({ownerId:"attacker"}));
    expect(result.status).toBe("success");expect(mocks.set).toHaveBeenCalledExactlyOnceWith(owner,{sourceId:id,accountId:id,transactionId:id,decision:"third-party",label:"Pessoa fictícia",amountCents:35000n,revision:0,fingerprint:"a".repeat(64)});
    expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith(owner,"2027-01");expect(mocks.revalidate).toHaveBeenCalledWith("/planejamento");
  });
  it.each(["own","inherit"])("decisão %s limpa parte da compra sem cadastrar receita ou pagamento",async decision=>{
    expect((await setPurchaseResponsibilityAction(initial,form({decision,amount:"inválido"}))).status).toBe("success");
    expect(mocks.set).toHaveBeenCalledWith(owner,expect.objectContaining({decision,label:null,amountCents:0n}));
  });
  it("entrega pendente mantém salvamento local e informa a situação",async()=>{
    mocks.delivery.mockResolvedValue(true);const result=await setPurchaseResponsibilityAction(initial,form());
    expect(result.status).toBe("success");expect(result.message).toContain("envio à planilha pendente");expect(mocks.set).toHaveBeenCalledTimes(1);
  });
  it("não grava com mês ou identidade inválida e preserva o preenchimento",async()=>{
    const result=await setPurchaseResponsibilityAction(initial,form({month:"2027-13"}));expect(result.status).toBe("error");expect(result.values?.label).toBe("Pessoa fictícia");expect(mocks.set).not.toHaveBeenCalled();expect(mocks.delivery).not.toHaveBeenCalled();
  });
  it("vincula referência somente com confirmação e sincroniza anos afetados do plano",async()=>{
    const data=form({plan:`${id}/2`,confirmed:"on"});expect((await linkPurchaseReferenceAction(initial,data)).status).toBe("success");
    expect(mocks.link).toHaveBeenCalledExactlyOnceWith(owner,{sourceId:id,accountId:id,transactionId:id,id,revision:2,confirmed:true});expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith(owner,"2027-01",id);
    mocks.link.mockClear();expect((await linkPurchaseReferenceAction(initial,form({plan:`${id}/2` }))).status).toBe("error");expect(mocks.link).not.toHaveBeenCalled();
  });
  it("autenticação continua fora do tratamento de erro do formulário",async()=>{
    const denied=new Error("AUTH");mocks.owner.mockRejectedValue(denied);await expect(setPurchaseResponsibilityAction(initial,form())).rejects.toBe(denied);expect(mocks.set).not.toHaveBeenCalled();
  });
});
