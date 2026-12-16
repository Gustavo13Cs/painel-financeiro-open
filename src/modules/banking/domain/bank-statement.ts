import { parseLocalDate } from "@/shared/dates/calendar";
import { DomainError } from "@/shared/domain/domain-error";
import { MAX_CENTS } from "@/shared/money/money";

export type BankBillPayment = { id: string; amountCents: bigint; paidOn: string };

export type BankStatement = {
  accountId: string;
  billId: string;
  accountLabel: string;
  totalCents: bigint;
  reportedTotal: string;
  roundedToCents: boolean;
  currency: "BRL";
  dueDate: string;
  closingDate: string | null;
  /** Payments reported in this billing cycle; not necessarily payments of this bill. */
  payments?: BankBillPayment[] | null;
};

/** The original numeric JSON token, captured before a Number can lose precision. */
export type DecimalSource = { decimalSource: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MIN_CENTS = -MAX_CENTS - 1n;
const MAX_DECIMAL_LENGTH = 512;

function fail(code: string): never {
  const messages: Record<string, string> = {
    bank_statement_invalid_id: "A identificação da fatura ou do cartão não é válida.",
    bank_statement_invalid_account: "A fatura não corresponde ao cartão informado.",
    bank_statement_invalid_currency: "A fatura precisa informar valores em reais (BRL).",
    bank_statement_invalid_money: "O valor da fatura não possui uma representação decimal exata.",
    bank_statement_money_out_of_range: "O valor da fatura ultrapassa o limite aceito.",
    bank_statement_precision_limit: "A precisão dos valores recebidos exige revisão antes de calcular o parcial.",
    bank_statement_invalid_date: "A fatura não informa uma data oficial válida.",
    bank_statement_invalid_payments: "Não foi possível conferir os pagamentos informados pela instituição.",
  };
  throw new DomainError(code, messages[code] ?? "Não foi possível conferir a fatura bancária.");
}

function id(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) fail("bank_statement_invalid_id");
  return value.toLowerCase();
}

export type ObservedAmount = { totalCents: bigint; reportedTotal: string; roundedToCents: boolean };

export function reportedDecimal(value: unknown): string {
  const source = typeof value === "string" ? value
    : typeof value === "object" && value !== null && !Array.isArray(value)
      && "decimalSource" in value && Object.hasOwn(value, "decimalSource")
      && Object.keys(value).length === 1 ? value.decimalSource : undefined;
  // Primitive Numbers have already been rounded by a JSON parser and cannot be trusted here.
  if (typeof source !== "string" || source.length > MAX_DECIMAL_LENGTH) fail("bank_statement_invalid_money");
  if (!/^-?(0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(source)) fail("bank_statement_invalid_money");
  return source;
}

export function reportedDecimalSign(value: unknown): -1 | 0 | 1 {
  const source = reportedDecimal(value);
  const coefficient = BigInt(source.split(/[eE]/u)[0]!.replace(".", ""));
  return coefficient < 0n ? -1 : coefficient > 0n ? 1 : 0;
}

export function observedAmount(value: unknown): ObservedAmount {
  const source = reportedDecimal(value);
  const matched = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(source)!;
  const fraction = matched[3] ?? "";
  const digits = `${matched[2]}${fraction}`.replace(/^0+/u, "") || "0";
  if (digits === "0") return { totalCents: 0n, reportedTotal: source, roundedToCents: false };
  const scale = 2n + BigInt(matched[4] ?? "0") - BigInt(fraction.length);
  let magnitude: bigint;
  let roundedToCents = false;
  if (scale >= 0n) {
    if (BigInt(digits.length) + scale > 19n) fail("bank_statement_money_out_of_range");
    magnitude = BigInt(digits) * 10n ** scale;
  } else {
    // A nonzero coefficient shifted beyond all its digits is below 0.1 cent.
    // This branch also bounds the work for extreme negative exponents.
    if (-scale > BigInt(digits.length)) {
      magnitude = 0n;
      roundedToCents = true;
    } else {
      const divisor = 10n ** -scale;
      const coefficient = BigInt(digits);
      const remainder = coefficient % divisor;
      roundedToCents = remainder !== 0n;
      // Observation-only normalization: HALF_AWAY_FROM_ZERO, applied to the magnitude.
      magnitude = coefficient / divisor + (remainder * 2n >= divisor ? 1n : 0n);
    }
  }
  const cents = matched[1] === "-" ? -magnitude : magnitude;
  if (cents < MIN_CENTS || cents > MAX_CENTS) fail("bank_statement_money_out_of_range");
  return { totalCents: cents, reportedTotal: source, roundedToCents };
}

/** Sum provider decimals exactly, then normalize once; never sum rounded line values. */
export function sumObservedAmounts(values: readonly unknown[]): ObservedAmount {
  if (values.length > 10_000) fail("bank_statement_money_out_of_range");
  const parts = values.map(value => {
    const source = reportedDecimal(value);
    const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(source)!;
    const digits = `${match[2]}${match[3] ?? ""}`.replace(/^0+/u, "");
    if (!digits) return { coefficient: 0n, exponent: 0n };
    const trimmed = digits.replace(/0+$/u, "");
    const exponent = BigInt(match[4] ?? "0") - BigInt((match[3] ?? "").length)
      + BigInt(digits.length - trimmed.length);
    // Bound exact aggregation work rather than silently dropping tiny components.
    if (exponent < -512n || exponent > 512n) fail("bank_statement_precision_limit");
    return { coefficient: BigInt(`${match[1]}${trimmed}`), exponent };
  }).filter(part => part.coefficient !== 0n);
  if (parts.length === 0) return observedAmount("0");
  const scale = parts.reduce((lowest, part) => part.exponent < lowest ? part.exponent : lowest, parts[0]!.exponent);
  const sum = parts.reduce((total, part) => total + part.coefficient * 10n ** (part.exponent - scale), 0n);
  if (sum === 0n) return observedAmount("0");
  const negative = sum < 0n;
  const digits = (negative ? -sum : sum).toString();
  const trimmed = digits.replace(/0+$/u, "");
  const exponent = scale + BigInt(digits.length - trimmed.length);
  let result: string;
  if (exponent >= 0n && BigInt(trimmed.length) + exponent <= 511n) {
    // Number conversion below is only a bounded string position/length, never money.
    result = trimmed + "0".repeat(Number(exponent));
  } else if (exponent < 0n && -exponent <= 509n) {
    const places = Number(-exponent);
    result = places >= trimmed.length ? `0.${"0".repeat(places - trimmed.length)}${trimmed}`
      : `${trimmed.slice(0, -places)}.${trimmed.slice(-places)}`;
  } else {
    result = `${trimmed}e${exponent}`;
  }
  if (negative) result = `-${result}`;
  if (result.length > MAX_DECIMAL_LENGTH) fail("bank_statement_precision_limit");
  return observedAmount(result);
}

function civilDate(value: unknown): string {
  // Keep the institution's date as written. Converting its offset could change the due day.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/u.test(value)) {
    fail("bank_statement_invalid_date");
  }
  try { return parseLocalDate(value.slice(0, 10)); }
  catch { return fail("bank_statement_invalid_date"); }
}

function paymentIdentifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail("bank_statement_invalid_payments");
  return value;
}

/** Validate again at the persistence boundary, including callers that bypass the provider parser. */
export function validateBankBillPayments(payments: unknown): void {
  if (payments === null || payments === undefined) return;
  if (!Array.isArray(payments) || payments.length > 1000) fail("bank_statement_invalid_payments");
  const ids = new Set<string>();
  for (const payment of payments) {
    if (payment === null || typeof payment !== "object" || Array.isArray(payment)) fail("bank_statement_invalid_payments");
    const paymentId = paymentIdentifier(payment.id);
    if (ids.has(paymentId) || typeof payment.amountCents !== "bigint"
      || payment.amountCents <= 0n || payment.amountCents > MAX_CENTS) fail("bank_statement_invalid_payments");
    ids.add(paymentId);
    try {
      if (parseLocalDate(payment.paidOn) !== payment.paidOn) fail("bank_statement_invalid_payments");
    } catch { fail("bank_statement_invalid_payments"); }
  }
}

function parseBillPayments(value: unknown): BankBillPayment[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 1000) fail("bank_statement_invalid_payments");
  const result = value.map(payment => {
    if (payment === null || typeof payment !== "object" || Array.isArray(payment)) fail("bank_statement_invalid_payments");
    if (payment.currencyCode !== "BRL") fail("bank_statement_invalid_currency");
    const amount = observedAmount(payment.amount);
    // An effective settlement must be exact; observation-only rounding cannot create a payment.
    if (amount.roundedToCents || amount.totalCents <= 0n) fail("bank_statement_invalid_payments");
    return { id: paymentIdentifier(payment.id), amountCents: amount.totalCents, paidOn: civilDate(payment.paymentDate) };
  });
  validateBankBillPayments(result);
  return result;
}

export function parseBankStatement(
  raw: Record<string, unknown>,
  account: { id: string; name: string },
): BankStatement {
  const accountId = id(account.id);
  const billId = id(raw.id);
  if (raw.accountId !== undefined && id(raw.accountId) !== accountId) fail("bank_statement_invalid_account");
  if (typeof account.name !== "string" || /[\u0000-\u001f\u007f]/u.test(account.name)
    || !account.name.trim() || account.name.trim().length > 160) fail("bank_statement_invalid_account");
  if (raw.totalAmountCurrencyCode !== "BRL") fail("bank_statement_invalid_currency");
  return {
    accountId, billId, accountLabel: account.name.trim(),
    ...observedAmount(raw.totalAmount), currency: "BRL",
    dueDate: civilDate(raw.dueDate),
    closingDate: raw.billClosingDate === null || raw.billClosingDate === undefined
      ? null : civilDate(raw.billClosingDate),
    payments: parseBillPayments(raw.payments),
  };
}
