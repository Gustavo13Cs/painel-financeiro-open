// Next can log OAuth callback query strings. Keep container output to fixed lifecycle markers.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.env.NODE_ENV !== "development") {
  console.error("[local-web] DEVELOPMENT_MODE_REQUIRED");
  process.exit(1);
}
const executable = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const child = spawn(process.execPath, [executable, "dev", "--hostname", "0.0.0.0", "--port", "3000"], {
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
child.stdout.on("data", () => {});
child.stderr.on("data", () => {});
child.once("spawn", () => console.log("[local-web] STARTING"));
child.once("error", () => { console.error("[local-web] START_FAILED"); process.exitCode = 1; });
child.once("exit", (code, signal) => {
  console.log("[local-web] STOPPED");
  process.exitCode = signal ? 0 : code ?? 1;
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { child.kill(signal); });
