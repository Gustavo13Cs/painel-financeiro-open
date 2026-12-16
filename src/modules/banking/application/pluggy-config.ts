import "server-only";

import { z } from "zod";
import { DomainError } from "@/shared/domain/domain-error";

export type BankPilotConfig = {
  clientId: string;
  clientSecret: string;
  connections: { institution: "nubank" | "mercado-pago"; itemId: string }[];
};

export function readBankPilotConfig(env: Readonly<Record<string, string | undefined>> = process.env): BankPilotConfig {
  const clientId = env.PLUGGY_CLIENT_ID;
  const clientSecret = env.PLUGGY_CLIENT_SECRET;
  const nubank = env.PLUGGY_NUBANK_ITEM_ID;
  const mercadoPago = env.PLUGGY_MERCADO_PAGO_ITEM_ID;
  const uuid = z.uuid();
  if (!uuid.safeParse(clientId).success || !uuid.safeParse(nubank).success || !uuid.safeParse(mercadoPago).success
    || typeof clientSecret !== "string" || clientSecret.length < 16 || clientSecret.length > 1024
    || /[\s\u0000-\u001f\u007f]/u.test(clientSecret) || /^[*•●·.]+$/u.test(clientSecret)
    || /^(example|replace|placeholder|todo|change[-_]?me)/i.test(clientSecret)) {
    throw new DomainError("pluggy_configuration_missing", "Preencha os quatro campos do arquivo privado .env.pluggy.local.");
  }
  if (nubank!.toLowerCase() === mercadoPago!.toLowerCase()) {
    throw new DomainError("pluggy_duplicate_connections", "Use um itemId diferente para cada instituição.");
  }
  return { clientId: clientId!, clientSecret, connections: [
    { institution: "nubank", itemId: nubank! },
    { institution: "mercado-pago", itemId: mercadoPago! },
  ] };
}
