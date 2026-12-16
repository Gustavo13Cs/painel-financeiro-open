"use client";

import { saveBudgetTargetAction, setDirectExpenseAction, confirmExpenseCoverageAction } from "./actions";
import { CategoryField, SpendingCommandForm, SpendingConfirmation, SpendingHidden } from "../spending-forms";

export function BudgetTargetForm({ month, planKey, label, amount, revision, active }: {
  month: string; planKey: string; label: string; amount: string; revision: number; active: boolean;
}) {
  return <SpendingCommandForm action={saveBudgetTargetAction} label={`Definir orçamento de ${label}`} submit="Salvar orçamento" removeLabel={active ? "Usar previsão da planilha" : undefined}>
    {values => <><SpendingHidden values={{ month, key: planKey, revision }} />
      <label><span className="field-label">Orçamento de {label} (R$)</span><input name="amount" required inputMode="decimal" maxLength={32} defaultValue={values?.amount ?? amount} placeholder="0,00" /></label>
      <p className="field-note">Previsão própria desta comparação. Não confirma uma despesa e não altera o total da fatura.</p>
    </>}
  </SpendingCommandForm>;
}

export function ExpenseCoverageForm({ month, planKey, label, fingerprint, revision, confirmed }: {
  month: string; planKey: string; label: string; fingerprint: string; revision: number; confirmed: boolean;
}) {
  return <SpendingCommandForm action={confirmExpenseCoverageAction} label={`Conferir gastos de ${label}`} submit="Confirmar conferência" removeLabel={confirmed ? "Reabrir conferência" : undefined}>
    {values => <><SpendingHidden values={{ month, key: planKey, fingerprint, revision }} />
      <SpendingConfirmation checked={values?.confirmed === "on"}>Conferi todos os gastos de {label} neste mês, incluindo quando não houve consumo.</SpendingConfirmation>
      <p className="field-note">Novos lançamentos ou alterações exigem outra conferência. Dados pendentes ou divergências não são concluídos por esta confirmação.</p>
    </>}
  </SpendingCommandForm>;
}

export function DirectExpenseForm({ month, bill, planOptions }: {
  month: string; bill: { billId: string; description: string; categoryId: string; planKey: string | null; confirmed: boolean; revision: number };
  planOptions: { key: string; label: string }[];
}) {
  return <SpendingCommandForm action={setDirectExpenseAction} label={`Classificar conta ${bill.description}`} submit="Salvar classificação da conta">
    {values => <><SpendingHidden values={{ month, billId: bill.billId, revision: bill.revision }} />
      <label><span className="field-label">Grupo do planejamento</span><select name="planKey" aria-label="Grupo do planejamento" defaultValue={values?.planKey ?? bill.planKey ?? ""}>
        <option value="">Conta adicional fora da planilha</option>{planOptions.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
      </select></label><CategoryField value={values?.categoryId ?? bill.categoryId} />
      <label className="spending-confirmation"><input type="checkbox" name="confirmed" defaultChecked={values ? values.confirmed === "on" : bill.confirmed} /><span>Confirmo que o valor desta conta representa um gasto já conhecido do mês.</span></label>
      <p className="field-note">A confirmação usa o valor cadastrado da conta, independentemente de pagamento. Desmarque para manter somente como previsão.</p>
    </>}
  </SpendingCommandForm>;
}
