import { expectedPublicFailure } from "./helpers/public-failure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  actualGetRequestDbClient: undefined as undefined | (() => Promise<unknown>)
}));

// The demo cases below must keep exercising the real env-driven client selection (they did before
// the live-query cases arrived), so the mock delegates to the real implementation by default and
// only the live-query cases substitute a client.
vi.mock("../lib/request-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/request-context")>();
  mocks.actualGetRequestDbClient = actual.getRequestDbClient;
  return { ...actual, getRequestDbClient: mocks.getRequestDbClient };
});

vi.mock("../lib/scope-resolver", () => ({ resolveWebScope: mocks.resolveWebScope }));

import { getMemoryDashboard } from "../lib/dao/memory-page";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SERAI_FORCE_DEMO"];

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}`);
  expect(start, `missing function ${name}`).toBeGreaterThanOrEqual(0);
  const nextFunction = source.indexOf("\nasync function ", start + `function ${name}`.length);
  const nextExport = source.indexOf("\nexport ", start + `function ${name}`.length);
  const candidates = [nextFunction, nextExport].filter((index) => index > start);
  return source.slice(start, candidates.length ? Math.min(...candidates) : undefined);
}

type QueryResult = { data: unknown; error: { message: string } | null; count?: number | null };

function liveClient(results: QueryResult[], calls: string[]) {
  class Query {
    constructor(private readonly result: QueryResult) {}
    select() { return this; }
    eq() { return this; }
    or() { return this; }
    order() { return this; }
    limit() { return this; }
    maybeSingle() { return Promise.resolve(this.result); }
    then(resolve: (value: QueryResult) => unknown) { return Promise.resolve(this.result).then(resolve); }
  }
  let index = 0;
  return {
    from(table: string) {
      calls.push(table);
      return new Query(results[index++] ?? { data: [], error: null, count: 0 });
    }
  };
}

describe("apps/web memory-page DAO", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
    mocks.getRequestDbClient.mockReset();
    mocks.resolveWebScope.mockReset();
    mocks.getRequestDbClient.mockImplementation(() => mocks.actualGetRequestDbClient!());
    mocks.resolveWebScope.mockResolvedValue({
      source: "supabase",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002"
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("falls back to demo when Supabase env is missing", async () => {
    const result = await getMemoryDashboard();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data.source).toBe("demo");
    expect(result.data.connection).toBeNull();
    expect(result.data.candidates).toEqual([]);
  });

  it("declares the canonical four memory stat tiles in order", async () => {
    const result = await getMemoryDashboard();
    if (result.kind !== "demo") throw new Error("expected demo");
    const labels = result.data.stats.map((stat) => stat.label);
    expect(labels).toEqual(["Memories", "Offloaded", "Candidates", "Custody"]);
  });

  it("declares an offload policy with at least one line about vault custody", async () => {
    const result = await getMemoryDashboard();
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data.offloadPolicy.length).toBeGreaterThan(0);
    const joined = result.data.offloadPolicy.join(" ");
    expect(joined).toMatch(/vault/i);
  });

  it.each(["demo", "supabase"] as const)("describes hub custody on the %s memory data path", async (source) => {
    const calls: string[] = [];
    if (source === "supabase") {
      const client = liveClient([
        { data: null, error: null },
        { data: [], error: null },
        { data: null, error: null, count: 7 },
        { data: null, error: null, count: 3 },
        { data: null, error: null, count: 2 }
      ], calls);
      mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", url: "https://example.test", client });
    }
    const result = await getMemoryDashboard();
    if (result.kind === "error") throw new Error(result.message);
    expect(result.data.source).toBe(source);
    if (source === "supabase") {
      expect(result.kind).toBe("ok");
      expect(result.data.totalMemories).toBe(7);
      expect(calls).toEqual([
        "memory_provider_connections", "memory_offload_candidates", "memories",
        "memory_offload_candidates", "memory_offload_candidates"
      ]);
    }
    const policy = result.data.offloadPolicy.join(" ");
    // Custody as the code implements it: an encrypted workspace secret in the hub store, with the
    // legacy host-environment fallback named rather than hidden, and reference-only connection rows.
    expect(policy).toContain("encrypted hub workspace secrets");
    expect(policy).toContain("legacy connections read the key from the host environment");
    expect(policy).toContain("vault:// reference");
    expect(policy).not.toMatch(/Supabase Vault|never leave|external KMS/i);
    const custody = result.data.stats.find((stat) => stat.label === "Custody");
    expect(custody).toEqual({
      label: "Custody", value: "By reference", detail: "Connection records never hold raw keys"
    });
    expect(`${custody?.value} ${custody?.detail}`).not.toMatch(/Supabase|\bVault\b/);
  });

  it("respects SERAI_FORCE_DEMO and returns the explicit-demo reason", async () => {
    process.env.SERAI_FORCE_DEMO = "1";
    const result = await getMemoryDashboard();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.reason).toBe("explicit-demo");
  });

  it.each([
    ["connection", 0],
    ["candidates", 1],
    ["memory count", 2],
    ["offloaded count", 3],
    ["candidate count", 4]
  ])("surfaces a %s query failure instead of rendering empty data", async (_label, failureIndex) => {
    const calls: string[] = [];
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const backendText = `relation "memory_internal_${failureIndex}" does not exist`;
    const results = Array.from({ length: 5 }, (_, index): QueryResult => index === failureIndex
      ? { data: null, error: { message: backendText }, count: null }
      : { data: index === 0 ? null : [], error: null, count: 0 });
    const client = liveClient(results, calls);
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", url: "https://example.test", client });

    const result = await getMemoryDashboard();

    expect(calls).toEqual([
      "memory_provider_connections",
      "memory_offload_candidates",
      "memories",
      "memory_offload_candidates",
      "memory_offload_candidates"
    ]);
    // The DAO message is one curated sentence classified as a backend fault; the backend's own
    // wording goes to the server log only.
    expect(result).toEqual({
      kind: "error",
      message: "Could not load the memory dashboard.",
      status: 503,
      errorOrigin: "backend"
    });
    expect(JSON.stringify(result)).not.toContain("memory_internal");
    expect(logged).toHaveBeenCalledTimes(1);
    const [tag, detail] = logged.mock.calls[0]!;
    expect(tag).toBe(`[memory.dashboard] ${failureIndex === 0 ? "connection" : failureIndex === 1 ? "candidates" : "counts"} query failed`);
    expect(detail).toMatchObject({ message: backendText });
  });

  it("answers the dashboards/memory envelope with fixed copy and a 500, never the backend text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = liveClient([
      // Deliberately free of SQL vocabulary: the route's text heuristic alone would not scrub it.
      { data: null, error: { message: "upstream db-host-7.internal refused the request" } }
    ], []);
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", url: "https://example.test", client });

    const { dashboardResultJson } = await import("../app/api/dashboards/_lib/envelope");
    const response = dashboardResultJson(await getMemoryDashboard(), { workspaceId: "00000000-0000-4000-8000-000000000001" });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to load dashboard.", failure: expectedPublicFailure("STORE_HYDRATION_FAILED", "Failed to load dashboard.") });
  });

  it("keeps genuinely empty live query results as an ok zero dashboard", async () => {
    const calls: string[] = [];
    const client = liveClient([
      { data: null, error: null },
      { data: [], error: null },
      { data: null, error: null, count: 0 },
      { data: null, error: null, count: 0 },
      { data: null, error: null, count: 0 }
    ], calls);
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", url: "https://example.test", client });

    const result = await getMemoryDashboard();

    expect(calls).toHaveLength(5);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.data.connection).toBeNull();
    expect(result.data.candidates).toEqual([]);
    expect(result.data.totalMemories).toBe(0);
    expect(result.data.stats.slice(0, 3).map((stat) => stat.value)).toEqual(["0", "0", "0"]);
  });

  it("scopes live memory reads to global plus the resolved project", () => {
    const source = readFileSync(new URL("../lib/dao/memory-page.ts", import.meta.url), "utf8");
    const kitSource = readFileSync(new URL("../lib/dao/scope-kit.ts", import.meta.url), "utf8");
    const connection = functionSource(source, "fetchConnection");
    const candidates = functionSource(source, "fetchCandidates");
    const counts = functionSource(source, "fetchCounts");
    const dashboard = functionSource(source, "getMemoryDashboard");

    expect(source).toContain("function applyMemoryProjectScope");
    expect(source).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" })');
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');
    expect(connection).toContain("projectId?: string");
    expect(connection).toContain("applyMemoryProjectScope(");
    expect(candidates).toContain("projectId?: string");
    expect(candidates).toContain("applyMemoryProjectScope(");
    expect(counts).toContain("projectId?: string");
    expect(counts.match(/applyMemoryProjectScope\(/g)?.length).toBe(3);
    expect(dashboard).toContain("scope.projectId");
  });
});
