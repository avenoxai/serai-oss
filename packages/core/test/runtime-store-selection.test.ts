import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  assertApprovalReservationCapability,
  createEmptyDataset,
  InMemoryHubStore,
  planRuntimeStore,
  runtimeStoreFactsFromEnv,
  type RuntimeStoreFacts
} from "../src/store.js";

const defaults: RuntimeStoreFacts = {
  demoMode: false,
  productionMode: false,
  hasSupabaseRuntime: false,
  sqliteCreateIfMissing: false
};

describe("planRuntimeStore", () => {
  it.each([
    {
      name: "demo file before mirror and Supabase",
      facts: { demoMode: true, storePath: "/tmp/demo.jsonl", storeMode: "mirror", mirrorDir: "/tmp/mirror", hasSupabaseRuntime: true },
      plan: { backend: "jsonl", path: "/tmp/demo.jsonl" }
    },
    {
      name: "mirror with a resolved directory before Supabase",
      facts: { storeMode: "mirror", mirrorDir: "/tmp/mirror", hasSupabaseRuntime: true },
      plan: { backend: "mirror", directory: "/tmp/mirror" }
    },
    {
      name: "mirror without a directory falls through to Supabase",
      facts: { storeMode: "mirror", hasSupabaseRuntime: true },
      plan: { backend: "supabase" }
    },
    {
      name: "explicit SQLite before Supabase",
      facts: { storeMode: "sqlite", storePath: "/tmp/store.sqlite", hasSupabaseRuntime: true, sqliteCreateIfMissing: true },
      plan: { backend: "sqlite", path: "/tmp/store.sqlite", createIfMissing: true }
    },
    {
      name: "Supabase before JSONL",
      facts: { storePath: "/tmp/store.jsonl", hasSupabaseRuntime: true },
      plan: { backend: "supabase" }
    },
    {
      name: "JSONL before in-memory",
      facts: { storePath: "/tmp/store.jsonl" },
      plan: { backend: "jsonl", path: "/tmp/store.jsonl" }
    },
    {
      name: "demo without a file before mirror and Supabase",
      facts: { demoMode: true, storeMode: "mirror", mirrorDir: "/tmp/mirror", hasSupabaseRuntime: true },
      plan: { backend: "in-memory" }
    },
    {
      name: "production demo SQLite with explicit bootstrap",
      facts: { demoMode: true, productionMode: true, storeMode: "sqlite", storePath: "/tmp/store.sqlite", sqliteCreateIfMissing: true },
      plan: { backend: "sqlite", path: "/tmp/store.sqlite", createIfMissing: true }
    },
    {
      name: "SQLite keeps bootstrap disabled by default",
      facts: { storeMode: "sqlite", storePath: "/tmp/store.sqlite" },
      plan: { backend: "sqlite", path: "/tmp/store.sqlite", createIfMissing: false }
    },
    {
      name: "mirror without a directory falls through to JSONL",
      facts: { storeMode: "mirror", storePath: "/tmp/store.jsonl" },
      plan: { backend: "jsonl", path: "/tmp/store.jsonl" }
    },
    {
      name: "production mirror before in-memory refusal",
      facts: { productionMode: true, storeMode: "mirror", mirrorDir: "/tmp/mirror" },
      plan: { backend: "mirror", directory: "/tmp/mirror" }
    },
    {
      name: "unknown store mode preserves the raw file path",
      facts: { storeMode: "unknown", storePath: " /tmp/store.jsonl " },
      plan: { backend: "jsonl", path: " /tmp/store.jsonl " }
    },
    { name: "empty file path falls through to in-memory", facts: { storePath: "" }, plan: { backend: "in-memory" } },
    { name: "in-memory fallback", facts: {}, plan: { backend: "in-memory" } }
  ])("selects $name", ({ facts, plan }) => {
    expect(planRuntimeStore({ ...defaults, ...facts })).toEqual(plan);
  });

  it("rejects missing SQLite paths before considering demo mode", () => {
    expect(() => planRuntimeStore({ ...defaults, demoMode: true, storeMode: "sqlite" })).toThrow(
      "SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH."
    );
  });

  it("rejects an empty SQLite path before production and Supabase selection", () => {
    expect(() => planRuntimeStore({ ...defaults, productionMode: true, storeMode: "sqlite", storePath: "", hasSupabaseRuntime: true })).toThrow(
      "SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH."
    );
  });

  it("uses only explicit facts and leaves its input unchanged", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    try {
      const facts = Object.freeze({ ...defaults, storePath: "/nonexistent-runtime-fixture/store.jsonl" });
      expect(planRuntimeStore(facts)).toEqual({ backend: "jsonl", path: facts.storePath });
      expect(facts).toEqual({ ...defaults, storePath: "/nonexistent-runtime-fixture/store.jsonl" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      facts: { demoMode: true },
      message: "Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable."
    },
    {
      facts: {},
      message: "Serai production runtime requires Supabase service-role env or SERAI_STORE_PATH; in-memory stores are demo-only."
    }
  ])("preserves production refusal: $message", ({ facts, message }) => {
    expect(() => planRuntimeStore({ ...defaults, productionMode: true, ...facts })).toThrow(message);
  });
});

describe("runtime approval reservation capability", () => {
  it.each([
    ["local-multiprocess", /requires file or durable CAS/],
    ["multi-instance", /requires durable-global one-time approval reservation/]
  ] as const)("rejects an in-memory store for %s", (mode, message) => {
    const store = new InMemoryHubStore(createEmptyDataset());
    expect(() => assertApprovalReservationCapability(store, mode)).toThrow(message);
  });
});

describe("runtimeStoreFactsFromEnv", () => {
  // Built per test from fixture strings only; no ambient environment value is read or printed.
  const fakeServiceRoleKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const supabaseEnv = { SUPABASE_URL: "https://hub.example.test", SUPABASE_SERVICE_ROLE_KEY: fakeServiceRoleKey };

  it("reads every fact as unset from an absent or empty environment", () => {
    const unset: RuntimeStoreFacts = {
      demoMode: false,
      productionMode: false,
      storeMode: undefined,
      storePath: undefined,
      mirrorDir: undefined,
      hasSupabaseRuntime: false,
      sqliteCreateIfMissing: false
    };
    expect(runtimeStoreFactsFromEnv(undefined)).toEqual(unset);
    expect(runtimeStoreFactsFromEnv({})).toEqual(unset);
    expect(planRuntimeStore(runtimeStoreFactsFromEnv(undefined))).toEqual({ backend: "in-memory" });
  });

  it.each([
    { name: "demo mode", env: { SERAI_RUNTIME_MODE: "demo" }, facts: { demoMode: true } },
    { name: "a runtime mode that is not exactly demo", env: { SERAI_RUNTIME_MODE: "Demo" }, facts: { demoMode: false } },
    { name: "production", env: { NODE_ENV: "production" }, facts: { productionMode: true } },
    { name: "a non-production node env", env: { NODE_ENV: "test" }, facts: { productionMode: false } },
    { name: "store mode and path verbatim", env: { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/var/hub/store.db" }, facts: { storeMode: "sqlite", storePath: "/var/hub/store.db" } },
    { name: "an empty store path kept as empty", env: { SERAI_STORE_PATH: "" }, facts: { storePath: "" } },
    { name: "sqlite creation asked for with exactly 1", env: { SERAI_SQLITE_CREATE_IF_MISSING: "1" }, facts: { sqliteCreateIfMissing: true } },
    { name: "sqlite creation not asked for by another truthy spelling", env: { SERAI_SQLITE_CREATE_IF_MISSING: "true" }, facts: { sqliteCreateIfMissing: false } },
    { name: "a Supabase service-role runtime", env: supabaseEnv, facts: { hasSupabaseRuntime: true } },
    { name: "a Supabase URL without its service-role key", env: { SUPABASE_URL: "https://hub.example.test" }, facts: { hasSupabaseRuntime: false } },
    { name: "Supabase credentials overridden by demo mode", env: { ...supabaseEnv, SERAI_RUNTIME_MODE: "demo" }, facts: { demoMode: true, hasSupabaseRuntime: false } }
  ] as Array<{ name: string; env: NodeJS.ProcessEnv; facts: Partial<RuntimeStoreFacts> }>)("reads $name", ({ env, facts }) => {
    expect(runtimeStoreFactsFromEnv(env)).toMatchObject(facts);
  });

  it("carries no value of the environment beyond the store mode and path", () => {
    const facts = runtimeStoreFactsFromEnv({ ...supabaseEnv, SERAI_STORE_MODE: "mirror", SERAI_STORE_PATH: "/var/hub/store.jsonl" });
    const serialized = JSON.stringify(facts);
    expect(serialized.includes(fakeServiceRoleKey)).toBe(false);
    expect(serialized.includes("hub.example.test")).toBe(false);
    expect(Object.keys(facts).sort()).toEqual([
      "demoMode", "hasSupabaseRuntime", "mirrorDir", "productionMode", "sqliteCreateIfMissing", "storeMode", "storePath"
    ]);
  });

  it("takes the mirror directory from the host, never from the environment", () => {
    const env = { SERAI_STORE_MODE: "mirror", SERAI_MIRROR_DIR: "/ignored" } as NodeJS.ProcessEnv;
    expect(runtimeStoreFactsFromEnv(env).mirrorDir).toBeUndefined();
    const facts = runtimeStoreFactsFromEnv(env, { mirrorDir: "/repo/.serai/cache" });
    expect(facts.mirrorDir).toBe("/repo/.serai/cache");
    expect(planRuntimeStore(facts)).toEqual({ backend: "mirror", directory: "/repo/.serai/cache" });
  });

  it("is the only place the store constructor reads its selection facts", () => {
    const preparation = readFileSync(new URL("../src/store/runtime-construction.ts", import.meta.url), "utf8");
    expect(preparation).toContain("planRuntimeStore(runtimeStoreFactsFromEnv(env, { mirrorDir: options.mirrorDir }))");
    for (const entry of ["runtime.ts", "runtime-async.ts"]) {
      const source = readFileSync(new URL(`../src/store/${entry}`, import.meta.url), "utf8");
      expect(source).toContain("prepareRuntimeStore(seed, options)");
      expect(source).not.toMatch(/(?:env|process\.env)\??\.(SERAI_|NODE_ENV)/u);
    }
  });
});
