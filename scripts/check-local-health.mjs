// Configuration/readiness only: no login, private financial data or external Google request.
try {
  const response = await fetch("http://127.0.0.1:3000/api/auth/providers", {
    redirect: "error", signal: AbortSignal.timeout(8_000), cache: "no-store",
  });
  if (!response.ok) throw new Error();
  const providers = await response.json();
  if (providers?.google?.id !== "google") throw new Error();
} catch {
  console.error("[local-web] ACCESS_NOT_READY");
  process.exitCode = 1;
}
