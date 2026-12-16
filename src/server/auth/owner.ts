import "server-only";

import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import type { OwnerContext } from "@/shared/auth/owner-context";
import { readAuthConfig } from "./config";
import { createAuthOptions } from "./options";

export function isAuthenticationConfigured(): boolean {
  return readAuthConfig() !== null;
}

export async function getOwnerContext(): Promise<OwnerContext | null> {
  const config = readAuthConfig();
  if (!config) return null;

  const session = await getServerSession(createAuthOptions(config));
  return session?.user?.id === config.ownerSubject ? { ownerId: config.ownerSubject } : null;
}

export async function requireOwnerContext(): Promise<OwnerContext> {
  const owner = await getOwnerContext();
  if (!owner) redirect("/entrar");
  return owner;
}
