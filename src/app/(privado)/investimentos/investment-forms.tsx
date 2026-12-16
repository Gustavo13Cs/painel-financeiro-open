"use client";
import { INVESTMENT_KINDS, MOVEMENT_KINDS } from "@/modules/investments/domain/portfolio";
import { SpendingCommandForm, SpendingConfirmation, SpendingHidden } from "../spending-forms";
import { createPositionAction, updatePositionAction, recordInvestmentMovementAction, cancelInvestmentMovementAction, createWatchAction, updateWatchAction } from "./actions";

type Values=Record<string,string>|undefined;
type IdentityFields={name:string;symbol:string;kind:string};
type PositionFields=IdentityFields&{id:string;institution:string;quantity:string;cost:string;marketValue:string;asOf:string;revision:number};
type WatchFields=IdentityFields&{id:string;target:string;quote:string;quotedOn:string;quoteSource:string;revision:number};
function AssetIdentity({values,defaults}:{values:Values;defaults?:IdentityFields}){
 return <><label><span className="field-label">Nome do ativo</span><input name="name" required maxLength={120} defaultValue={values?.name??defaults?.name} placeholder="Nome conforme o extrato" /></label>
  <div className="spending-form-pair"><label><span className="field-label">Tipo de investimento</span><select name="kind" aria-label="Tipo de investimento" defaultValue={values?.kind??defaults?.kind??"stock"}>{Object.entries(INVESTMENT_KINDS).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
  <label><span className="field-label">Código do ativo</span><input name="symbol" maxLength={20} defaultValue={values?.symbol??defaults?.symbol} placeholder="Opcional para renda fixa" autoCapitalize="characters" /></label></div></>;
}
export function PositionForm({today,operationKey,position}:{today:string;operationKey:string;position?:PositionFields}){
 return <SpendingCommandForm action={position?updatePositionAction:createPositionAction} label={position?`Atualizar posição ${position.name}`:"Cadastrar posição"} submit={position?"Salvar posição":"Cadastrar posição"}>
  {values=><><SpendingHidden values={position?{id:position.id,revision:position.revision}:{operationKey}} /><AssetIdentity values={values} defaults={position} />
   <label><span className="field-label">Instituição ou corretora</span><input name="institution" required maxLength={100} defaultValue={values?.institution??position?.institution} /></label>
   <div className="spending-form-pair"><label><span className="field-label">Quantidade</span><input name="quantity" inputMode="decimal" maxLength={32} defaultValue={values?.quantity??position?.quantity} placeholder="Opcional · até 8 casas decimais" /></label>
   <label><span className="field-label">Valor aplicado da posição (R$)</span><input name="cost" required inputMode="decimal" maxLength={32} defaultValue={values?.cost??position?.cost} placeholder="0,00" /></label></div>
   <div className="spending-form-pair"><label><span className="field-label">Saldo informado no extrato (R$)</span><input name="marketValue" inputMode="decimal" maxLength={32} defaultValue={values?.marketValue??position?.marketValue} placeholder="Deixe vazio se ainda não conferiu" /></label>
   <label><span className="field-label">Data de referência da posição</span><input name="asOf" type="date" required max={today} defaultValue={values?.asOf??position?.asOf??today} /></label></div>
   <p className="field-note">Informe os valores da posição atual conforme seu extrato. O valor aplicado corresponde ao custo da posição que você ainda mantém.</p></>}
 </SpendingCommandForm>;
}
export function InvestmentMovementForm({positions,today,operationKey}:{positions:{id:string;name:string}[];today:string;operationKey:string}){
 return <SpendingCommandForm action={recordInvestmentMovementAction} label="Registrar movimentação de investimento" submit="Registrar movimentação">
  {values=><><SpendingHidden values={{operationKey}} /><label><span className="field-label">Posição relacionada</span><select name="positionId" aria-label="Posição relacionada" required defaultValue={values?.positionId??positions[0]?.id}>{positions.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}</select></label>
   <label><span className="field-label">Tipo de movimentação</span><select name="movementKind" aria-label="Tipo de movimentação" defaultValue={values?.movementKind??"contribution"}>{Object.entries(MOVEMENT_KINDS).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select></label>
   <div className="spending-form-pair"><label><span className="field-label">Valor da movimentação (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount} /></label>
   <label><span className="field-label">Data da movimentação</span><input name="occurredOn" type="date" max={today} required defaultValue={values?.occurredOn??today} /></label></div>
   <label><span className="field-label">Observação</span><input name="note" maxLength={160} defaultValue={values?.note} /></label>
   <p className="field-note">O histórico fica separado do último saldo conferido. Atualize a posição quando conferir um novo extrato. A movimentação aparece no mês da data informada.</p></>}
 </SpendingCommandForm>;
}
export function CancelInvestmentMovementForm({operationKey,revision,name}:{operationKey:string;revision:number;name:string}){
 return <SpendingCommandForm action={cancelInvestmentMovementAction} label={`Cancelar registro ${name}`} submit="Cancelar registro no painel">
  {values=><><SpendingHidden values={{operationKey,revision}} /><SpendingConfirmation checked={values?.confirmed==="on"}>Confirmo o cancelamento deste registro no painel.</SpendingConfirmation><p className="field-note">A operação realizada na instituição permanece sob seu controle.</p></>}
 </SpendingCommandForm>;
}
export function WatchForm({today,operationKey,item}:{today:string;operationKey:string;item?:WatchFields}){
 return <SpendingCommandForm action={item?updateWatchAction:createWatchAction} label={item?`Atualizar referência ${item.name}`:"Acompanhar ativo"} submit={item?"Salvar referência":"Adicionar à lista"}>
  {values=><><SpendingHidden values={item?{id:item.id,revision:item.revision}:{operationKey}} /><AssetIdentity values={values} defaults={item} />
   <label><span className="field-label">Preço para acompanhar (R$)</span><input name="target" inputMode="decimal" maxLength={32} defaultValue={values?.target??item?.target} placeholder="Opcional · definido por você" /></label>
   <div className="spending-form-pair"><label><span className="field-label">Último preço informado (R$)</span><input name="quote" inputMode="decimal" maxLength={32} defaultValue={values?.quote??item?.quote} placeholder="Opcional" /></label>
   <label><span className="field-label">Data do preço</span><input name="quotedOn" type="date" max={today} defaultValue={values?.quotedOn??item?.quotedOn} /></label></div>
   <label><span className="field-label">Fonte da referência</span><input name="quoteSource" maxLength={160} defaultValue={values?.quoteSource??item?.quoteSource} placeholder="Ex.: extrato ou instituição consultada" /></label>
   <p className="field-note">Para registrar um preço, informe também sua data e fonte. As referências são atualizadas por você.</p></>}
 </SpendingCommandForm>;
}
