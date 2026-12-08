import { afterEach, describe, expect, it, vi } from "vitest";
import { constants, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The fault this pins: /api/ready reported 200 "ready" while every /api/dashboards/* route threw.
//
// detectDataSource calls a missing Supabase env "demo", and createRuntimeStore refuses an in-memory
// store under NODE_ENV=production. A container carrying both facts has a REACHABLE database and an
// UNBUILDABLE store, so a database-only probe is structurally incapable of seeing the outage. The
// measurement that opened the issue: 29/29 dashboard routes 500 while /api/ready answered
// 200 {"status":"ready","phase":"live"}.
vi.mock("@/lib/db", () => ({
  pingDb: vi.fn(),
  resolveDbProbeTimeoutMs: () => 5000,
  normalizeDbProbeError: (error: unknown) =>
    typeof error === "string" && error.trim() ? error.trim() : "database probe failed"
}));

import { GET } from "../app/api/ready/route";
import { pingDb } from "@/lib/db";
import {
  createRuntimeStore, planRuntimeStore, runtimeStoreFactsFromEnv,
  InMemoryHubStore, createDemoDataset, resolveDeploymentConcurrency
} from "@serai/core";
import { resolveRuntimeStoreProbe } from "@/lib/runtime-store-probe";

const mockedPing = vi.mocked(pingDb);
const temporaryPaths: string[] = [];

/** A reachable database: demo mode has no external dependency, so its probe passes by definition. */
function demoDatabase() {
  return { kind: "demo" as const, reason: "explicit-demo" as const };
}

const LIVE_ENV = {
  NODE_ENV: "production",
  SERAI_FORCE_DEMO: "1",
  SERAI_WEB_DEMO: "1",
  SERAI_RUNTIME_MODE: "demo"
} as NodeJS.ProcessEnv;

/**
 * Replace process.env wholesale, then restore, so no ambient value can decide the outcome.
 *
 * Async on purpose. `try { return body() } finally { restore() }` restores the environment as soon
 * as the PROMISE is created, not when it settles — so an awaited route handler would read the
 * caller's env and the assertions would silently test the wrong configuration.
 */
async function withEnv<T>(values: NodeJS.ProcessEnv, body: () => T | Promise<T>): Promise<T> {
  const original = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, original);
  }
}

describe("runtime store probe", () => {
  const saved = { ...process.env };

  it("accepts captured concurrency facts without unrelated Next environment fields", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(resolveDeploymentConcurrency(store, { SERAI_DEPLOYMENT_CONCURRENCY: "single-process" }))
      .toBe("single-process");
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
    for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("reports the backend the store constructor will actually build", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-ready-buildable-"));
    temporaryPaths.push(directory);
    const jsonlPath = join(directory, "hub.jsonl");
    const sqlitePath = join(directory, "hub.db");
    writeFileSync(jsonlPath, "", "utf8");
    writeFileSync(sqlitePath, "", "utf8");
    expect(await withEnv({ NODE_ENV: "production", SERAI_RUNTIME_MODE: "demo", SERAI_STORE_PATH: jsonlPath }, () => resolveRuntimeStoreProbe()))
      .toEqual({ kind: "ok", backend: "jsonl" });
    expect(await withEnv({ NODE_ENV: "development" }, () => resolveRuntimeStoreProbe()))
      .toEqual({ kind: "ok", backend: "in-memory" });
    expect(await withEnv({ NODE_ENV: "development", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: sqlitePath }, () => resolveRuntimeStoreProbe()))
      .toEqual({ kind: "ok", backend: "sqlite" });
  });

  it("reports the refusal when demo mode would build a non-durable store in production", async () => {
    const probe = await withEnv(LIVE_ENV, () => resolveRuntimeStoreProbe());
    expect(probe.kind).toBe("error");
    // The message must stay actionable: it names the missing variable rather than "store error".
    expect(probe.kind === "error" && probe.message).toMatch(/SERAI_STORE_PATH/);
  });

  it("reports sqlite mode without a path, which the constructor also refuses", async () => {
    const probe = await withEnv({ NODE_ENV: "development", SERAI_STORE_MODE: "sqlite" }, () => resolveRuntimeStoreProbe());
    expect(probe.kind).toBe("error");
    expect(probe.kind === "error" && probe.message).toMatch(/SERAI_STORE_PATH/);
  });

  it("bounds the message so a future refusal cannot grow without limit", async () => {
    const probe = await withEnv(LIVE_ENV, () => resolveRuntimeStoreProbe());
    expect(probe.kind === "error" && probe.message.length).toBeLessThanOrEqual(200);
  });

  // CCA-1: a plan that selects a file-backed store says nothing about the file. These two are the
  // cases where the store the plan names cannot serve.
  function tempDirectory(label: string): string {
    const directory = mkdtempSync(join(tmpdir(), `serai-ready-${label}-`));
    temporaryPaths.push(directory);
    return directory;
  }

  const SQLITE_ENV = { NODE_ENV: "development", SERAI_STORE_MODE: "sqlite" } as NodeJS.ProcessEnv;
  const JSONL_ENV = { NODE_ENV: "development" } as NodeJS.ProcessEnv;

  it("refuses a missing SQLite file when creation is off, exactly as the store constructor does", async () => {
    const path = join(tempDirectory("sqlite"), "missing.db");
    const env = { ...SQLITE_ENV, SERAI_STORE_PATH: path };
    const probe = await withEnv(env, () => resolveRuntimeStoreProbe());
    expect(probe).toEqual({
      kind: "error",
      message: "SQLite runtime store file does not exist and SERAI_SQLITE_CREATE_IF_MISSING is not set."
    });
    await withEnv(env, () => expect(() => createRuntimeStore()).toThrow(/SQLite store file does not exist/));
  });

  it.each(["0", "true", ""])("keeps a missing SQLite file refused when SERAI_SQLITE_CREATE_IF_MISSING is %j", async (flag) => {
    const probe = await withEnv({
      ...SQLITE_ENV,
      SERAI_STORE_PATH: join(tempDirectory("sqlite-flag"), "missing.db"),
      SERAI_SQLITE_CREATE_IF_MISSING: flag
    }, () => resolveRuntimeStoreProbe());
    expect(probe.kind).toBe("error");
  });

  it("accepts a missing SQLite file when creation is asked for", async () => {
    const probe = await withEnv({
      ...SQLITE_ENV,
      SERAI_STORE_PATH: join(tempDirectory("sqlite-create"), "new.db"),
      SERAI_SQLITE_CREATE_IF_MISSING: "1"
    }, () => resolveRuntimeStoreProbe());
    expect(probe).toEqual({ kind: "ok", backend: "sqlite" });
  });

  it.each([
    ["in an existing directory", ["hub.jsonl"]],
    ["under directories the store will create on its first write", ["not", "yet", "made", "hub.jsonl"]]
  ])("accepts a JSONL journal that does not exist yet %s", async (_label, segments) => {
    const directory = tempDirectory("jsonl-new");
    const path = join(directory, ...segments);
    const env = { ...JSONL_ENV, SERAI_STORE_PATH: path };
    expect(await withEnv(env, () => resolveRuntimeStoreProbe())).toEqual({ kind: "ok", backend: "jsonl" });
    // The probe touched nothing, and the store it vouched for does build.
    expect(readdirSync(directory)).toEqual([]);
    await withEnv(env, () => expect(() => createRuntimeStore()).not.toThrow());
  });

  it("refuses a JSONL path that is a directory", async () => {
    const directory = tempDirectory("jsonl-directory");
    const probe = await withEnv({ ...JSONL_ENV, SERAI_STORE_PATH: directory }, () => resolveRuntimeStoreProbe());
    expect(probe).toEqual({ kind: "error", message: "JSONL runtime store path is not a regular file." });
  });

  it("refuses a missing JSONL journal whose would-be parent is a file", async () => {
    const directory = tempDirectory("jsonl-under-file");
    writeFileSync(join(directory, "occupied"), "", "utf8");
    const probe = await withEnv(
      { ...JSONL_ENV, SERAI_STORE_PATH: join(directory, "occupied", "nested", "hub.jsonl") },
      () => resolveRuntimeStoreProbe()
    );
    expect(probe).toEqual({
      kind: "error",
      message: "JSONL runtime store file does not exist and cannot be created by this process."
    });
  });

  // A refused access is shown through the seam: a chmod does not refuse a privileged test runner.
  // Resolved so the same names are absolute on every platform.
  const SRV = resolve("/srv");
  const HUB_DIR = join(SRV, "hub");
  const HUB_FILE = join(HUB_DIR, "hub.jsonl");
  const SUPABASE_ENV = {
    NODE_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://fixture.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")
  } as NodeJS.ProcessEnv;

  it.each([
    {
      label: "an existing journal the process may not read and append to",
      kinds: { [HUB_FILE]: "file" },
      checked: HUB_FILE,
      mode: constants.R_OK | constants.W_OK,
      message: "JSONL runtime store file is not readable and writable by this process."
    },
    {
      label: "a missing journal under a directory the process may not create entries in",
      kinds: { [HUB_DIR]: "directory" },
      checked: HUB_DIR,
      mode: constants.W_OK | constants.X_OK,
      message: "JSONL runtime store file does not exist and cannot be created by this process."
    },
    {
      label: "a missing journal whose nearest existing ancestor is several levels up",
      kinds: { [SRV]: "directory" },
      checked: SRV,
      mode: constants.W_OK | constants.X_OK,
      message: "JSONL runtime store file does not exist and cannot be created by this process."
    }
  ])("refuses $label with a fixed message", ({ kinds, checked, mode, message }) => {
    const asked: Array<[string, number]> = [];
    const refusal = `EACCES: permission denied, access '${HUB_FILE}'`;
    const probe = resolveRuntimeStoreProbe(
      { ...JSONL_ENV, SERAI_STORE_PATH: HUB_FILE },
      {
        kind: (path) => (kinds as Record<string, "file" | "directory">)[path] ?? "missing",
        assertAccessible: (path, requested) => {
          asked.push([path, requested]);
          throw new Error(refusal);
        }
      }
    );
    expect(probe).toEqual({ kind: "error", message });
    expect(asked).toEqual([[checked, mode]]);
    // Neither the configured path nor the system's own error text is carried in the result.
    expect(JSON.stringify(probe)).not.toMatch(/srv|EACCES|permission denied/);
  });

  // A name that cannot even be inspected (an ancestor the process may not search) is not usable,
  // and the system's refusal, which names the configured path, stays out of the result.
  it.each([
    ["sqlite", { ...SQLITE_ENV, SERAI_STORE_PATH: join(HUB_DIR, "hub.db") }],
    ["jsonl", { ...JSONL_ENV, SERAI_STORE_PATH: HUB_FILE }]
  ])("refuses a %s path the process cannot inspect with a fixed message", (_backend, env) => {
    const probe = resolveRuntimeStoreProbe(env, {
      kind: (path) => { throw new Error(`EACCES: permission denied, stat '${path}'`); },
      assertAccessible: () => { throw new Error("access must not be asked for a name that cannot be inspected"); }
    });
    expect(probe).toEqual({ kind: "error", message: "Runtime store path cannot be inspected by this process." });
  });

  it("refuses a missing JSONL journal with a fixed message when an ancestor cannot be inspected", () => {
    const probe = resolveRuntimeStoreProbe(
      { ...JSONL_ENV, SERAI_STORE_PATH: HUB_FILE },
      {
        kind: (path) => {
          if (path === HUB_FILE) return "missing";
          throw new Error(`EACCES: permission denied, stat '${path}'`);
        },
        assertAccessible: () => { throw new Error("access must not be asked for a name that cannot be inspected"); }
      }
    );
    expect(probe).toEqual({ kind: "error", message: "Runtime store path cannot be inspected by this process." });
  });

  it("accepts a JSONL journal the process may read and append to, asking only for that access", () => {
    const asked: Array<[string, number]> = [];
    const probe = resolveRuntimeStoreProbe(
      { ...JSONL_ENV, SERAI_STORE_PATH: HUB_FILE },
      { kind: () => "file", assertAccessible: (path, requested) => { asked.push([path, requested]); } }
    );
    expect(probe).toEqual({ kind: "ok", backend: "jsonl" });
    expect(asked).toEqual([[HUB_FILE, constants.R_OK | constants.W_OK]]);
  });

  it.each([
    ["in-memory", JSONL_ENV],
    ["supabase", SUPABASE_ENV]
  ])("asks the file system nothing for the %s backend", (backend, env) => {
    const refuse = () => { throw new Error("the file system must not be consulted"); };
    expect(resolveRuntimeStoreProbe(env, { kind: refuse, assertAccessible: refuse })).toEqual({ kind: "ok", backend });
  });
});

describe("/api/ready with an unbuildable runtime store", () => {
  afterEach(() => {
    mockedPing.mockReset();
    for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("reports not_ready and 503 when the database answers but the store cannot be built", async () => {
    mockedPing.mockResolvedValue(demoDatabase());
    // The exact container from the issue: reachable demo database, refused store.
    await withEnv(LIVE_ENV, async () => {
      const res = await GET();
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        status: string;
        checks: { database: { kind: string }; runtimeStore: { kind: string; message?: string } };
      };
      expect(body.status).toBe("not_ready");
      expect(body.checks.database.kind).toBe("demo");
      // The verdict is public; the refusal text (it names environment variables) is not.
      expect(body.checks.runtimeStore).toEqual({ kind: "error", message: "runtime store unavailable" });
    });
  });

  it("still reports ready when both the database and the store are sound", async () => {
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 3, latencyMs: 4 });
    const directory = mkdtempSync(join(tmpdir(), "serai-ready-route-"));
    temporaryPaths.push(directory);
    const path = join(directory, "hub.jsonl");
    writeFileSync(path, "", "utf8");
    await withEnv({ NODE_ENV: "production", SERAI_RUNTIME_MODE: "demo", SERAI_STORE_PATH: path }, async () => {
      const res = await GET();
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        checks: { runtimeStore: { kind: string; backend?: string } };
      };
      expect(body.status).toBe("ready");
      // Which backend a deployment runs on is not an unauthenticated caller's business.
      expect(body.checks.runtimeStore).toEqual({ kind: "ok" });
    });
  });

  it.each([
    ["production demo without a store path", LIVE_ENV],
    ["production with no backend at all", { NODE_ENV: "production" }],
    ["sqlite mode without a path", { NODE_ENV: "development", SERAI_STORE_MODE: "sqlite" }]
  ] as [string, NodeJS.ProcessEnv][])("never echoes the refusal or the environment for %s", async (_label, env) => {
    mockedPing.mockResolvedValue(demoDatabase());
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await withEnv(env, async () => {
        const res = await GET();
        expect(res.status).toBe(503);
        const text = await res.text();
        expect(JSON.parse(text).checks.runtimeStore).toEqual({ kind: "error", message: "runtime store unavailable" });
        expect(text).not.toMatch(/SERAI_|NODE_ENV|in-memory|sqlite|jsonl|supabase|durable|service-role/i);
      });
    } finally {
      logged.mockRestore();
    }
  });

  // The probe is only worth gating on if it agrees with the constructor every hub route really
  // calls. Same environment, real createRuntimeStore: where the probe refuses, the build throws.
  it.each([
    ["production demo without a store path", LIVE_ENV],
    ["production with no backend at all", { NODE_ENV: "production" }],
    ["sqlite mode without a path", { NODE_ENV: "development", SERAI_STORE_MODE: "sqlite" }]
  ] as [string, NodeJS.ProcessEnv][])("refuses exactly where the real store constructor throws: %s", async (_label, env) => {
    await withEnv(env, () => {
      const probe = resolveRuntimeStoreProbe();
      expect(probe.kind).toBe("error");
      let thrown: unknown;
      try { createRuntimeStore(); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(Error);
      expect(probe.kind === "error" && probe.message).toBe((thrown as Error).message);
    });
  });

  it("passes where the real store constructor builds", async () => {
    await withEnv({ NODE_ENV: "development" }, () => {
      expect(resolveRuntimeStoreProbe()).toEqual({ kind: "ok", backend: "in-memory" });
      expect(() => createRuntimeStore()).not.toThrow();
    });
  });

  it("does not let a store failure mask a passing database check, or the reverse", async () => {
    // Both failing must still be 503, and both faults must remain individually visible.
    mockedPing.mockResolvedValue({ kind: "error", url: "", message: "connection refused", latencyMs: 3 });
    await withEnv({ NODE_ENV: "development" }, async () => {
      const res = await GET();
      expect(res.status).toBe(503);
      const body = (await res.json()) as { checks: { database: { kind: string }; runtimeStore: { kind: string } } };
      expect(body.checks.database.kind).toBe("error");
      expect(body.checks.runtimeStore.kind).toBe("ok");
    });
  });
});

// The probe used to carry its own copy of the environment-to-facts mapping, so a variable added to
// the store constructor could be missed by the probe that predicts it. Both now read through the
// core mapping. Environments here are fixture objects; no ambient value is read or printed.
describe("runtime store probe shares the core environment mapping", () => {
  const refuse = () => { throw new Error("the file system must not be consulted"); };
  const present = { kind: () => "file" as const, assertAccessible: () => undefined };
  const fakeServiceRoleKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

  it.each([
    { name: "nothing set", env: { NODE_ENV: "development" }, files: { kind: refuse, assertAccessible: refuse } },
    { name: "a JSONL path", env: { NODE_ENV: "development", SERAI_STORE_PATH: "/var/hub/hub.jsonl" }, files: present },
    { name: "SQLite with creation", env: { NODE_ENV: "production", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/var/hub/hub.db", SERAI_SQLITE_CREATE_IF_MISSING: "1" }, files: present },
    { name: "a Supabase runtime", env: { NODE_ENV: "production", SUPABASE_URL: "https://hub.example.test", SUPABASE_SERVICE_ROLE_KEY: fakeServiceRoleKey }, files: { kind: refuse, assertAccessible: refuse } },
    { name: "demo mode over Supabase credentials", env: { NODE_ENV: "development", SERAI_RUNTIME_MODE: "demo", SUPABASE_URL: "https://hub.example.test", SUPABASE_SERVICE_ROLE_KEY: fakeServiceRoleKey }, files: { kind: refuse, assertAccessible: refuse } }
  ] as Array<{ name: string; env: NodeJS.ProcessEnv; files: Parameters<typeof resolveRuntimeStoreProbe>[1] }>)("reports the backend the core mapping plans for $name", ({ env, files }) => {
    const planned = planRuntimeStore(runtimeStoreFactsFromEnv(env));
    expect(resolveRuntimeStoreProbe(env, files)).toEqual({ kind: "ok", backend: planned.backend });
  });

  it.each([
    { name: "production with no durable store", env: { NODE_ENV: "production" } },
    { name: "SQLite mode without a path", env: { NODE_ENV: "development", SERAI_STORE_MODE: "sqlite" } }
  ] as Array<{ name: string; env: NodeJS.ProcessEnv }>)("reports the refusal the core mapping plans for $name", ({ env }) => {
    let refusal: unknown;
    try { planRuntimeStore(runtimeStoreFactsFromEnv(env)); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    expect(resolveRuntimeStoreProbe(env, { kind: refuse, assertAccessible: refuse }))
      .toEqual({ kind: "error", message: (refusal as Error).message });
  });

  it("reads no selection variable of its own", () => {
    const source = readFileSync(new URL("../lib/runtime-store-probe.ts", import.meta.url), "utf8");
    expect(source).toContain("planRuntimeStore(runtimeStoreFactsFromEnv(env))");
    expect(source).not.toMatch(/env\??\.[A-Z_]+/u);
  });
});
