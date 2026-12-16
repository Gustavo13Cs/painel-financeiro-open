import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  backupFilePattern,
  openBackup,
  remoteBackupFilePattern,
  sealBackup,
  sha256,
  validateRemoteBackupUrl,
} from "../../../scripts/backup/archive.ts";

const payload = () => ({ version: 1 as const, createdAt: "2026-12-04T12:00:00.000Z", migrations: 9,
  dumpSha256: sha256(Buffer.from("fictional-database")), database: Buffer.from("fictional-database").toString("base64"),
  configuration: { ".env.local": Buffer.from("FICTIONAL_SECRET=fixture-only").toString("base64") } });
describe("backup cifrado local", () => {
  it("recupera banco e configuração sem expor o texto original no arquivo", () => {
    const key = randomBytes(32), data = payload(), archive = sealBackup(data, key);
    expect(openBackup(archive, key)).toEqual(data);
    expect(archive.includes(Buffer.from("fixture-only"))).toBe(false);
    expect(archive.includes(Buffer.from(data.database))).toBe(false);
  });
  it("usa nonce diferente e rejeita chave errada, truncamento e adulteração", () => {
    const key = randomBytes(32), data = payload(), first = sealBackup(data, key), second = sealBackup(data, key);
    expect(first.equals(second)).toBe(false);
    expect(() => openBackup(first, randomBytes(32))).toThrow();
    expect(() => openBackup(first.subarray(0, 20), key)).toThrow();
    first[first.length - 1] = first[first.length - 1]! ^ 1;
    expect(() => openBackup(first, key)).toThrow();
  });
  it("verifica integridade do dump e restringe os nomes de configuração", () => {
    const key = randomBytes(32);
    expect(() => openBackup(sealBackup({ ...payload(), dumpSha256: "0".repeat(64) }, key), key)).toThrow();
    expect(() => openBackup(sealBackup({ ...payload(), configuration: { "../secret": "fixture" } }, key), key)).toThrow();
  });
  it("retenção reconhece somente arquivos do backup automático", () => {
    expect(backupFilePattern.test("painel-auto-20261204T120000Z-1234abcd.pfb")).toBe(true);
    for (const name of ["before-purchases.dump", "../painel-auto-20261204T120000Z-1234abcd.pfb", "backup.key", "painel-auto-20261204T120000Z-1234abcd.pfb.partial"]) expect(backupFilePattern.test(name)).toBe(false);
  });

  it("valida URLs de backup remoto exigindo host não local e TLS", () => {
    expect(remoteBackupFilePattern.test("painel-remote-20261209T120000Z-1234abcd.pfb")).toBe(true);
    expect(remoteBackupFilePattern.test("painel-auto-20261209T120000Z-1234abcd.pfb")).toBe(false);
    const key = randomBytes(32);
    const remoteArchive = sealBackup({
      ...payload(),
      configuration: { ".env.remote.local": Buffer.from("REMOTE=fixture").toString("base64") },
    }, key);
    expect(openBackup(remoteArchive, key).configuration).toHaveProperty(".env.remote.local");

    const valid = validateRemoteBackupUrl("postgresql://fixture_user:fixture_pass@ep-fictitious.sa-east-1.aws.neon.tech/neondb?sslmode=verify-full");
    expect(valid).toMatchObject({ host: "ep-fictitious.sa-east-1.aws.neon.tech", database: "neondb", sslMode: "verify-full" });
    expect(validateRemoteBackupUrl("postgresql://fixture_user:fixture_pass@ep-fictitious.neon.tech/neondb").sslMode).toBe("verify-full");

    for (const invalidUrl of [
      "",
      "postgresql://painel:local@127.0.0.1:5432/painel?sslmode=require",
      "postgresql://painel:local@localhost:5432/painel?sslmode=verify-full",
      "postgresql://fixture_user:fixture_pass@ep-fictitious.neon.tech/neondb?sslmode=disable",
      "postgresql://fixture_user:fixture_pass@ep-fictitious.neon.tech/neondb?sslmode=prefer",
      "https://ep-fictitious.neon.tech/neondb",
    ]) {
      expect(() => validateRemoteBackupUrl(invalidUrl)).toThrow();
    }
  });
});
