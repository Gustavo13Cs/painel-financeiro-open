import { readFileSync } from "node:fs";

/** Full upgrades must apply every current entry; historical cut points remain explicit in their tests. */
const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: unknown[] };
export const currentMigrationCount = String(journal.entries.length);
