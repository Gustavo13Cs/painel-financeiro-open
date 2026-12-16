import "server-only";

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SHEETS_INTENT_COOKIE = "sheets-connect-intent";

export function createSheetsIntent(ownerId: string, secret: string, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ ownerId, expires: now + 600_000, nonce: randomBytes(24).toString("base64url") })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(`sheets:${payload}`).digest("base64url")}`;
}

export function hashSheetsIntent(value: string) { return createHash("sha256").update(value).digest("hex"); }

export function validSheetsIntent(value: string | undefined, ownerId: string, secret: string, now = Date.now()) {
  if (!value || value.length > 1024) return false;
  try {
    const [payload, signature, extra] = value.split(".");
    if (!payload || !signature || extra !== undefined) return false;
    const expected = createHmac("sha256", secret).update(`sheets:${payload}`).digest();
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return false;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.ownerId === ownerId && Number.isSafeInteger(data.expires) && data.expires > now && data.expires <= now + 600_000;
  } catch { return false; }
}
