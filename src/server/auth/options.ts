import "server-only";

import type { Account, NextAuthOptions } from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import type { AuthConfig } from "./config";
import { ownerClaimsForSignIn, ownerClaimsFromToken } from "./policy";

const SESSION_MAX_AGE = 60 * 60;

export function createAuthOptions(config: AuthConfig,
  saveSheetsGrant?: (ownerId: string, account: Account) => Promise<void>,
): NextAuthOptions {
  return {
    secret: config.secret,
    providers: [
      GoogleProvider({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        authorization: { params: { scope: "openid" } },
        profile: (profile) => ({ id: profile.sub }),
      }),
    ],
    pages: { signIn: "/entrar", error: "/entrar" },
    session: { strategy: "jwt", maxAge: SESSION_MAX_AGE },
    jwt: { maxAge: SESSION_MAX_AGE },
    callbacks: {
      async signIn({ account, profile }) {
        const claims = ownerClaimsForSignIn(config, account, profile);
        if (!claims) return false;
        if (account?.scope?.split(/\s+/).includes("https://www.googleapis.com/auth/spreadsheets")) {
          await saveSheetsGrant?.(claims.sub!, account);
        }
        return true;
      },
      jwt({ token, account, profile, trigger }) {
        const claims = trigger === "signIn" || trigger === "signUp"
          ? ownerClaimsForSignIn(config, account, profile)
          : ownerClaimsFromToken(config, token);

        // NextAuth removes an invalid session cookie when its JWT callback throws.
        if (!claims) throw new Error("Sessão inválida.");
        return claims;
      },
      session({ session, token }) {
        const claims = ownerClaimsFromToken(config, token);
        if (!claims) throw new Error("Sessão inválida.");
        return { user: { id: claims.sub }, expires: session.expires };
      },
    },
    logger: {
      // The client-facing NextAuth logger can supply arbitrary codes and metadata.
      error: () => console.error("[auth] AUTHENTICATION_ERROR"),
      warn: () => console.warn("[auth] AUTHENTICATION_WARNING"),
      debug: () => undefined,
    },
  };
}
