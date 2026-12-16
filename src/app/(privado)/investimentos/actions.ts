"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getInvestmentsRepository } from "@/server/investments-composition";
import type { InvestmentsRepository } from "@/modules/investments/application/investments-repository";
import { parseQuantity, type InvestmentKind, type MovementKind } from "@/modules/investments/domain/portfolio";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import type { OwnerContext } from "@/shared/auth/owner-context";
import type { ActionState } from "../actions";
const text=(form:FormData,key:string)=>String(form.get(key)??"").trim();
const uuid=(form:FormData,key:string)=>z.uuid().parse(form.get(key));
const revision=(form:FormData)=>z.coerce.number().int().positive().parse(form.get("revision"));
function identity(form:FormData){return {name:text(form,"name"),symbol:text(form,"symbol")||null,kind:z.enum(["stock","fixed-income","fii","etf"]).parse(form.get("kind")) as InvestmentKind};}
function position(form:FormData){return {...identity(form),institution:text(form,"institution"),quantityAtoms:parseQuantity(text(form,"quantity")),costCents:parseMoney(text(form,"cost")),marketValueCents:text(form,"marketValue")===""?null:parseMoney(text(form,"marketValue")),asOf:text(form,"asOf")};}
function watch(form:FormData){return {...identity(form),targetCents:text(form,"target")===""?null:parseMoney(text(form,"target")),quoteCents:text(form,"quote")===""?null:parseMoney(text(form,"quote")),quotedOn:text(form,"quotedOn")||null,quoteSource:text(form,"quoteSource")||null};}
async function command(form:FormData,message:string,run:(repo:InvestmentsRepository,owner:OwnerContext)=>Promise<unknown>):Promise<ActionState>{
 const owner=await requireOwnerContext();
 try{await run(getInvestmentsRepository(),owner);revalidatePath("/investimentos");revalidatePath("/mercado");return {status:"success",message};}
 catch(error){return {status:"error",message:error instanceof DomainError?error.message:error instanceof z.ZodError?"Confira os campos do formulário.":"Não foi possível salvar agora. Tente novamente.",values:Object.fromEntries(Array.from(form.entries()).filter(([key,value])=>!key.startsWith("$ACTION")&&typeof value==="string") as [string,string][])};}
}
export async function createPositionAction(_state:ActionState,form:FormData){return command(form,"Posição cadastrada. O orçamento mensal permanece separado.",(repo,owner)=>repo.createPosition(owner,{...position(form),operationKey:uuid(form,"operationKey")}));}
export async function updatePositionAction(_state:ActionState,form:FormData){return command(form,"Posição atualizada com os valores que você conferiu.",(repo,owner)=>repo.updatePosition(owner,{...position(form),id:uuid(form,"id"),revision:revision(form)}));}
export async function recordInvestmentMovementAction(_state:ActionState,form:FormData){return command(form,"Movimentação registrada uma vez no histórico de investimentos.",(repo,owner)=>repo.recordMovement(owner,{positionId:uuid(form,"positionId"),kind:z.enum(["contribution","withdrawal","income","fee"]).parse(form.get("movementKind")) as MovementKind,amountCents:parseMoney(text(form,"amount")),occurredOn:text(form,"occurredOn"),note:text(form,"note"),operationKey:uuid(form,"operationKey")}));}
export async function cancelInvestmentMovementAction(_state:ActionState,form:FormData){return command(form,"Registro cancelado no histórico do painel.",(repo,owner)=>{
 if(form.get("confirmed")!=="on")throw new DomainError("investment_cancel_confirmation","Confirme que deseja cancelar este registro no painel.");
 return repo.cancelMovement(owner,{operationKey:uuid(form,"operationKey"),revision:revision(form),confirmed:true});});}
export async function createWatchAction(_state:ActionState,form:FormData){return command(form,"Ativo adicionado à sua lista de acompanhamento.",(repo,owner)=>repo.createWatch(owner,{...watch(form),operationKey:uuid(form,"operationKey")}));}
export async function updateWatchAction(_state:ActionState,form:FormData){return command(form,"Referência do ativo atualizada.",(repo,owner)=>repo.updateWatch(owner,{...watch(form),id:uuid(form,"id"),revision:revision(form)}));}
