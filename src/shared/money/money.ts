import { DomainError } from "@/shared/domain/domain-error";

export const MAX_CENTS = 9_223_372_036_854_775_807n;

const wholeReais = new Intl.NumberFormat("pt-BR");

export function parseMoney(value: string): bigint {
  if (!/^\d+(?:[.,]\d{1,2})?$/u.test(value)) {
    throw new DomainError("invalid_money", "Informe um valor com até duas casas decimais.");
  }

  const [reais = "0", fraction = ""] = value.split(/[.,]/u);
  const cents = BigInt(reais) * 100n + BigInt(fraction.padEnd(2, "0"));

  if (cents > MAX_CENTS) {
    throw new DomainError("money_out_of_range", "O valor ultrapassa o limite aceito.");
  }

  return cents;
}

export function formatMoney(cents: bigint): string {
  const negative = cents < 0n;
  const absoluteCents = negative ? -cents : cents;
  const reais = wholeReais.format(absoluteCents / 100n);
  const fraction = (absoluteCents % 100n).toString().padStart(2, "0");

  return `${negative ? "-" : ""}R$\u00a0${reais},${fraction}`;
}
