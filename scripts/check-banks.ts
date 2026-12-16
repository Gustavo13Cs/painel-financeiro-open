import { readAuthConfig } from "../src/server/auth/config";
import { readBankPilotConfig } from "../src/modules/banking/application/pluggy-config";
import { PluggyClient } from "../src/modules/banking/infrastructure/pluggy-client";
import { DomainError } from "../src/shared/domain/domain-error";

async function main() {
  if (!readAuthConfig()) throw new DomainError("bank_owner_configuration_missing", "Configure o proprietário do painel antes de consultar bancos.");
  const config = readBankPilotConfig();
  const client = new PluggyClient(config);
  let failed = false;
  for (const connection of config.connections) {
    try {
      const result = await client.inspectItem(connection.itemId);
      console.log(JSON.stringify({ institution: connection.institution,
        status: result.status, consentExpiresAt: result.consentExpiresAt,
        accountCount: result.accountCount, creditCardCount: result.creditCardCount,
        billCount: result.billCount, warnings: result.warnings,
      }));
    } catch (error) {
      failed = true;
      console.error(JSON.stringify({ institution: connection.institution,
        code: error instanceof DomainError ? error.code : "bank_inspection_failed",
        message: error instanceof DomainError ? error.message : "Não foi possível conferir a conexão agora.",
      }));
      if (error instanceof DomainError && ["pluggy_authentication_failed", "pluggy_rate_limited"].includes(error.code)) break;
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({ code: error instanceof DomainError ? error.code : "bank_inspection_failed",
    message: error instanceof DomainError ? error.message : "Não foi possível iniciar a verificação.",
  }));
  process.exitCode = 1;
});
