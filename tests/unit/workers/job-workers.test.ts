import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const secret = "fictitious-worker-cron-secret-for-isolated-tests";
const workers = [
  { name: "banks", interval: 3_600_000, waiting: "awaiting_configuration" },
  { name: "sheets", interval: 300_000, waiting: "awaiting_google" },
] as const;
type Worker = (typeof workers)[number];

function result(worker: Worker, status = "complete", failed = 0) {
  return { status, synced: 0, failed, ...(worker.name === "banks" ? { skipped: 0 } : {}) };
}

function waitFor(check: () => boolean, timeout = 8_000): Promise<void> {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    function poll() {
      if (check()) resolve();
      else if (Date.now() > deadline) reject(new Error("Worker fixture condition timed out."));
      else setTimeout(poll, 10);
    }
    poll();
  });
}

async function fixture(
  worker: Worker,
  handler: (request: IncomingMessage, response: ServerResponse, attempt: number) => void,
  options: { once?: boolean; accelerate?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "painel-worker-test-"));
  await mkdir(join(directory, "scripts"));
  await mkdir(join(directory, "tmp"));
  const script = join(directory, "scripts", "sync-" + worker.name + ".mjs");
  await writeFile(script, await readFile(fileURLToPath(new URL("../../../scripts/sync-" + worker.name + ".mjs", import.meta.url))));
  const preload = join(directory, "fixture-preload.mjs");
  // IPC drives signals portably, including Windows, without production test flags.
  await writeFile(preload, [
    "process.on('message', signal => { if (signal === 'SIGTERM' || signal === 'SIGINT') process.emit(signal); });",
    "process.channel?.unref();",
    "const originalTimeout = globalThis.setTimeout;",
    "globalThis.setTimeout = (callback, delay, ...args) => {",
    "  if (callback.name === 'tick') {",
    "    process.send?.({ delay });",
    "    return originalTimeout(callback, " + (options.accelerate ? "10" : "delay") + ", ...args);",
    "  }",
    "  return originalTimeout(callback, delay, ...args);",
    "};",
  ].join("\n"));
  const requests: { path: string | undefined; authorization: string | undefined; time: number }[] = [];
  const server = createServer((request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization, time: Date.now() });
    handler(request, response, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not start.");
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, script, ...(options.once ? ["--once"] : [])], {
    cwd: directory,
    env: {
      NODE_ENV: "test",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      CRON_SECRET: secret,
      [worker.name.toUpperCase() + "_JOB_BASE_URL"]: "http://127.0.0.1:" + address.port,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", (chunk) => { output += String(chunk); });
  child.stderr!.on("data", (chunk) => { output += String(chunk); });
  const delays: number[] = [];
  child.on("message", (message) => {
    if (message && typeof message === "object" && "delay" in message && typeof message.delay === "number") delays.push(message.delay);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return {
    requests, delays, closed, output: () => output,
    signal: (signal: "SIGINT" | "SIGTERM") => child.send(signal),
    pidFile: join(directory, "tmp", worker.name + "-worker.pid"),
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

describe.each(workers)("worker $name", (worker) => {
  it("recupera no daemon após HTTP 503 e conexão interrompida, em segundos", async () => {
    const running = await fixture(worker, (request, response, attempt) => {
      if (attempt === 1) { response.writeHead(503).end("private upstream failure"); return; }
      if (attempt === 2) { request.socket.destroy(); return; }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result(worker)));
    });
    try {
      await waitFor(() => running.delays.length >= 1);
      expect(running.delays[0]).toBe(1_000);
      await waitFor(() => running.output().includes("SYNC_COMPLETE") && running.delays.length === 3);
      expect(running.requests).toHaveLength(3);
      expect(running.requests.every((request) => request.path === "/api/jobs/" + worker.name && request.authorization === "Bearer " + secret)).toBe(true);
      expect(running.requests[1]!.time - running.requests[0]!.time).toBeGreaterThanOrEqual(900);
      expect(running.requests[2]!.time - running.requests[1]!.time).toBeGreaterThanOrEqual(1_900);
      expect(running.delays).toEqual([1_000, 2_000, worker.interval]);
      expect(running.output().match(/JOB_UNAVAILABLE/g)).toHaveLength(2);
      expect(running.output()).not.toContain(secret);
      expect(running.output()).not.toContain("private upstream failure");
    } finally { await running.dispose(); }
  }, 15_000);

  it("limita o backoff, reinicia após sucesso e preserva intervalo de fonte já tentada", async () => {
    const running = await fixture(worker, (_request, response, attempt) => {
      if (attempt <= 7 || attempt === 9) { response.writeHead(503).end(); return; }
      const body = attempt === 10 ? result(worker, "needs_attention", 1) : result(worker, attempt === 11 ? worker.waiting : "complete");
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    }, { accelerate: true });
    try {
      await waitFor(() => running.delays.length >= 11);
      expect(running.delays.slice(0, 11)).toEqual([1_000, 2_000, 5_000, 15_000, 30_000, 60_000, 60_000, worker.interval, 1_000, worker.interval, worker.interval]);
      expect(running.output()).toContain("SYNC_NEEDS_ATTENTION");
    } finally { await running.dispose(); }
  });

  it.each([
    { body: "null" }, { body: "[]" }, { body: "not JSON" },
    { body: '{"status":"complete"}' },
    { body: '{"status":"complete","synced":0,"skipped":0,"failed":-1}' },
    { body: '{"status":"complete","synced":0,"skipped":0,"failed":1}' },
  ])("--once recusa resposta inválida sem retry: $body", async ({ body }) => {
    const running = await fixture(worker, (_request, response) => response.writeHead(200).end(body), { once: true });
    try {
      expect((await running.closed).code).toBe(1);
      expect(running.requests).toHaveLength(1);
      expect(running.output()).toContain("JOB_UNAVAILABLE");
      expect(running.output()).not.toContain("SYNC_COMPLETE");
      expect(running.delays).toEqual([]);
    } finally { await running.dispose(); }
  });

  it.each(["http-failure", "source-failure", "success"] as const)("--once faz somente uma tentativa: %s", async (kind) => {
    const running = await fixture(worker, (_request, response) => {
      if (kind === "http-failure") response.writeHead(503).end();
      else response.writeHead(200).end(JSON.stringify(result(worker, kind === "source-failure" ? "needs_attention" : "complete", kind === "source-failure" ? 1 : 0)));
    }, { once: true });
    try {
      expect((await running.closed).code).toBe(kind === "success" ? 0 : 1);
      expect(running.requests).toHaveLength(1);
      expect(running.delays).toEqual([]);
    } finally { await running.dispose(); }
  });

  it.each(["SIGINT", "SIGTERM"] as const)("%s encerra durante espera e remove somente seu PID", async (signal) => {
    const running = await fixture(worker, (_request, response) => response.writeHead(503).end());
    try {
      await waitFor(() => running.delays.length === 1);
      await access(running.pidFile);
      running.signal(signal);
      expect((await running.closed).code).toBe(0);
      await expect(access(running.pidFile)).rejects.toThrow();
      expect(running.requests).toHaveLength(1);
    } finally { await running.dispose(); }
  });

  it("SIGTERM interrompe requisição pendente sem anunciar erro", async () => {
    const running = await fixture(worker, () => { /* Keep response pending until shutdown. */ });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await waitFor(() => running.requests.length === 1);
      running.signal("SIGTERM");
      const outcome = await Promise.race([running.closed, new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("Worker did not abort pending request.")), 1_500);
      })]);
      expect(outcome.code).toBe(0);
      expect(running.output()).not.toContain("JOB_UNAVAILABLE");
      expect(running.delays).toEqual([]);
      await expect(access(running.pidFile)).rejects.toThrow();
    } finally { clearTimeout(deadline); await running.dispose(); }
  });
});
