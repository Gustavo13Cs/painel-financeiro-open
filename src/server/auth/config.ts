import "server-only";

const GOOGLE_ISSUER = "https://accounts.google.com";
const PLACEHOLDER = /^(?:(?:example|replace|your|placeholder|todo|change[-_]?me)(?:$|[-_.])|<|\$\{)/i;

export type AuthConfig = Readonly<{
  secret: string;
  clientId: string;
  clientSecret: string;
  issuer: typeof GOOGLE_ISSUER;
  ownerSubject: string;
}>;

function configuredValue(value: string | undefined): value is string {
  return Boolean(value && !/\s/.test(value) && !PLACEHOLDER.test(value));
}

function validAuthUrl(value: string | undefined, production: boolean): boolean {
  if (!value || !/^https?:\/\/[^/]/.test(value) || /[\s\\?#]/.test(value)) return false;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  const path = url.pathname;
  if (url.username || url.password || !["/", "/api/auth", "/api/auth/"].includes(path)) {
    return false;
  }

  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.protocol === "https:" || (!production && loopback && url.protocol === "http:");
}

export function readAuthConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AuthConfig | null {
  const {
    AUTH_SECRET: secret,
    AUTH_OIDC_CLIENT_ID: clientId,
    AUTH_OIDC_CLIENT_SECRET: clientSecret,
    AUTH_OIDC_ISSUER: issuer,
    APP_OWNER_SUBJECT: ownerSubject,
  } = env;

  if (
    !validAuthUrl(env.NEXTAUTH_URL, env.NODE_ENV === "production") ||
    !configuredValue(secret) ||
    secret.length < 32 ||
    !configuredValue(clientId) ||
    !configuredValue(clientSecret) ||
    issuer !== GOOGLE_ISSUER ||
    !configuredValue(ownerSubject) ||
    !/^[\x21-\x7e]{1,255}$/.test(ownerSubject) ||
    ownerSubject.includes("@")
  ) {
    return null;
  }

  return { secret, clientId, clientSecret, issuer, ownerSubject };
}
