import { describe, expect, it } from "vitest";
import { parseQuantity, formatQuantity, summarizePortfolio, validatePosition, validateWatch, validateMovement, type InvestmentWorkspace, type PositionInput } from "@/modules/investments/domain/portfolio";
import { MAX_CENTS } from "@/shared/money/money";
const today="2026-12-04";
const position:PositionInput={name:"Ativo fictício",symbol:"TEST4",kind:"stock",institution:"Instituição fictícia",quantityAtoms:100_000_000n,costCents:10000n,marketValueCents:12000n,asOf:today};
const workspace=():InvestmentWorkspace=>({month:"2026-12",positions:[{...position,id:"position-fixture",revision:1}],movements:[],watchlist:[]});
describe("carteira manual exata",()=>{
 it.each([["0",0n],["12,12345678",1_212_345_678n],["90071992.54740993",9_007_199_254_740_993n],["",null]])("interpreta quantidade %s",(value,expected)=>expect(parseQuantity(String(value))).toBe(expected));
 it.each(["-1","1.123456789","1e3","NaN","9.999,99",(MAX_CENTS+1n).toString()])("rejeita quantidade inválida %s",value=>expect(()=>parseQuantity(value)).toThrow());
 it("mantém os decimais da quantidade sem ponto flutuante",()=>{expect(formatQuantity(1_212_345_678n)).toBe("12,12345678");expect(formatQuantity(100_000_000n)).toBe("1");expect(formatQuantity(null)).toBe("Não informada");});
 it("não soma aportes novamente ao saldo conferido nem inventa renda no orçamento",()=>{
  const data=workspace();data.movements=[{positionId:"position-fixture",positionName:position.name,operationKey:"contribution-fixture",kind:"contribution",amountCents:5000n,occurredOn:today,note:"",cancelled:false,revision:1}];
  expect(summarizePortfolio(data)).toMatchObject({costCents:10000n,marketValueCents:12000n,differenceCents:2000n,contributionsCents:5000n});
 });
 it("saldo desconhecido torna o total parcial em vez de zero",()=>{
  const data=workspace();data.positions.push({...position,id:"fixed-income-fixture",kind:"fixed-income",symbol:null,quantityAtoms:null,costCents:20000n,marketValueCents:null,revision:1});
  expect(summarizePortfolio(data)).toMatchObject({costCents:30000n,knownValueCents:12000n,marketValueCents:null,differenceCents:null,missingValues:1});
 });
 it("movimentos cancelados e de outro mês não alteram os totais do período",()=>{
  const data=workspace();data.movements=[{positionId:"position-fixture",positionName:position.name,operationKey:"cancelled-fixture",kind:"withdrawal",amountCents:5000n,occurredOn:today,note:"",cancelled:true,revision:2},
    {positionId:"position-fixture",positionName:position.name,operationKey:"past-fixture",kind:"income",amountCents:1000n,occurredOn:"2026-11-30",note:"",cancelled:false,revision:1}];
  expect(summarizePortfolio(data)).toMatchObject({withdrawalsCents:0n,incomeCents:0n,marketValueCents:12000n});
 });
 it("suporta totais acima de 2^53 e não duplica identidades",()=>{
  const data=workspace();data.positions[0]={...data.positions[0]!,costCents:MAX_CENTS,marketValueCents:MAX_CENTS};data.positions.push({...data.positions[0]!,id:"another-fixture"});
  expect(summarizePortfolio(data).costCents).toBe(MAX_CENTS*2n);
  data.positions.push(data.positions[0]!);expect(()=>summarizePortfolio(data)).toThrow();
 });
 it("valida tipo, código, data e dinheiro antes de persistir",()=>{
  expect(validatePosition({...position,symbol:" test4 "},today).symbol).toBe("TEST4");
  expect(()=>validatePosition({...position,symbol:null},today)).toThrow();
  expect(()=>validatePosition({...position,asOf:"2026-12-05"},today)).toThrow();
  expect(()=>validatePosition({...position,costCents:-1n},today)).toThrow();
  expect(validatePosition({...position,symbol:null,kind:"fixed-income",quantityAtoms:null},today).symbol).toBeNull();
 });
 it("cotação requer preço positivo, data passada e fonte; ausência permanece desconhecida",()=>{
  const watch={name:position.name,symbol:position.symbol,kind:position.kind,targetCents:1000n,quoteCents:null,quotedOn:null,quoteSource:null};
  expect(validateWatch(watch,today).quoteCents).toBeNull();
  expect(()=>validateWatch({...watch,quoteCents:1000n},today)).toThrow();
  expect(()=>validateWatch({...watch,quoteCents:1000n,quotedOn:today,quoteSource:""},today)).toThrow();
  expect(()=>validateWatch({...watch,quoteCents:0n,quotedOn:today,quoteSource:"Fonte fictícia"},today)).toThrow();
  expect(validateWatch({...watch,quoteCents:999n,quotedOn:today,quoteSource:"Fonte fictícia"},today).quoteCents).toBe(999n);
 });
 it("movimentação só registra operações já ocorridas e positivas",()=>{
  const movement={positionId:"position-fixture",kind:"contribution" as const,amountCents:100n,occurredOn:today,note:"Extrato fictício"};
  expect(validateMovement(movement,today).amountCents).toBe(100n);
  expect(()=>validateMovement({...movement,occurredOn:"2026-12-05"},today)).toThrow();
  expect(()=>validateMovement({...movement,amountCents:0n},today)).toThrow();
 });
});
