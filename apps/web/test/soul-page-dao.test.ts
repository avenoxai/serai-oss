import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { getSoulDashboard } from "../lib/dao/soul-page";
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

describe("apps/web soul-page DAO", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("falls back to demo with empty profiles when Supabase env is missing", async () => {
    const result = await getSoulDashboard();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data.profiles).toEqual([]);
    expect(result.data.events).toEqual([]);
  });

  it("declares the canonical four soul stat labels", async () => {
    const result = await getSoulDashboard();
    if (result.kind !== "demo") throw new Error("expected demo");
    const labels = result.data.stats.map((stat) => stat.label);
    expect(labels).toEqual(["Profiles", "Active", "Events", "Policy"]);
  });

  it("declares a policy with at least one rule about persona authority", async () => {
    const result = await getSoulDashboard();
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data.policy.length).toBeGreaterThan(0);
    const joined = result.data.policy.join(" ");
    expect(joined).toMatch(/persona/i);
  });

  it("respects SERAI_FORCE_DEMO and returns the explicit-demo reason", async () => {
    process.env.SERAI_FORCE_DEMO = "1";
    const result = await getSoulDashboard();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.reason).toBe("explicit-demo");
  });

  it("scopes live Soul reads to global plus the resolved project", () => {
    const source = readFileSync(new URL("../lib/dao/soul-page.ts", import.meta.url), "utf8");
    const kitSource = readFileSync(new URL("../lib/dao/scope-kit.ts", import.meta.url), "utf8");
    const profiles = functionSource(source, "fetchProfiles");
    const events = functionSource(source, "fetchEvents");
    const stats = functionSource(source, "fetchStats");
    const dashboard = functionSource(source, "getSoulDashboard");

    expect(source).toContain("function applySoulProjectScope");
    expect(source).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" })');
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');
    expect(profiles).toContain("projectId?: string");
    expect(profiles).toContain("applySoulProjectScope(");
    expect(events).toContain("projectId?: string");
    expect(events).toContain("applySoulProjectScope(");
    expect(stats).toContain("projectId?: string");
    expect(stats.match(/applySoulProjectScope\(/g)?.length).toBe(3);
    expect(dashboard).toContain("scope.projectId");
  });
});
