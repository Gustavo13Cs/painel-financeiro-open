type PgTool = "pg_dump" | "pg_restore";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const CONTAINER_RESTORE_LIST = "/tmp/painel-backup-restore.list";

/** Keep native and Docker restores on the same TOC, including the public-schema exclusion. */
export function pgToolInvocation(
  native: boolean,
  tool: PgTool,
  args: string[],
  pgEnv: Record<string, string>,
  restoreList?: string,
) {
  // libpq otherwise looks for a private root.crt even when the OS trusts the server's public CA.
  const toolEnv: Record<string, string> = tool === "pg_dump" && pgEnv.PGSSLMODE === "verify-full"
    ? { ...pgEnv, PGSSLROOTCERT: pgEnv.PGSSLROOTCERT ?? "system" }
    : pgEnv;
  if (native) {
    return { program: tool, args: [...args, ...(restoreList ? ["--use-list", restoreList] : [])], env: toolEnv };
  }

  // A loopback URL belongs to the host running Node, not the temporary tools container.
  const loopback = LOOPBACK_HOSTS.has(toolEnv.PGHOST?.toLowerCase() ?? "");
  const env: Record<string, string> = { ...toolEnv };
  if (loopback) env.PGHOST = "host.docker.internal";
  return {
    program: "docker",
    args: [
      "run", "--rm", "-i",
      ...(loopback ? ["--add-host", "host.docker.internal:host-gateway"] : []),
      ...(restoreList ? ["--volume", `${restoreList}:${CONTAINER_RESTORE_LIST}:ro`] : []),
      ...Object.keys(env).flatMap(name => ["-e", name]),
      "postgres:17-alpine", tool, ...args,
      ...(restoreList ? ["--use-list", CONTAINER_RESTORE_LIST] : []),
    ],
    env,
  };
}
