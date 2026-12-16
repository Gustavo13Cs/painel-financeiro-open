import type { Pool } from "pg";

/** Capture every pre-existing column, preserving exact numeric JSON tokens.
 * Additive migrations may introduce columns without changing any old value. */
export async function upgradeSnapshot(pool: Pool, tables: readonly string[]) {
  const columns = new Map<string, string[]>();
  for (const table of tables) {
    if (!/^[a-z_]+$/u.test(table)) throw new Error("Unexpected test table");
    const rows = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position", [table]);
    const names = rows.rows.map(row => String(row.column_name));
    if (!names.length || names.some(name => !/^[a-z_]+$/u.test(name))) throw new Error("Unexpected test columns");
    columns.set(table, names);
  }
  return () => Promise.all(tables.map(async table => (await pool.query(`SELECT row_to_json(t)::text AS data FROM (SELECT ${columns.get(table)!.join(",")} FROM ${table}) t ORDER BY 1`)).rows));
}
