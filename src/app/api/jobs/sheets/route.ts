import { timingSafeEqual } from "node:crypto";
import { readAuthConfig } from "@/server/auth/config";
import { ensureSheetSources, getSheetSyncService, getSheetsRepository } from "@/server/sheets-composition";
import { syncOverviewToSheets } from "@/server/overview-composition";
import { todayInSaoPaulo } from "@/shared/dates/calendar";
import { getPlanningBillsRepository } from "@/server/planning-bills-composition";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function reply(body: object, status = 200) { return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } }); }

// Vercel Cron sends GET; use the same secret and server-owned identity as POST.
export async function GET(request: Request) { return POST(request); }

export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32 || /^(replace|example|placeholder)/i.test(secret)) return reply({ error: "Agendamento indisponível." }, 503);
  const authorization = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(authorization);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return reply({ error: "Acesso negado." }, 401);
  const config = readAuthConfig();
  if (!config) return reply({ error: "Proprietário não configurado." }, 503);
  // Job ownership comes exclusively from the server configuration, never its request body.
  const owner = { ownerId: config.ownerSubject };
  try {
    if (!await getSheetsRepository().getGrant(owner)) return reply({ status: "awaiting_google", synced: 0, failed: 0 });
    const sources = await ensureSheetSources(owner);
    let synced = 0;
    let failed = 0;
    for (const source of sources) {
      try {
        const service = getSheetSyncService();
        const cells = await getSheetsRepository().listCells(owner, source.id);
        if (source.year >= 2027 && new Set(cells.map(cell => cell.month)).size < 12) await service.ensureYear(owner, source.id);
        if (source.year < 2027 && cells.length === 0) continue;
        await service.sync(owner, source.id);
        if (source.year >= 2027) await (await getPlanningBillsRepository(owner)).sync(owner, source.id);
        const delivery = await syncOverviewToSheets(owner, source.id, todayInSaoPaulo());
        if (delivery.deferred.length > 0) failed += 1;
        else synced += 1;
      }
      catch { failed += 1; }
    }
    return reply({ status: failed ? "needs_attention" : "complete", synced, failed });
  } catch {
    console.error("[sheets] SHEETS_JOB_FAILED");
    return reply({ error: "Não foi possível concluir a sincronização." }, 503);
  }
}
