import { createClient } from "@supabase/supabase-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDataset,
  createRuntimeStore,
  getRuntimeSupabaseClient,
  InMemoryHubStore,
  JsonlHubStore,
  MirrorSnapshotStore,
  SqliteHubStore
} from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const runtimeEnvKeys = [
  "NODE_ENV", "SERAI_RUNTIME_MODE", "SERAI_STORE_MODE", "SERAI_STORE_PATH",
  "SERAI_SQLITE_CREATE_IF_MISSING", "SERAI_DEPLOYMENT_CONCURRENCY",
  "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"
] as const;
const sharedClientKey = Symbol.for("serai.runtime.supabase-client");

describe("createRuntimeStore construction contract", () => {
  let directory: string;
  let previousSharedClient: unknown;
  const runtimeGlobal = globalThis as Record<symbol, unknown>;
  const noNetworkFetch = vi.fn<typeof fetch>(async () => {
    throw new Error("Runtime construction must not perform network requests.");
  });
  const client = createClient("https://runtime-fixture.invalid", "FAKE_TEST_SERVICE_ROLE", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: noNetworkFetch }
  });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-runtime-construction-"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00Z"));
    for (const key of runtimeEnvKeys) vi.stubEnv(key, undefined);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("HOME", directory);
    vi.stubGlobal("fetch", noNetworkFetch);
    noNetworkFetch.mockClear();
    previousSharedClient = runtimeGlobal[sharedClientKey];
    delete runtimeGlobal[sharedClientKey];
  });

  afterEach(() => {
    if (previousSharedClient === undefined) delete runtimeGlobal[sharedClientKey];
    else runtimeGlobal[sharedClientKey] = previousSharedClient;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
    expect(noNetworkFetch).not.toHaveBeenCalled();
  });

  it.each([
    { name: "demo JSONL before mirror and Supabase", demo: true, mode: "mirror", file: true, mirror: true, credentials: true, backend: "jsonl" },
    { name: "demo SQLite before Supabase", demo: true, mode: "sqlite", file: true, credentials: true, backend: "sqlite" },
    { name: "demo in-memory before mirror and Supabase", demo: true, mode: "mirror", mirror: true, credentials: true, backend: "in-memory" },
    { name: "mirror before JSONL and Supabase", mode: "mirror", file: true, mirror: true, credentials: true, backend: "mirror" },
    { name: "mirror without a directory falls through to Supabase", mode: "mirror", credentials: true, backend: "supabase" },
    { name: "mirror without a directory falls through to JSONL", mode: "mirror", file: true, backend: "jsonl" },
    { name: "explicit SQLite before Supabase", mode: "sqlite", file: true, credentials: true, backend: "sqlite" },
    { name: "Supabase before JSONL", file: true, credentials: true, backend: "supabase" },
    { name: "JSONL before in-memory", file: true, backend: "jsonl" },
    { name: "in-memory fallback", backend: "in-memory" },
    { name: "unknown store mode falls through to JSONL", mode: "unknown", file: true, backend: "jsonl" }
  ])("selects $name and retains the seed", ({ demo, mode, file, mirror, credentials, backend }) => {
    if (demo) vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    if (mode) vi.stubEnv("SERAI_STORE_MODE", mode);
    if (file) vi.stubEnv("SERAI_STORE_PATH", join(directory, "store"));
    if (mode === "sqlite") vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    if (credentials) {
      vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    }
    const seed = createEmptyDataset();
    const store = createRuntimeStore(seed, {
      supabaseClient: client,
      mirrorDir: mirror ? join(directory, "mirror") : undefined,
      mirrorSnapshot: { clone: true }
    });
    try {
      expect(store.capabilities.backendKind).toBe(backend);
      const constructors = {
        "in-memory": InMemoryHubStore, jsonl: JsonlHubStore, sqlite: SqliteHubStore,
        mirror: MirrorSnapshotStore, supabase: SupabaseHubStore
      };
      expect(store).toBeInstanceOf(constructors[backend as keyof typeof constructors]);
      // Runtime owns the caller's seed even when mirror options request a clone.
      expect(store.snapshot()).toBe(seed);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
    }
  });

  it.each(["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"] as const)("reuses the shared client with %s", (urlKey) => {
    vi.stubEnv(urlKey, "https://runtime-fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    const shared = getRuntimeSupabaseClient();
    expect(getRuntimeSupabaseClient()).toBe(shared);
    expect(createRuntimeStore()).toBeInstanceOf(SupabaseHubStore);
    expect(createRuntimeStore()).toBeInstanceOf(SupabaseHubStore);
    expect(getRuntimeSupabaseClient()).toBe(shared);
  });

  it("uses an injected client without constructing the shared runtime client", () => {
    vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    expect(createRuntimeStore(createEmptyDataset(), { supabaseClient: client })).toBeInstanceOf(SupabaseHubStore);
    expect(runtimeGlobal[sharedClientKey]).toBeUndefined();
  });

  it.each(["SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"] as const)("honors %s with credentials present", (flag) => {
    vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    vi.stubEnv(flag, "1");
    expect(createRuntimeStore().capabilities.backendKind).toBe("in-memory");
  });

  it.each([false, true])("rejects missing SQLite paths before demo/production/concurrency rules (demo=%s)", (demo) => {
    vi.stubEnv("SERAI_RUNTIME_MODE", demo ? "demo" : undefined);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "invalid");
    expect(() => createRuntimeStore()).toThrow(/^SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH\.$/);
  });

  it.each([
    { demo: true, message: /^Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable\.$/ },
    { demo: false, message: /^Serai production runtime requires Supabase service-role env or SERAI_STORE_PATH; in-memory stores are demo-only\.$/ }
  ])("preserves production refusal before concurrency validation (demo=$demo)", ({ demo, message }) => {
    vi.stubEnv("NODE_ENV", "production");
    if (demo) vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "invalid");
    expect(() => createRuntimeStore()).toThrow(message);
  });

  it("preserves SQLite fail-closed construction before concurrency validation", () => {
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", join(directory, "absent.sqlite"));
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "invalid");
    expect(() => createRuntimeStore()).toThrow(/does not exist.*fail-closed/s);
  });

  it("validates an explicit concurrency mode after selecting the store", () => {
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", " invalid ");
    expect(() => createRuntimeStore()).toThrow(/^Invalid SERAI_DEPLOYMENT_CONCURRENCY=invalid; expected single-process, local-multiprocess, or multi-instance\.$/);
  });

  it.each([
    { mode: "local-multiprocess", backend: "in-memory", message: /requires file or durable CAS.*in-memory provides process-local/ },
    { mode: "multi-instance", backend: "in-memory", message: /requires durable-global one-time approval reservation.*in-memory provides process-local/ },
    { mode: "multi-instance", backend: "jsonl", message: /requires durable-global one-time approval reservation.*jsonl provides local-file-linearizable/ },
    { mode: "multi-instance", backend: "mirror", message: /requires durable-global one-time approval reservation.*mirror provides process-local/ }
  ])("rejects $mode on $backend through the factory", ({ mode, backend, message }) => {
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", mode);
    if (backend === "jsonl") vi.stubEnv("SERAI_STORE_PATH", join(directory, "store.jsonl"));
    if (backend === "mirror") vi.stubEnv("SERAI_STORE_MODE", "mirror");
    expect(() => createRuntimeStore(undefined, { mirrorDir: join(directory, "mirror") })).toThrow(message);
  });

  it("accepts local multiprocess JSONL reservations", () => {
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", " local-multiprocess ");
    vi.stubEnv("SERAI_STORE_PATH", join(directory, "store.jsonl"));
    expect(createRuntimeStore().capabilities.backendKind).toBe("jsonl");
  });
});
