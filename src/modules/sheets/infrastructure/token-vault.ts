import "server-only";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { DomainError } from "@/shared/domain/domain-error";

const MAX_TOKEN_BYTES = 32_768;

function invalidKey(): DomainError {
  return new DomainError("integration_key_invalid", "A chave da integração não está configurada corretamente.");
}

function invalidToken(): DomainError {
  return new DomainError("integration_token_invalid", "Não foi possível recuperar a autorização da integração.");
}

/** Read only on the server; the canonical base64 value must decode to 32 bytes. */
export function readIntegrationKey(
  env: Record<string, string | undefined> = process.env,
): Buffer {
  const encoded = env.INTEGRATION_ENCRYPTION_KEY;
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/u.test(encoded)) throw invalidKey();
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) throw invalidKey();
  return key;
}

function additionalData(context: string): Buffer {
  if (typeof context !== "string" || !context || Buffer.byteLength(context) > 1_024) {
    throw invalidToken();
  }
  // The caller binds both the authenticated owner and the provider in this context.
  return Buffer.from(`v1:${context}`, "utf8");
}

function decodePart(value: string, bytes?: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw invalidToken();
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value || (bytes !== undefined && decoded.length !== bytes)) {
    throw invalidToken();
  }
  return decoded;
}

/** AES-256-GCM with a fresh nonce and an owner/provider-bound authenticated context. */
export class TokenVault {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw invalidKey();
    this.key = Buffer.from(key);
  }

  seal(value: string, context: string): string {
    try {
      if (typeof value !== "string" || !value || Buffer.byteLength(value) > MAX_TOKEN_BYTES) {
        throw invalidToken();
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      cipher.setAAD(additionalData(context));
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"),
        ciphertext.toString("base64url")].join(".");
    } catch {
      throw invalidToken();
    }
  }

  open(sealed: string, context: string): string {
    try {
      if (typeof sealed !== "string" || sealed.length > MAX_TOKEN_BYTES * 2) throw invalidToken();
      const parts = sealed.split(".");
      if (parts.length !== 4 || parts[0] !== "v1") throw invalidToken();
      const iv = decodePart(parts[1]!, 12);
      const tag = decodePart(parts[2]!, 16);
      const ciphertext = decodePart(parts[3]!);
      if (ciphertext.length > MAX_TOKEN_BYTES) throw invalidToken();
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(additionalData(context));
      decipher.setAuthTag(tag);
      const cleartext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return new TextDecoder("utf-8", { fatal: true }).decode(cleartext);
    } catch {
      throw invalidToken();
    }
  }
}
