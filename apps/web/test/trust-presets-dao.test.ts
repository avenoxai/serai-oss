import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listTrustPresets } from "../lib/dao/trust-presets";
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

describe("apps/web trust-presets DAO", () => {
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

  it("returns an empty demo list when Supabase env is missing", async () => {
    const result = await listTrustPresets();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data).toEqual([]);
  });

  it("returns demo with explicit-demo reason when SERAI_FORCE_DEMO is set", async () => {
    process.env.SERAI_FORCE_DEMO = "1";
    const result = await listTrustPresets();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.reason).toBe("explicit-demo");
  });

  it("guards the Supabase read against sibling-project trust presets", () => {
    const source = readFileSync(resolve(process.cwd(), "lib/dao/trust-presets.ts"), "utf8");
    const kitSource = readFileSync(resolve(process.cwd(), "lib/dao/scope-kit.ts"), "utf8");
    expect(source).toContain("function applyTrustPresetProjectScope");
    expect(source).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" })');
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');

    const queryStart = source.indexOf('.from("tool_trust_presets")');
    expect(queryStart).toBeGreaterThanOrEqual(0);
    const queryWindow = source.slice(queryStart, source.indexOf("if (result.error)", queryStart));
    expect(queryWindow).toContain('.eq("workspace_id", scope.workspaceId)');
    expect(queryWindow).toContain("applyTrustPresetProjectScope");
  });

  it("disambiguates the agent_identities embed: tool_trust_presets has two FKs onto it", () => {
    // tool_trust_presets.actor_id and .created_by both reference agent_identities(id), so a bare
    // `agent_identities(...)` embed makes PostgREST fail with "more than one relationship".
    const source = readFileSync(resolve(process.cwd(), "lib/dao/trust-presets.ts"), "utf8");
    expect(source).toContain("agent_identities!actor_id(display_name)");
    expect(source).not.toMatch(/agent_identities\(/);
  });
});
