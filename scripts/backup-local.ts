import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { backupFilePattern, openBackup, sealBackup, sha256 } from "./backup/archive.ts";

const execute = promisify(execFile);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const local = process.env.LOCALAPPDATA;
if (!local || !isAbsolute(local) || process.platform !== "win32") throw new Error("BACKUP_WINDOWS_PROFILE_REQUIRED");
const directory = resolve(local, "painel-financeiro-open-backups", "automaticos");
const keyDirectory = resolve(local, "painel-financeiro-open-secrets");
const keyFile = join(keyDirectory, "backup.key");
const lockFile = join(directory, ".backup.lock");
const within = (child: string, parent: string) => { const value = relative(parent, child); return value === "" || value !== ".." && !value.startsWith("..\\") && !isAbsolute(value); };
if (within(directory, root) || within(keyDirectory, directory) || within(keyDirectory, root)) throw new Error("BACKUP_PATH_INVALID");
const compose = ["compose", "--env-file", ".env.local", "exec", "-T", "postgres"];

async function command(program: string, args: string[], input?: Buffer) {
  return new Promise<Buffer>((accept, reject) => {
    const child = execFile(program, args, { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 180_000, windowsHide: true }, (error, stdout) => error ? reject(new Error("BACKUP_COMMAND_FAILED")) : accept(stdout));
    if (input) child.stdin?.end(input); else child.stdin?.end();
    child.stdin?.on("error", () => undefined);
  });
}
async function restrictDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { windowsHide: true, timeout: 15_000 });
  const sid = stdout.trim(); if (!/^S-1-[0-9-]+$/u.test(sid)) throw new Error("BACKUP_IDENTITY_INVALID");
  await execute("icacls.exe", [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { windowsHide: true, timeout: 15_000 });
}
async function privateKey() {
  await restrictDirectory(keyDirectory);
  try { const existing = await readFile(keyFile); if (existing.length !== 32) throw new Error("BACKUP_KEY_INVALID"); return existing; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if ((await readdir(directory)).some(name => backupFilePattern.test(name))) throw new Error("BACKUP_KEY_MISSING");
  try { await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const key = await readFile(keyFile); if (key.length !== 32) throw new Error("BACKUP_KEY_INVALID");
  return key;
}
async function acquire() {
  try { return await open(lockFile, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = JSON.parse(await readFile(lockFile, "utf8")) as { pid: number; createdAt: number };
    let alive = true;
    try { process.kill(previous.pid, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    if (alive || !Number.isSafeInteger(previous.pid) || Date.now() - previous.createdAt < 2 * 60 * 60 * 1000) throw new Error("BACKUP_BUSY");
    await unlink(lockFile); return open(lockFile, "wx", 0o600);
  }
}
async function verifyRestore(payload: ReturnType<typeof openBackup>) {
  const database = "painel_backup_verify_" + randomBytes(8).toString("hex");
  if (!/^painel_backup_verify_[a-f0-9]{16}$/u.test(database)) throw new Error("BACKUP_RESTORE_TARGET_INVALID");
  let created = false;
  try {
    await command("docker", [...compose, "createdb", "-U", "painel", database]); created = true;
    await command("docker", [...compose, "pg_restore", "-U", "painel", "--no-owner", "--exit-on-error", "-d", database], Buffer.from(payload.database, "base64"));
    const count = await command("docker", [...compose, "psql", "-U", "painel", "-d", database, "-Atc", "SELECT count(*) FROM drizzle.__drizzle_migrations"]);
    if (Number(count.toString().trim()) !== payload.migrations) throw new Error("BACKUP_RESTORE_MIGRATION_MISMATCH");
  } finally { if (created) await command("docker", [...compose, "dropdb", "-U", "painel", database]); }
}
async function latestFile() {
  const files = (await readdir(directory)).filter(name => backupFilePattern.test(name)).sort().reverse();
  if (!files[0]) throw new Error("BACKUP_NOT_FOUND"); return join(directory, files[0]);
}
async function main() {
  await restrictDirectory(directory);
  const lock = await acquire(); await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
  try {
    const key = await privateKey();
    if (process.argv.includes("--verify")) {
      const payload = openBackup(await readFile(await latestFile()), key); await verifyRestore(payload);
      console.log(JSON.stringify({ status: "BACKUP_RESTORE_VERIFIED", createdAt: payload.createdAt })); return;
    }
    const configuration: Record<string, string> = {};
    for (const name of [".env.local", ".env.pluggy.local"]) {
      try { configuration[name] = (await readFile(join(root, name))).toString("base64"); }
      catch (error) { if (name === ".env.local" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const count = async () => Number((await command("docker", [...compose, "psql", "-U", "painel", "-d", "painel", "-Atc", "SELECT count(*) FROM drizzle.__drizzle_migrations"])).toString().trim());
    const migrations = await count();
    const dump = await command("docker", [...compose, "pg_dump", "-U", "painel", "-d", "painel", "--format=custom", "--no-owner"]);
    if (!Number.isSafeInteger(migrations) || migrations < 1 || migrations !== await count()) throw new Error("BACKUP_SCHEMA_CHANGED");
    const createdAt = new Date().toISOString();
    const archive = sealBackup({ version: 1, createdAt, migrations, database: dump.toString("base64"), dumpSha256: sha256(dump), configuration }, key);
    const payload = openBackup(archive, key);
    await command("docker", [...compose, "pg_restore", "--list"], Buffer.from(payload.database, "base64"));
    const name = `painel-auto-${createdAt.replaceAll(/[-:]/gu, "").slice(0, 15)}Z-${randomBytes(4).toString("hex")}.pfb`;
    const target = join(directory, name), temporary = target + ".partial";
    await writeFile(temporary, archive, { flag: "wx", mode: 0o600 }); await rename(temporary, target);
    const files = (await readdir(directory)).filter(name => backupFilePattern.test(name)).sort().reverse();
    for (const old of files.slice(14)) {
      const candidate = join(directory, old); if (dirname(candidate) !== directory || !(await stat(candidate)).isFile()) throw new Error("BACKUP_RETENTION_TARGET_INVALID");
      await unlink(candidate);
    }
    await writeFile(join(directory, "status.json"), JSON.stringify({ version: 1, completedAt: createdAt, fileName: name, sha256: sha256(archive), archiveVerified: true }), { mode: 0o600 });
    console.log(JSON.stringify({ status: "BACKUP_COMPLETE", completedAt: createdAt }));
  } finally { await lock.close(); await unlink(lockFile); }
}
main().catch(error => { console.error(JSON.stringify({ status: "BACKUP_FAILED", code: /^BACKUP_[A-Z_]+$/u.test(String(error?.message)) ? error.message : "BACKUP_UNAVAILABLE" })); process.exitCode = 1; });
