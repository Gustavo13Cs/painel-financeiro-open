import { timingSafeEqual } from "node:crypto";
import { readAuthConfig } from "@/server/auth/config";
import { bankConfigReady, ensureBankSources, getBankSyncService } from "@/server/bank-composition";
import { synchronizeCardObservations } from "@/server/cards-composition";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function reply(body: object, status = 200) { return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } }); }

// Vercel Cron sends GET; use the same secret and server-owned identity as POST.
export async function GET(request: Request) { return POST(request); }

export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32 || /^(replace|example|placeholder)/i.test(secret)) return reply({ error: "Agendamento indisponível." }, 503);
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return reply({ error: "Acesso negado." }, 401);
  const auth = readAuthConfig();
  if (!auth) return reply({ error: "Proprietário não configurado." }, 503);
  if (!bankConfigReady()) return reply({ status: "awaiting_configuration", synced: 0, skipped: 0, failed: 0 });
  const owner = { ownerId: auth.ownerSubject };
  try {
    const sources = await ensureBankSources(owner);
    let synced = 0; let skipped = 0; let failed = 0;
    for (const source of sources) {
      try {
        const result = await getBankSyncService().sync(owner, source.id);
        if (result.status === "synced") synced += 1; else skipped += 1;
      } catch { failed += 1; }
    }
    await synchronizeCardObservations(owner);
    return reply({ status: failed ? "needs_attention" : "complete", synced, skipped, failed });
  } catch {
    console.error("[banks] BANK_JOB_FAILED");
    return reply({ error: "Não foi possível concluir a consulta bancária." }, 503);
  }
}
