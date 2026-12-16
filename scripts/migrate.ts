import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

async function main() {
  const connectionString = process.env.DATABASE_DIRECT_URL?.trim();
  if (!connectionString || !/^postgres(ql)?:\/\//.test(connectionString)) {
    console.error("Defina DATABASE_DIRECT_URL com a URL da conexão direta ao PostgreSQL.");
    process.exitCode = 1;
    return;
  }

  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
    console.log("Migrações PostgreSQL aplicadas.");
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error("Falha na migração PostgreSQL. Confira a conexão direta, as permissões e os logs do banco.");
  process.exitCode = 1;
});
