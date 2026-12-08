import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("credential-free review entrypoints", () => {
  it("pins config, dev/build subprocess propagation and provenance without dotenv reads", async () => {
    let workerAdvanced = false;
    const heartbeat = setImmediate(() => { workerAdvanced = true; });
    const result = await new Promise<{
      error?: Error; signal: NodeJS.Signals | null; status: number | null; stdout: string; stderr: string;
    }>((resolveResult) => {
      const child = spawn(process.execPath, [
        "--test", fileURLToPath(new URL("./fixtures/review-environment.cases.mjs", import.meta.url))
      ], {
        // Do not inherit operator credentials, HOME, preloads or --env-file options.
        env: { PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`, NODE_ENV: "test" },
        // The cases spawn real config/launcher/provenance children: about 32s alone, 42s at load
        // 123, and a 60s budget timed out (ETIMEDOUT) under a concurrent full gate. Budget for load.
        signal: AbortSignal.timeout(180_000)
      });
      let stdout = "";
      let stderr = "";
      let error: Error | undefined;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", (caught) => { error = caught; });
      child.once("close", (status, signal) => { resolveResult({ error, signal, status, stdout, stderr }); });
      child.stdin.end();
    }).finally(() => { clearImmediate(heartbeat); });
    expect(workerAdvanced, "worker event loop must advance while review children run").toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  }, 185_000);
});

describe("review isolation never relaxes real web initialization or auth", () => {
  beforeEach(() => {
    for (const key of [
      "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO",
      "SERAI_RUNTIME_MODE", "SERAI_WEB_DEMO", "SERAI_STORE_PATH", "SERAI_STORE_MODE"
    ]) vi.stubEnv(key, undefined);
    vi.stubEnv("SERAI_IGNORE_DOTENV", "1");
    vi.stubGlobal("fetch", () => { throw new Error("FAKE_TEST_LIVE_HTTP_FORBIDDEN"); });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("does not turn an unconfigured real request into a demo client", async () => {
    const { getDbClient } = await import("../lib/db");
    await expect(getDbClient({ cookieStore: { getAll: () => [] } }))
      .rejects.toMatchObject({ name: "WebAuthError", status: 401, message: "Authentication required." });
  });

  it("keeps the service-role/no-auth coherence guard", async () => {
    vi.stubEnv("SUPABASE_URL", "https://fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_KEY");
    const { getDbClient } = await import("../lib/db");
    await expect(getDbClient({ cookieStore: { getAll: () => [] } }))
      .rejects.toMatchObject({ name: "DataSourceCoherenceError", code: "web_demo_with_live_service_role", status: 503 });
  });

  it("propagates actual Supabase client initialization errors instead of demo fallback", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "FAKE_TEST_INVALID_URL");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "FAKE_TEST_ANON_KEY");
    const { getDbClient } = await import("../lib/db");
    // Real SSR/client constructors and core predicates; no package/core mocks.
    // Invalid URL fails before any network request (fetch is also trapped).
    await expect(getDbClient({ cookieStore: { getAll: () => [] } }))
      .rejects.toThrow(/Invalid supabaseUrl/);
  });

  it("retains explicitly selected in-memory fixture behavior", async () => {
    vi.stubEnv("SERAI_FORCE_DEMO", "1");
    const { getDbClient } = await import("../lib/db");
    await expect(getDbClient({ cookieStore: { getAll: () => [] } }))
      .resolves.toEqual({ kind: "demo", reason: "explicit-demo" });
  });
});
