"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwnerContext } from "@/server/auth/owner";
import { getPurchasesRepository } from "@/server/purchases-composition";
import { getInstallmentsRepository } from "@/server/installments-composition";
import { parseMoney } from "@/shared/money/money";
import { DomainError } from "@/shared/domain/domain-error";
import { parseYearMonth } from "@/shared/dates/calendar";
import { deliverResponsibilityToSheets } from "@/server/responsibility-sheet-delivery";
import type { ActionState } from "../actions";

function identity(form: FormData) {
  return { sourceId:z.uuid().parse(form.get("sourceId")), accountId:z.uuid().parse(form.get("accountId")), transactionId:z.uuid().parse(form.get("transactionId")) };
}
function refresh() {
  for(const path of ["/faturas","/compras","/parcelas","/analises","/cartoes","/painel","/planejamento"]) revalidatePath(path);
}
function failed(error:unknown,form:FormData):ActionState {
  return {status:"error",message:error instanceof DomainError?error.message:"Confira os dados da compra e tente novamente.",
    values:Object.fromEntries([...form.entries()].filter(([key,value])=>!key.startsWith("$ACTION")&&typeof value==="string") as [string,string][])};
}
export async function setPurchaseResponsibilityAction(_state:ActionState,form:FormData):Promise<ActionState> {
  const owner=await requireOwnerContext();
  try {
    const rawMonth=String(form.get("month")??"");
    const month=rawMonth?parseYearMonth(rawMonth):undefined;
    const decision=z.enum(["own","third-party","inherit"]).parse(form.get("decision"));
    await (await getPurchasesRepository(owner)).setResponsibility(owner,{...identity(form),decision,
      label:decision==="third-party"?String(form.get("label")??"").trim():null,
      amountCents:decision==="third-party"?parseMoney(String(form.get("amount")??"")):0n,
      revision:z.coerce.number().int().nonnegative().parse(form.get("revision")),fingerprint:z.string().regex(/^[a-f0-9]{64}$/u).parse(form.get("fingerprint"))});
    const pending=await deliverResponsibilityToSheets(owner,month);
    refresh();
    return {status:"success",message:pending?"Responsabilidade salva no painel; envio à planilha pendente. A compra bruta foi preservada.":"Responsabilidade salva. A compra permanece na fatura bruta; a parte de terceiro sai do cálculo pessoal quando os dados estão conferidos."};
  } catch(error) { return failed(error,form); }
}
export async function linkPurchaseReferenceAction(_state:ActionState,form:FormData):Promise<ActionState> {
  const owner=await requireOwnerContext();
  try {
    const rawMonth=String(form.get("month")??"");
    const month=rawMonth?parseYearMonth(rawMonth):undefined;
    if(form.get("confirmed")!=="on") throw new DomainError("installment_confirmation","Confirme que o lançamento é a referência deste parcelamento.");
    const [id,revision]=String(form.get("plan")??"").split("/");
    await (await getInstallmentsRepository(owner)).linkReference(owner,{...identity(form),id:z.uuid().parse(id),revision:z.coerce.number().int().positive().parse(revision),confirmed:true});
    const pending=await deliverResponsibilityToSheets(owner,month,id);
    refresh();
    return {status:"success",message:pending?"Referência vinculada no painel; envio à planilha pendente. Status e valores da API foram preservados.":"Referência vinculada por identidade. A atribuição do plano pode ser usada uma vez nesta compra; status e valores da API foram preservados."};
  } catch(error) { return failed(error,form); }
}
