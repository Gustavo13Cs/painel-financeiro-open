import { describe, expect, it } from "vitest";
import { pgToolInvocation } from "../../../scripts/backup/pg-tool.ts";

describe("ferramentas PostgreSQL do backup remoto", () => {
  const args = ["--no-owner", "--no-acl", "--exit-on-error", "-d", "painel_backup_verify_fixture"];
  const env = { PGHOST: "127.0.0.1", PGPORT: "55439", PGUSER: "fixture", PGPASSWORD: "fixture_only" };

  it("aplica a lista filtrada também no Docker para não recriar o schema public", () => {
    const list = "C:\\private backups\\restore.list";
    const native = pgToolInvocation(true, "pg_restore", args, env, list);
    const docker = pgToolInvocation(false, "pg_restore", args, env, list);

    expect(native.args).toContain(list);
    expect(docker.args).toContain(`${list}:/tmp/painel-backup-restore.list:ro`);
    expect(docker.args.slice(-2)).toEqual(["--use-list", "/tmp/painel-backup-restore.list"]);
    expect(docker.args).toContain("--exit-on-error");
    expect(docker.args).not.toContain(env.PGPASSWORD);
  });

  it.each(["localhost", "127.0.0.1", "::1", "[::1]"])("alcança o PostgreSQL do host para %s", host => {
    const docker = pgToolInvocation(false, "pg_restore", args, { ...env, PGHOST: host });
    expect(docker.env.PGHOST).toBe("host.docker.internal");
    expect(docker.args).toContain("host.docker.internal:host-gateway");
    expect(pgToolInvocation(true, "pg_restore", args, { ...env, PGHOST: host }).env.PGHOST).toBe(host);
  });

  it("preserva o host remoto do dump e dispensa volume quando não há lista", () => {
    const remoteEnv = { ...env, PGHOST: "ep-fixture.neon.tech" };
    const docker = pgToolInvocation(false, "pg_dump", ["--format=custom"], remoteEnv);
    expect(docker.env).toEqual(remoteEnv);
    expect(docker.args).not.toContain("--add-host");
    expect(docker.args).not.toContain("--volume");
    expect(docker.args).not.toContain("--use-list");
  });

  it.each([true, false])("usa CAs do sistema no dump verify-full, preservando o restore local (nativo=%s)", native => {
    const remoteEnv = { ...env, PGHOST: "ep-fixture.neon.tech", PGSSLMODE: "verify-full" };
    const dump = pgToolInvocation(native, "pg_dump", ["--format=custom"], remoteEnv);
    expect(dump.env).toMatchObject({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" });
    if (!native) expect(dump.args).toContain("PGSSLROOTCERT");
    expect(remoteEnv).not.toHaveProperty("PGSSLROOTCERT");

    const restore = pgToolInvocation(native, "pg_restore", args, env);
    expect(restore.env).not.toHaveProperty("PGSSLROOTCERT");
    expect(restore.env).not.toHaveProperty("PGSSLMODE");
    expect(restore.args).not.toContain("PGSSLROOTCERT");
  });

  it("preserva uma CA explícita e não injeta system em modos TLS mais fracos", () => {
    const certificate = "/private/ca.crt";
    const explicit = pgToolInvocation(true, "pg_dump", [], { ...env, PGSSLMODE: "verify-full", PGSSLROOTCERT: certificate });
    expect(explicit.env.PGSSLROOTCERT).toBe(certificate);
    for (const PGSSLMODE of ["require", "verify-ca"]) {
      expect(pgToolInvocation(false, "pg_dump", [], { ...env, PGSSLMODE }).env).not.toHaveProperty("PGSSLROOTCERT");
    }
  });
});
