import type { BankSource, StoredBankOpenPreview } from "@/modules/banking/application/bank-repository";
import { observedAmount } from "@/modules/banking/domain/bank-statement";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { formatMoney } from "@/shared/money/money";
import { PreviewCheckForm } from "./preview-check-form";

const moneyInput = (value: bigint) => `${value / 100n},${String(value % 100n).padStart(2, "0")}`;
const dateLabel = (value: string) => value.split("-").reverse().join("/");

export function PreviewTotal({ source, preview }: { source: BankSource; preview: StoredBankOpenPreview }) {
  const receivedTotal = preview.originalTotalCents ?? preview.totalCents;
  const receivedDecimal = preview.originalReportedTotal ?? preview.reportedTotal;
  const rounded = observedAmount(receivedDecimal).roundedToCents;
  const check = preview.check;
  const sourceCurrent = source.lastError === null && source.lastSuccessfulSync !== null
    && preview.observedVersion === source.lastCompletedVersion && preview.resolvedBillId === null
    && preview.periodKey !== "unassigned";
  const active = check?.current === true && sourceCurrent;
  const difference = active ? check.totalCents - receivedTotal : 0n;
  const canSave = sourceCurrent && typeof preview.checkFingerprint === "string";
  const initialAmount = check?.totalCents ?? (receivedTotal < 0n ? 0n : receivedTotal);
  return <div className="bank-preview-amount">
    <span className="bank-preview-label">{active ? "Total conferido no aplicativo" : preview.originalTotalCents !== undefined ? "Parcial recebido da conexão" : "Parcial dos lançamentos disponíveis"}</span>
    <strong>{formatMoney(active ? check.totalCents : receivedTotal)}</strong>
    {active ? <>
      <span className="field-note">Informado por você em {dateLabel(check.checkedOn)}. Não comprova pagamento.</span>
      <span className="field-note">Parcial recebido da conexão: {formatMoney(receivedTotal)}.</span>
      <span className="field-note">{difference === 0n ? "O total conferido coincide com o parcial recebido."
        : `Diferença para o parcial recebido: ${formatMoney(difference < 0n ? -difference : difference)} a ${difference < 0n ? "menos" : "mais"} no aplicativo. A diferença não cria uma compra.`}</span>
    </> : check ? <p className="field-note">Último total conferido: {formatMoney(check.totalCents)} em {dateLabel(check.checkedOn)}.
      {check.active === false ? " Conferência removida; este total permanece somente no histórico." : check.matchedByApi ? " A conexão já informa esse total; a conferência anterior não está sendo usada como substituição." : " A prévia mudou ou a conexão precisa de atualização. Confira novamente antes de usar esse total."}
    </p> : null}
    {preview.originalTotalCents !== undefined ? <span className="field-note">Após retiradas por cancelamento: {formatMoney(preview.totalCents)} (ajuste local).</span> : null}
    {receivedTotal < 0n ? <span className="field-note">Crédito informado pela conexão</span> : null}
    {rounded ? <details className="bank-total-precision"><summary>Precisão do valor</summary>
      <p>Parcial antes do arredondamento: <span className="bank-raw-total">{receivedDecimal}</span> BRL. Exibição arredondada para centavos.</p>
    </details> : null}
    {canSave || check ? <details className="plan-cell-editor"><summary>{active ? "Editar total conferido" : "Conferir total no aplicativo"}</summary>
      <PreviewCheckForm key={`${source.id}:${preview.accountId}:${preview.periodKey}:${check?.revision ?? 0}`} sourceId={source.id} accountId={preview.accountId}
        accountLabel={preview.accountLabel} periodKey={preview.periodKey} expectedVersion={preview.observedVersion}
        expectedFingerprint={preview.checkFingerprint ?? ""} revision={check?.revision ?? 0} amount={moneyInput(initialAmount)}
        today={todayInSaoPaulo()} canSave={canSave} hasCheck={check !== undefined && check.active !== false} />
    </details> : null}
  </div>;
}
