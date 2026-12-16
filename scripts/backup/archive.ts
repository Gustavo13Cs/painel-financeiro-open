import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

const MAGIC = Buffer.from("PFINBKP1");
export type BackupPayload = { version: 1; createdAt: string; migrations: number; dumpSha256: string;
  database: string; configuration: Record<string, string> };
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export function sealBackup(payload: BackupPayload, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error("BACKUP_KEY_INVALID");
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(payload)))), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}
export function openBackup(archive: Buffer, key: Buffer): BackupPayload {
  if (key.length !== 32 || archive.length < 37 || !archive.subarray(0, 8).equals(MAGIC)) throw new Error("BACKUP_ARCHIVE_INVALID");
  const cipher = createDecipheriv("aes-256-gcm", key, archive.subarray(8, 20));
  cipher.setAuthTag(archive.subarray(20, 36));
  const bytes = Buffer.concat([cipher.update(archive.subarray(36)), cipher.final()]);
  const payload = JSON.parse(gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }).toString("utf8")) as BackupPayload;
  if (payload.version !== 1 || !Number.isSafeInteger(payload.migrations) || payload.migrations < 1
    || Number.isNaN(Date.parse(payload.createdAt)) || typeof payload.database !== "string"
    || !payload.configuration || Array.isArray(payload.configuration)
    || !Object.entries(payload.configuration).every(([name, value]) => [".env.local", ".env.pluggy.local", ".env.remote.local"].includes(name) && typeof value === "string")
    || sha256(Buffer.from(payload.database, "base64")) !== payload.dumpSha256) throw new Error("BACKUP_PAYLOAD_INVALID");
  return payload;
}
export const backupFilePattern = /^painel-auto-\d{8}T\d{6}Z-[a-f0-9]{8}\.pfb$/u;
export const remoteBackupFilePattern = /^painel-remote-\d{8}T\d{6}Z-[a-f0-9]{8}\.pfb$/u;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "postgres"]);
const ALLOWED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

export function validateRemoteBackupUrl(rawUrl: string | undefined): {
  connectionString: string;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
  sslMode: string;
} {
  if (!rawUrl || !rawUrl.trim()) throw new Error("BACKUP_REMOTE_URL_MISSING");
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("BACKUP_REMOTE_URL_INVALID");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) throw new Error("BACKUP_REMOTE_URL_INVALID");
  const host = parsed.hostname.toLowerCase();
  if (!host || LOCAL_HOSTS.has(host)) throw new Error("BACKUP_REMOTE_HOST_LOCAL");
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/u, ""));
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!database || !username || !password) throw new Error("BACKUP_REMOTE_URL_INVALID");
  const requestedSsl = parsed.searchParams.get("sslmode")?.toLowerCase() ?? "verify-full";
  if (!ALLOWED_SSL_MODES.has(requestedSsl)) throw new Error("BACKUP_REMOTE_TLS_REQUIRED");
  parsed.searchParams.set("sslmode", requestedSsl);
  return {
    connectionString: parsed.toString(),
    host: parsed.hostname,
    port: parsed.port || "5432",
    database,
    username,
    password,
    sslMode: requestedSsl,
  };
}
