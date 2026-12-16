// Local scheduler. It receives no Google token and invokes the authenticated app job.
import { writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const secret = process.env.CRON_SECRET;
const base = process.env.SHEETS_JOB_BASE_URL ?? process.env.NEXTAUTH_URL;
if (!secret || secret.length < 32 || /^(replace|example|placeholder)/i.test(secret) || !base) {
  console.error("[sheets-worker] CONFIGURATION_REQUIRED"); process.exit(1);
}
let url;
try {
  const origin = new URL(base);
  if (origin.username || origin.password || !["http:", "https:"].includes(origin.protocol)) throw new Error();
  if (origin.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]", "web"].includes(origin.hostname)) throw new Error();
  url = new URL("/api/jobs/sheets", origin.origin);
} catch { console.error("[sheets-worker] INVALID_URL"); process.exit(1); }

const once = process.argv.includes("--once");
const pidFile = fileURLToPath(new URL("../tmp/sheets-worker.pid", import.meta.url));
if (!once) { try { writeFileSync(pidFile, String(process.pid), { mode: 0o600 }); } catch { /* Container has no local tmp directory. */ } }
let stopped = false;
let timer;
let retryIndex = 0;
const retryDelays = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];
const shutdown = new AbortController();
function stop() { stopped = true; clearTimeout(timer); shutdown.abort(); try { if (!once) unlinkSync(pidFile); } catch {} }
process.on("SIGTERM", stop); process.on("SIGINT", stop);

async function tick() {
  let delay = 300_000;
  try {
    const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.any([AbortSignal.timeout(240_000), shutdown.signal]), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (!result || Array.isArray(result) || !["complete", "needs_attention", "awaiting_google"].includes(result.status)
      || ![result.synced, result.failed].every(value => Number.isSafeInteger(value) && value >= 0)
      || (result.status === "needs_attention") !== (result.failed > 0)
      || (result.status === "awaiting_google" && result.synced !== 0)) throw new Error();
    if (stopped) return;
    retryIndex = 0;
    if (result.failed > 0) { console.error("[sheets-worker] SYNC_NEEDS_ATTENTION"); if (once) process.exitCode = 1; }
    else console.log(result.status === "awaiting_google" ? "[sheets-worker] AWAITING_GOOGLE" : "[sheets-worker] SYNC_COMPLETE");
  } catch {
    if (stopped) return;
    console.error("[sheets-worker] JOB_UNAVAILABLE"); if (once) process.exitCode = 1;
    delay = retryDelays[retryIndex];
    retryIndex = Math.min(retryIndex + 1, retryDelays.length - 1);
  }
  if (!once && !stopped) timer = setTimeout(tick, delay);
}
await tick();
