import { beforeEach, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({owner:vi.fn(),position:vi.fn(),movement:vi.fn(),watch:vi.fn(),refresh:vi.fn()}));
vi.mock("@/server/auth/owner",()=>({requireOwnerContext:mocks.owner}));
vi.mock("@/server/investments-composition",()=>({getInvestmentsRepository:()=>({createPosition:mocks.position,recordMovement:mocks.movement,createWatch:mocks.watch})}));
vi.mock("next/cache",()=>({revalidatePath:mocks.refresh}));
import { createPositionAction, recordInvestmentMovementAction, createWatchAction } from "@/app/(privado)/investimentos/actions";
const id="00000000-0000-4000-8000-000000000921",owner={ownerId:"owner-server-fixture"};
const state={status:"idle" as const,message:""};
function form(value:Record<string,string>){const result=new FormData();for(const[key,data]of Object.entries(value))result.set(key,data);return result;}
beforeEach(()=>{vi.resetAllMocks();mocks.owner.mockResolvedValue(owner);});
it("posição usa proprietário do servidor, centavos e quantidade exatos",async()=>{
 const result=await createPositionAction(state,form({ownerId:"attacker-fixture",operationKey:id,name:"Fictício",symbol:"TEST4",kind:"stock",institution:"Instituição fictícia",quantity:"12,12345678",cost:"100,01",marketValue:"",asOf:"2026-12-04"}));
 expect(result.status).toBe("success");expect(mocks.position).toHaveBeenCalledWith(owner,expect.objectContaining({quantityAtoms:1_212_345_678n,costCents:10001n,marketValueCents:null}));
});
it("redirecionamento de autenticação permanece fora da captura do formulário",async()=>{
 const denied=new Error("AUTH_FIXTURE");mocks.owner.mockRejectedValue(denied);await expect(createWatchAction(state,new FormData())).rejects.toBe(denied);expect(mocks.watch).not.toHaveBeenCalled();
});
it("movimentação chama somente o repositório de investimentos",async()=>{
 await recordInvestmentMovementAction(state,form({operationKey:id,positionId:id,movementKind:"contribution",amount:"1,23",occurredOn:"2026-12-04",note:""}));
 expect(mocks.movement).toHaveBeenCalledWith(owner,expect.objectContaining({amountCents:123n,kind:"contribution"}));expect(mocks.position).not.toHaveBeenCalled();expect(mocks.refresh.mock.calls.map(call=>call[0])).toEqual(["/investimentos","/mercado"]);
});
it("referência vazia continua desconhecida",async()=>{
 await createWatchAction(state,form({operationKey:id,name:"FII fictício",symbol:"TEST11",kind:"fii",target:"",quote:"",quotedOn:"",quoteSource:""}));
 expect(mocks.watch).toHaveBeenCalledWith(owner,expect.objectContaining({quoteCents:null,targetCents:null,quotedOn:null,quoteSource:null}));
});
it("valor inválido não alcança persistência e mantém os campos para correção",async()=>{
 const result=await recordInvestmentMovementAction(state,form({operationKey:id,positionId:id,movementKind:"contribution",amount:"1e4",occurredOn:"2026-12-04",note:"Fictício"}));
 expect(result.status).toBe("error");expect(result.values?.amount).toBe("1e4");expect(mocks.movement).not.toHaveBeenCalled();
});
