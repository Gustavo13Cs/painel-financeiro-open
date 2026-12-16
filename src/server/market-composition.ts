import "server-only";

import { BcbEconomyClient } from "@/modules/market/infrastructure/bcb-economy-client";

const economyClient = new BcbEconomyClient();

/** Call only after the route has verified the owner; contains no portfolio data. */
export function getEconomyIndicators() {
  return economyClient.getEconomyIndicators();
}