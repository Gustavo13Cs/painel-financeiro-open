import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";
import { parseLocalDate, parseYearMonth } from "@/shared/dates/calendar";

export const INVESTMENT_KINDS = { stock: "Ações", "fixed-income": "Renda fixa", fii: "FIIs", etf: "ETFs" } as const;
export const MOVEMENT_KINDS = { contribution: "Aporte", withdrawal: "Resgate", income: "Rendimento recebido", fee: "Taxa" } as const;
export type InvestmentKind = keyof typeof INVESTMENT_KINDS;
export type MovementKind = keyof typeof MOVEMENT_KINDS;
export type PositionInput = { name: string; symbol: string | null; kind: InvestmentKind; institution: string;
  quantityAtoms: bigint | null; costCents: bigint; marketValueCents: bigint | null; asOf: string };
export type Position = PositionInput & { id: string; revision: number };
export type MovementInput = { positionId: string; kind: MovementKind; amountCents: bigint; occurredOn: string; note: string };
export type Movement = MovementInput & { operationKey: string; positionName: string; cancelled: boolean; revision: number };
export type WatchInput = { name: string; symbol: string | null; kind: InvestmentKind; targetCents: bigint | null;
  quoteCents: bigint | null; quotedOn: string | null; quoteSource: string | null };
export type WatchItem = WatchInput & { id: string; revision: number };
export type InvestmentWorkspace = { month: string; positions: Position[]; movements: Movement[]; watchlist: WatchItem[] };
export function investmentError(code = "investment_invalid_data"): never {
  const messages: Record<string,string> = { investment_stale_revision: "Este registro mudou. Atualize a página antes de salvar.",
    investment_not_found: "Registro de investimento não encontrado.", investment_duplicate: "Este ativo já está cadastrado nesta lista ou instituição.",
    investment_operation_conflict: "Esta operação já foi registrada com outros dados.", investment_future_date: "Informe uma data que já ocorreu." };
  throw new DomainError(code,messages[code]??"Confira os dados do investimento e os valores informados.");
}
export function investmentText(value: string, max: number, empty = false) {
  if(typeof value!=="string"||(!empty&&!value.trim())||value.trim().length>max||/[\u0000-\u001f\u007f]/u.test(value))investmentError();
  return value.trim().normalize("NFC");
}
export function investmentMoney(value: bigint, positive=false) { if(typeof value!=="bigint"||value<(positive?1n:0n)||value>MAX_CENTS)investmentError();return value; }
export function parseQuantity(value: string): bigint | null {
  if(value==="")return null;
  if(!/^\d+(?:[.,]\d{1,8})?$/u.test(value))investmentError();
  const [whole="0",fraction=""]=value.split(/[.,]/u);const quantity=BigInt(whole)*100_000_000n+BigInt(fraction.padEnd(8,"0"));
  if(quantity>MAX_CENTS)investmentError();return quantity;
}
export function formatQuantity(atoms: bigint | null) {
  if(atoms===null)return "Não informada";
  investmentMoney(atoms);const fraction=(atoms%100_000_000n).toString().padStart(8,"0").replace(/0+$/u,"");
  return (atoms/100_000_000n).toString()+(fraction?","+fraction:"");
}
export function validateIdentity(input: {name:string;symbol:string|null;kind:InvestmentKind}) {
  if(!Object.hasOwn(INVESTMENT_KINDS,input.kind))investmentError();
  if(input.symbol!==null&&typeof input.symbol!=="string")investmentError();
  const name=investmentText(input.name,120),symbol=input.symbol===null||input.symbol.trim()===""?null:input.symbol.trim().toUpperCase();
  if(symbol===null?input.kind!=="fixed-income":! /^[A-Z0-9][A-Z0-9.-]{0,19}$/u.test(symbol))investmentError();
  return {name,symbol,kind:input.kind};
}
function notFuture(date:string,today:string){parseLocalDate(date);parseLocalDate(today);if(date>today)investmentError("investment_future_date");return date;}
export function validatePosition(input:PositionInput,today:string):PositionInput{
  const identity=validateIdentity(input);
  return {...identity,institution:investmentText(input.institution,100),quantityAtoms:input.quantityAtoms===null?null:investmentMoney(input.quantityAtoms),
    costCents:investmentMoney(input.costCents),marketValueCents:input.marketValueCents===null?null:investmentMoney(input.marketValueCents),asOf:notFuture(input.asOf,today)};
}
export function validateMovement(input:MovementInput,today:string):MovementInput{
  if(!Object.hasOwn(MOVEMENT_KINDS,input.kind))investmentError();
  return {...input,amountCents:investmentMoney(input.amountCents,true),occurredOn:notFuture(input.occurredOn,today),note:investmentText(input.note,160,true)};
}
export function validateWatch(input:WatchInput,today:string):WatchInput{
  const identity=validateIdentity(input),targetCents=input.targetCents===null?null:investmentMoney(input.targetCents,true);
  if(input.quoteCents===null){if(input.quotedOn!==null||input.quoteSource!==null)investmentError();return {...identity,targetCents,quoteCents:null,quotedOn:null,quoteSource:null};}
  if(input.quotedOn===null||input.quoteSource===null)investmentError();
  return {...identity,targetCents,quoteCents:investmentMoney(input.quoteCents,true),quotedOn:notFuture(input.quotedOn,today),quoteSource:investmentText(input.quoteSource,160)};
}
/** Snapshots and cash-flow history are distinct. A contribution never changes a snapshot implicitly. */
export function summarizePortfolio(workspace:InvestmentWorkspace){
  parseYearMonth(workspace.month);let costCents=0n,knownValueCents=0n,missingValues=0,contributionsCents=0n,withdrawalsCents=0n,incomeCents=0n,feesCents=0n;
  const distribution=new Map<InvestmentKind,bigint>();
  const positionIds=new Set<string>(),movementIds=new Set<string>();
  for(const position of workspace.positions){if(!position.id||positionIds.has(position.id)||!Object.hasOwn(INVESTMENT_KINDS,position.kind))investmentError();positionIds.add(position.id);parseLocalDate(position.asOf);investmentMoney(position.costCents);costCents+=position.costCents;
    if(position.marketValueCents===null)missingValues++;else{investmentMoney(position.marketValueCents);knownValueCents+=position.marketValueCents;distribution.set(position.kind,(distribution.get(position.kind)??0n)+position.marketValueCents);}}
  for(const movement of workspace.movements){if(!movement.operationKey||movementIds.has(movement.operationKey))investmentError();movementIds.add(movement.operationKey);parseLocalDate(movement.occurredOn);if(movement.cancelled||movement.occurredOn.slice(0,7)!==workspace.month)continue;investmentMoney(movement.amountCents,true);
    if(movement.kind==="contribution")contributionsCents+=movement.amountCents;else if(movement.kind==="withdrawal")withdrawalsCents+=movement.amountCents;else if(movement.kind==="income")incomeCents+=movement.amountCents;else if(movement.kind==="fee")feesCents+=movement.amountCents;else investmentError();}
  const marketValueCents=missingValues>0?null:knownValueCents;
  return {costCents,knownValueCents,marketValueCents,missingValues,differenceCents:marketValueCents===null?null:marketValueCents-costCents,
    contributionsCents,withdrawalsCents,incomeCents,feesCents,distribution:[...distribution].map(([kind,amountCents])=>({kind,label:INVESTMENT_KINDS[kind],amountCents}))};
}
