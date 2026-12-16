import type { OwnerContext } from "@/shared/auth/owner-context";
import type { InstallmentIdentity, InstallmentPlanInput, InstallmentResponsibility, InstallmentWorkspace } from "../domain/installment-plan";
export type { InstallmentIdentity, InstallmentPlanInput, InstallmentPlan, InstallmentForecast, InstallmentCandidate, InstallmentWorkspace } from "../domain/installment-plan";

export type CreateInstallmentPlanInput = InstallmentPlanInput & {
  operationKey: string; observation?: InstallmentIdentity | null; manualPurchaseId?: string | null; confirmed: true;
  active?: boolean;
};
export type UpdateInstallmentPlanInput = InstallmentPlanInput & { id: string; revision: number };
export type LinkInstallmentObservationInput = InstallmentIdentity & { id: string; revision: number; installmentNumber: number; confirmed: true };
export type SetInstallmentResponsibilityInput = { id: string; revision: number; responsibility: InstallmentResponsibility | null };
export type LinkInstallmentReferenceInput = InstallmentIdentity & { id: string; revision: number; confirmed: true };
export interface InstallmentsRepository {
  create(context: OwnerContext, input: CreateInstallmentPlanInput): Promise<{ id: string }>;
  update(context: OwnerContext, input: UpdateInstallmentPlanInput): Promise<void>;
  setActive(context: OwnerContext, input: { id: string; revision: number; active: boolean; cancelled?: boolean }): Promise<void>;
  linkObservation(context: OwnerContext, input: LinkInstallmentObservationInput): Promise<void>;
  setResponsibility(context: OwnerContext, input: SetInstallmentResponsibilityInput): Promise<void>;
  linkReference(context: OwnerContext, input: LinkInstallmentReferenceInput): Promise<void>;
  workspace(context: OwnerContext, fromMonth: string, today: string): Promise<InstallmentWorkspace>;
}
