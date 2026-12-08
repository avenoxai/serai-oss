import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseRuntimeClient, resetSupabaseTransportAdmissionForTests } from "@serai/core";
import { getDbClient } from "../lib/db";
import { createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL } from "../../../packages/core/test/helpers/db-request-recorder";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetSupabaseTransportAdmissionForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("web physical admission", () => {
  it("shares two slots across SSR and runtime-store clients until response bodies finish", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dbperf-web-")); dirs.push(dir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", dir);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SERAI_FORCE_DEMO", "0"); vi.stubEnv("SERAI_RUNTIME_MODE", "supabase");
    const recorder = createDbRequestRecorder();
    let active = 0; let maxActive = 0;
    const finish: Array<() => void> = [];
    vi.stubGlobal("fetch", (async (input, init) => {
      await recorder.fetch(input, init);
      active++; maxActive = Math.max(maxActive, active);
      return new Response(new ReadableStream({ start(controller) {
        finish.push(() => { active--; controller.enqueue(new TextEncoder().encode("[]")); controller.close(); });
      } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch);
    const db = await getDbClient({ cookieStore: { getAll: () => [] } });
    if (db.kind !== "supabase") throw new Error("expected Supabase client");
    const runtime = createSupabaseRuntimeClient({ url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY });
    let completed = 0;
    const requests = Array.from({ length: 6 }, (_, index) => Promise.resolve((index % 2 ? db.client : runtime).from("workspaces").select("id")).then((result) => { completed++; return result; }));
    while (completed < requests.length) {
      await vi.waitFor(() => expect(finish.length > 0 || completed === requests.length).toBe(true));
      finish.splice(0).forEach((done) => done());
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect((await Promise.all(requests)).every((result) => result.error === null)).toBe(true);
    expect(maxActive).toBe(2); expect(recorder.requests).toHaveLength(6);
  });
});

describe("web SDK retry ownership", () => {
  it.each([503, 403])("does not add SDK attempts for HTTP %s", async (status) => {
    const dir = mkdtempSync(join(tmpdir(), "dbperf-web-retry-")); dirs.push(dir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", dir);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SERAI_FORCE_DEMO", "0"); vi.stubEnv("SERAI_RUNTIME_MODE", "supabase");
    const recorder = createDbRequestRecorder(() => ({ status, body: { message: "fixture failure" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    const db = await getDbClient({ cookieStore: { getAll: () => [] } });
    if (db.kind !== "supabase") throw new Error("expected Supabase client");
    const result = await db.client.from("workspaces").select("id");
    expect(result.status).toBe(status);
    expect(result.error).toBeTruthy();
    expect(recorder.requests).toHaveLength(1);
  });
});


describe("readiness with stranded transport locks", () => {
  it.each(["empty", "reused-pid", "unwritable"])("answers /api/ready with %s lock infrastructure", async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "dbperf-ready-")); dirs.push(dir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", dir);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SERAI_FORCE_DEMO", "0"); vi.stubEnv("SERAI_RUNTIME_MODE", "supabase");
    const transport = join(dir, "transport");
    if (kind === "unwritable") writeFileSync(transport, "fixture");
    else {
      const backend = join(transport, createHash("sha256").update(new URL(DB_FIXTURE_URL).origin).digest("hex").slice(0, 24));
      mkdirSync(backend, { recursive: true });
      for (let i = 0; i < 2; i++) {
        const path = join(backend, `slot-${i}.lock`);
        writeFileSync(path, kind === "empty" ? "" : JSON.stringify({ pid: process.pid, processStart: "old-container" }));
        if (kind === "empty") utimesSync(path, new Date(0), new Date(0));
      }
    }
    const recorder = createDbRequestRecorder(); vi.stubGlobal("fetch", recorder.fetch);
    const { GET } = await import("../app/api/ready/route");
    const result = await GET();
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ status: "ready", checks: { database: { kind: "ok" } } });
    expect(recorder.requests).toHaveLength(1);
  });
});
