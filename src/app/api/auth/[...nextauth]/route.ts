import NextAuth from "next-auth";
import type { NextRequest } from "next/server";
import { readAuthConfig } from "@/server/auth/config";
import { createAuthOptions } from "@/server/auth/options";
import { saveSheetsGrant } from "@/server/sheets-composition";
import { SHEETS_INTENT_COOKIE, validSheetsIntent, hashSheetsIntent } from "@/server/auth/google-consent-intent";

export const runtime = "nodejs";

type AuthRouteContext = { params: Promise<{ nextauth: string[] }> };

async function handleAuth(
  request: NextRequest,
  context: AuthRouteContext,
): Promise<Response> {
  const config = readAuthConfig();
  if (!config) {
    return Response.json(
      { error: "Autenticação indisponível." },
      { status: 503, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const intent = request.cookies.get(SHEETS_INTENT_COOKIE)?.value;
  const connectingSheets = validSheetsIntent(intent,
    config.ownerSubject, config.secret);
  const handler = NextAuth(createAuthOptions(config, connectingSheets
    ? (ownerId, account) => saveSheetsGrant(ownerId, account, hashSheetsIntent(intent!)) : undefined));
  const response: Response = await handler(request, context);
  response.headers.set("Cache-Control", "private, no-store");
  if (request.nextUrl.pathname.endsWith("/callback/google")) {
    response.headers.append("Set-Cookie", `${SHEETS_INTENT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${request.nextUrl.protocol === "https:" ? "; Secure" : ""}`);
  }
  return response;
}

export { handleAuth as GET, handleAuth as POST };
