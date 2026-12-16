import type { OwnerContext } from "@/shared/auth/owner-context";
import type { InvestmentWorkspace, MovementInput, PositionInput, WatchInput } from "../domain/portfolio";
export interface InvestmentsRepository {
  workspace(owner:OwnerContext,month:string):Promise<InvestmentWorkspace>;
  createPosition(owner:OwnerContext,input:PositionInput&{operationKey:string}):Promise<{id:string}>;
  updatePosition(owner:OwnerContext,input:PositionInput&{id:string;revision:number}):Promise<void>;
  recordMovement(owner:OwnerContext,input:MovementInput&{operationKey:string}):Promise<void>;
  cancelMovement(owner:OwnerContext,input:{operationKey:string;revision:number;confirmed:true}):Promise<void>;
  createWatch(owner:OwnerContext,input:WatchInput&{operationKey:string}):Promise<{id:string}>;
  updateWatch(owner:OwnerContext,input:WatchInput&{id:string;revision:number}):Promise<void>;
}
