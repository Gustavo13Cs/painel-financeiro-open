import type { AuthConfig } from "./config";

type Owner = Pick<AuthConfig, "issuer" | "ownerSubject">;
type AccountClaims = { provider: unknown; type: unknown; providerAccountId: unknown };
type ProfileClaims = { iss?: unknown; sub?: unknown };
const OWNER_TOKEN_VERSION = 1;

function ownerClaims(owner: Owner) {
  return {
    sub: owner.ownerSubject,
    ownerIssuer: owner.issuer,
    ownerVersion: OWNER_TOKEN_VERSION,
  };
}

export function ownerClaimsForSignIn(
  owner: Owner,
  account: AccountClaims | null,
  profile: ProfileClaims | undefined,
) {
  if (
    account?.provider !== "google" ||
    account.type !== "oauth" ||
    account.providerAccountId !== owner.ownerSubject ||
    profile?.iss !== owner.issuer ||
    profile.sub !== owner.ownerSubject
  ) {
    return null;
  }

  return ownerClaims(owner);
}

export function ownerClaimsFromToken(owner: Owner, token: Record<string, unknown>) {
  if (
    token.sub !== owner.ownerSubject ||
    token.ownerIssuer !== owner.issuer ||
    token.ownerVersion !== OWNER_TOKEN_VERSION
  ) {
    return null;
  }

  return ownerClaims(owner);
}
