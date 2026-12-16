import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { openBackup, remoteBackupFilePattern, sealBackup, sha256, validateRemoteBackupUrl } from "./backup/archive.ts";
import { pgToolInvocation } from "./backup/pg-tool.ts";

const execute = promisify(execFile);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const within = (child: string, parent: string) => {
  const value = relative(parent, child);
  return value === "" || (value !== ".." && !value.startsWith("..\\") && !value.startsWith("../") && !isAbsolute(value));
};

function resolvePaths() {
  const customOut = process.env.BACKUP_OUTPUT_DIR?.trim();
  if (customOut) {
    const directory = resolve(customOut);
    if (within(directory, root)) throw new Error("BACKUP_PATH_INVALID");
    return { directory, keyDirectory: null, keyFile: null, lockFile: join(directory, ".remote-backup.lock") };
  }
  const local = process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local) || process.platform !== "win32") throw new Error("BACKUP_OUTPUT_DIR_REQUIRED");
  const directory = resolve(local, "painel-financeiro-open-backups", "remotos");
  const keyDirectory = resolve(local, "painel-financeiro-open-secrets");
  if (within(directory, root) || within(keyDirectory, directory) || within(keyDirectory, root)) {
    throw new Error("BACKUP_PATH_INVALID");
  }
  return {
    directory,
    keyDirectory,
    keyFile: join(keyDirectory, "backup.key"),
    lockFile: join(directory, ".remote-backup.lock"),
  };
}

async function restrictDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") return;
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { windowsHide: true, timeout: 15_000 });
  const sid = stdout.trim();
  if (!/^S-1-[0-9-]+$/u.test(sid)) throw new Error("BACKUP_IDENTITY_INVALID");
  await execute("icacls.exe", [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { windowsHide: true, timeout: 15_000 });
}

async function loadEncryptionKey(keyDirectory: string | null, keyFile: string | null, directory: string): Promise<Buffer> {
  const envKey = process.env.BACKUP_ENCRYPTION_KEY_BASE64?.trim();
  if (envKey) {
    const decoded = Buffer.from(envKey, "base64");
    if (decoded.length !== 32) throw new Error("BACKUP_KEY_INVALID");
    return decoded;
  }
  if (!keyDirectory || !keyFile) throw new Error("BACKUP_KEY_MISSING");
  await restrictDirectory(keyDirectory);
  try {
    const existing = await readFile(keyFile);
    if (existing.length !== 32) throw new Error("BACKUP_KEY_INVALID");
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if ((await readdir(directory)).some(name => remoteBackupFilePattern.test(name))) throw new Error("BACKUP_KEY_MISSING");
  try {
    await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const created = await readFile(keyFile);
  if (created.length !== 32) throw new Error("BACKUP_KEY_INVALID");
  return created;
}

async function runBinary(program: string, args: string[], envExtras: Record<string, string>, input?: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((accept, reject) => {
    const child = execFile(
      program,
      args,
      {
        cwd: root,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 180_000,
        windowsHide: true,
        env: { ...process.env, ...envExtras },
      },
      (error, stdout) => (error ? reject(new Error("BACKUP_COMMAND_FAILED")) : accept(stdout)),
    );
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
    child.stdin?.on("error", () => undefined);
  });
}

async function hasNativePgTools(): Promise<boolean> {
  try {
    await runBinary("pg_dump", ["--version"], {});
    await runBinary("pg_restore", ["--version"], {});
    return true;
  } catch {
    return false;
  }
}

async function pgTool(
  native: boolean,
  tool: "pg_dump" | "pg_restore",
  args: string[],
  pgEnv: Record<string, string>,
  input?: Buffer,
  restoreList?: string,
): Promise<Buffer> {
  const invocation = pgToolInvocation(native, tool, args, pgEnv, restoreList);
  return runBinary(invocation.program, invocation.args, invocation.env, input);
}

async function migrationCount(connectionString: string): Promise<number> {
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 15_000 });
  try {
    const result = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations");
    return Number(result.rows[0]?.count ?? "0");
  } finally {
    await pool.end();
  }
}

async function acquireLock(lockFile: string) {
  try {
    return await open(lockFile, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = JSON.parse(await readFile(lockFile, "utf8")) as { pid: number; createdAt: number };
    let alive = true;
    try {
      process.kill(previous.pid, 0);
    } catch (killError) {
      alive = (killError as NodeJS.ErrnoException).code !== "ESRCH";
    }
    if (alive || !Number.isSafeInteger(previous.pid) || Date.now() - previous.createdAt < 2 * 60 * 60 * 1000) {
      throw new Error("BACKUP_BUSY");
    }
    await unlink(lockFile);
    return open(lockFile, "wx", 0o600);
  }
}

async function verifyIsolatedRestore(native: boolean, payload: ReturnType<typeof openBackup>, verifyUrl: string) {
  const parsed = new URL(verifyUrl);
  const adminPool = new pg.Pool({ connectionString: verifyUrl, max: 1 });
  const tempDb = `painel_backup_verify_${randomBytes(8).toString("hex")}`;
  if (!/^painel_backup_verify_[a-f0-9]{16}$/u.test(tempDb)) throw new Error("BACKUP_RESTORE_TARGET_INVALID");
  const dumpBuffer = Buffer.from(payload.database, "base64");
  const listOutput = (await pgTool(native, "pg_restore", ["--list"], {}, dumpBuffer)).toString("utf8");
  const filteredToc = listOutput
    .split(/\r?\n/u)
    .filter(line => !/^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public\s+/u.test(line))
    .join("\n");
  const tocPath = join(dirname(resolvePaths().lockFile), `.verify-${tempDb}.list`);
  let created = false;
  try {
    await adminPool.query(`CREATE DATABASE "${tempDb}"`);
    created = true;
    await writeFile(tocPath, filteredToc, { mode: 0o600 });
    const env = {
      PGHOST: parsed.hostname,
      PGPORT: parsed.port || "5432",
      PGDATABASE: tempDb,
      PGUSER: decodeURIComponent(parsed.username),
      PGPASSWORD: decodeURIComponent(parsed.password),
    };
    await pgTool(native, "pg_restore", ["--no-owner", "--no-acl", "--exit-on-error", "-d", tempDb], env, dumpBuffer, tocPath);
    const targetUrl = new URL(verifyUrl);
    targetUrl.pathname = `/${tempDb}`;
    const restoredMigrations = await migrationCount(targetUrl.toString());
    if (restoredMigrations !== payload.migrations) throw new Error("BACKUP_RESTORE_MIGRATION_MISMATCH");
  } finally {
    try { await unlink(tocPath); } catch { /* ignore */ }
    if (created) await adminPool.query(`DROP DATABASE IF EXISTS "${tempDb}"`);
    await adminPool.end();
  }
}

async function latestRemoteArchive(directory: string) {
  const files = (await readdir(directory)).filter(name => remoteBackupFilePattern.test(name)).sort().reverse();
  if (!files[0]) throw new Error("BACKUP_NOT_FOUND");
  return join(directory, files[0]);
}

async function main() {
  const { directory, keyDirectory, keyFile, lockFile } = resolvePaths();
  await restrictDirectory(directory);
  const lock = await acquireLock(lockFile);
  await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
  try {
    const key = await loadEncryptionKey(keyDirectory, keyFile, directory);
    const native = await hasNativePgTools();
    if (process.argv.includes("--verify")) {
      const payload = openBackup(await readFile(await latestRemoteArchive(directory)), key);
      await pgTool(native, "pg_restore", ["--list"], {}, Buffer.from(payload.database, "base64"));
      const verifyUrl = process.env.VERIFY_RESTORE_DATABASE_URL?.trim();
      if (verifyUrl) await verifyIsolatedRestore(native, payload, verifyUrl);
      console.log(JSON.stringify({ status: "BACKUP_REMOTE_VERIFIED", createdAt: payload.createdAt, isolatedRestore: Boolean(verifyUrl) }));
      return;
    }

    const rawUrl = process.env.REMOTE_DATABASE_DIRECT_URL?.trim() || process.env.DATABASE_DIRECT_URL?.trim();
    const target = validateRemoteBackupUrl(rawUrl);
    const configuration: Record<string, string> = {};
    for (const name of [".env.remote.local", ".env.local", ".env.pluggy.local"]) {
      try {
        configuration[name] = (await readFile(join(root, name))).toString("base64");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    const beforeCount = await migrationCount(target.connectionString);
    const dump = await pgTool(
      native,
      "pg_dump",
      ["--format=custom", "--no-owner", "--no-acl", "--schema=public", "--schema=drizzle"],
      {
        PGHOST: target.host,
        PGPORT: target.port,
        PGDATABASE: target.database,
        PGUSER: target.username,
        PGPASSWORD: target.password,
        PGSSLMODE: target.sslMode,
      },
    );
    const afterCount = await migrationCount(target.connectionString);
    if (!Number.isSafeInteger(beforeCount) || beforeCount < 1 || beforeCount !== afterCount) {
      throw new Error("BACKUP_SCHEMA_CHANGED");
    }

    const createdAt = new Date().toISOString();
    const archive = sealBackup(
      {
        version: 1,
        createdAt,
        migrations: beforeCount,
        database: dump.toString("base64"),
        dumpSha256: sha256(dump),
        configuration,
      },
      key,
    );
    const verified = openBackup(archive, key);
    await pgTool(native, "pg_restore", ["--list"], {}, Buffer.from(verified.database, "base64"));

    const fileName = `painel-remote-${createdAt.replaceAll(/[-:]/gu, "").slice(0, 15)}Z-${randomBytes(4).toString("hex")}.pfb`;
    const filePath = join(directory, fileName);
    const partialPath = `${filePath}.partial`;
    await writeFile(partialPath, archive, { flag: "wx", mode: 0o600 });
    await rename(partialPath, filePath);

    const files = (await readdir(directory)).filter(name => remoteBackupFilePattern.test(name)).sort().reverse();
    for (const old of files.slice(14)) {
      const candidate = join(directory, old);
      if (dirname(candidate) !== directory || !(await stat(candidate)).isFile()) {
        throw new Error("BACKUP_RETENTION_TARGET_INVALID");
      }
      await unlink(candidate);
    }

    await writeFile(
      join(directory, "status.json"),
      JSON.stringify({ version: 1, completedAt: createdAt, fileName, sha256: sha256(archive), archiveVerified: true }),
      { mode: 0o600 },
    );
    console.log(JSON.stringify({ status: "BACKUP_REMOTE_COMPLETE", completedAt: createdAt }));
  } finally {
    await lock.close();
    await unlink(lockFile);
  }
}

main().catch(error => {
  const message = String((error as Error | undefined)?.message ?? "");
  console.error(JSON.stringify({
    status: "BACKUP_FAILED",
    code: /^BACKUP_[A-Z_]+$/u.test(message) ? message : "BACKUP_UNAVAILABLE",
  }));
  process.exitCode = 1;
});
