import { createClient } from "@supabase/supabase-js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRuntimeStore } from "../src/store/runtime-async.js";
import { createRuntimeStore, getRuntimeSupabaseClient } from "../src/store/runtime.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const keys = [
  "NODE_ENV", "SERAI_RUNTIME_MODE", "SERAI_STORE_MODE", "SERAI_STORE_PATH", "SERAI_LOCAL_STORE_PATH",
  "SERAI_SQLITE_CREATE_IF_MISSING", "SERAI_DEPLOYMENT_CONCURRENCY", "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"
] as const;
const sharedClientKey = Symbol.for("serai.runtime.supabase-client");
const runtimeGlobal = globalThis as Record<symbol, unknown>;
let directory: string;
let previousSharedClient: unknown;
const noNetwork = vi.fn<typeof fetch>(async () => { throw new Error("Unexpected runtime network request"); });
const client = createClient("https://runtime-fixture.invalid", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), {
  auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: noNetwork }
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "serai-lazy-runtime-"));
  for (const key of keys) vi.stubEnv(key, undefined);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("HOME", directory);
  vi.stubGlobal("fetch", noNetwork);
  noNetwork.mockClear();
  previousSharedClient = runtimeGlobal[sharedClientKey];
  delete runtimeGlobal[sharedClientKey];
});
afterEach(() => {
  if (previousSharedClient === undefined) delete runtimeGlobal[sharedClientKey];
  else runtimeGlobal[sharedClientKey] = previousSharedClient;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
  expect(noNetwork).not.toHaveBeenCalled();
});

function hostedCredentials(): void {
  vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"));
}

describe("lazy runtime retains backend behavior", () => {
  it.each([
    { name: "memory", backend: "in-memory" },
    { name: "JSONL", path: true, backend: "jsonl" },
    { name: "SQLite", mode: "sqlite", path: true, backend: "sqlite" },
    { name: "mirror", mode: "mirror", mirror: true, backend: "mirror" },
    { name: "hosted", credentials: true, backend: "supabase" },
    { name: "SQLite over hosted", mode: "sqlite", path: true, credentials: true, backend: "sqlite" },
    { name: "mirror over hosted", mode: "mirror", mirror: true, credentials: true, backend: "mirror" },
    { name: "hosted over JSONL", path: true, credentials: true, backend: "supabase" },
    { name: "demo over hosted", demo: true, credentials: true, backend: "in-memory" },
    { name: "demo JSONL over mirror", demo: true, mode: "mirror", path: true, mirror: true, credentials: true, backend: "jsonl" },
    { name: "mirror without directory", mode: "mirror", credentials: true, backend: "supabase" }
  ])("preserves $name selection and seed ownership", async ({ mode, path, mirror, credentials, demo, backend }) => {
    if (mode) vi.stubEnv("SERAI_STORE_MODE", mode);
    if (path) vi.stubEnv("SERAI_STORE_PATH", join(directory, "store"));
    if (mode === "sqlite") vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    if (credentials) hostedCredentials();
    if (demo) vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const options = { supabaseClient: client, mirrorDir: mirror ? join(directory, "mirror") : undefined, mirrorSnapshot: { clone: true } };
    const seed = createEmptyDataset();
    const lazy = await openRuntimeStore(seed, options);
    try {
      expect(lazy.capabilities.backendKind).toBe(backend);
      expect(lazy.snapshot()).toBe(seed);
      const legacy = createRuntimeStore(createEmptyDataset(), options);
      try {
        expect(lazy.constructor).toBe(legacy.constructor);
        expect(lazy.capabilities).toEqual(legacy.capabilities);
      } finally { if (legacy instanceof SqliteHubStore) legacy.close(); }
    } finally { if (lazy instanceof SqliteHubStore) lazy.close(); }
  });

  it("shares the established hosted client and preserves injected-client isolation", async () => {
    hostedCredentials();
    expect(await openRuntimeStore(undefined, { supabaseClient: client })).toBeInstanceOf(SupabaseHubStore);
    expect(runtimeGlobal[sharedClientKey]).toBeUndefined();
    const shared = getRuntimeSupabaseClient();
    expect(await openRuntimeStore()).toBeInstanceOf(SupabaseHubStore);
    expect(runtimeGlobal[sharedClientKey]).toBe(shared);
  });

  it("applies repository-local authority before adapter loading and does not create missing SQLite", async () => {
    mkdirSync(join(directory, ".git"));
    mkdirSync(join(directory, ".serai"));
    writeFileSync(join(directory, ".serai", "config.json"), JSON.stringify({ localStore: { mode: "sqlite" } }));
    const file = join(directory, "missing.sqlite");
    vi.stubEnv("SERAI_STORE_PATH", file);
    hostedCredentials();
    await expect(openRuntimeStore(undefined, { repositoryRoot: directory })).rejects.toThrow(/does not exist.*fail-closed/s);
    expect(existsSync(file)).toBe(false);
    expect(runtimeGlobal[sharedClientKey]).toBeUndefined();
  });

  it("rechecks local authority after an awaited provider import, including injected clients", async () => {
    hostedCredentials();
    const pending = openRuntimeStore(undefined, { supabaseClient: client });
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    await expect(pending).rejects.toThrow(/active store authority/);
    expect(runtimeGlobal[sharedClientKey]).toBeUndefined();
  });

  it("uses the invocation's concurrency setting across the asynchronous load", async () => {
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "multi-instance");
    const pending = openRuntimeStore();
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "single-process");
    await expect(pending).rejects.toThrow(/requires durable-global/);
  });

  it("does not evaluate options belonging to an unselected backend", async () => {
    const options = {
      get supabaseClient(): typeof client { throw new Error("unselected hosted client getter"); },
      get mirrorSnapshot(): never { throw new Error("unselected mirror options getter"); }
    };
    expect((await openRuntimeStore(undefined, options)).capabilities.backendKind).toBe("in-memory");
    expect(createRuntimeStore(undefined, options).capabilities.backendKind).toBe("in-memory");
  });

  it("refuses production memory before any fallback or concurrency validation", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERAI_DEPLOYMENT_CONCURRENCY", "invalid");
    await expect(openRuntimeStore()).rejects.toThrow(/^Serai production runtime requires Supabase/);
    expect(runtimeGlobal[sharedClientKey]).toBeUndefined();
  });
});
