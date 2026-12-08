import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, createDemoDataset, contextContinuationSourceDigests, sha256 } from "@serai/core";
import { cachedContextReadRecipe, rememberContextReadRecipe, contextReadRecipeSourceIds, CONTEXT_READ_RECIPE_TTL_MS, CONTEXT_FRAME_CACHE_MAX_BYTES } from "../src/dispatch/context-frame-cache.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, lifecycle: "session-start" as const, sessionId: "recipe-session" };
describe("bounded transient context read recipes", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-recipe-"));
    path = join(dir, "cache.json");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", path);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T00:00:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const save = (flags: Record<string, string | number | boolean> = { task: "unique repair task", purpose: "boot" }) => rememberContextReadRecipe("snapshot", scope, flags, { version: 1 }, contextReadRecipeSourceIds([{ sourceKind: "docs", sourceId: "source-1" }]));
  it("stores inputs and hashed source identities with private permissions and no source bodies", () => {
    expect(save()).toEqual({ status: "stored" });
    expect(cachedContextReadRecipe("snapshot", scope)).toMatchObject({ flags: { task: "unique repair task" }, sourceIds: [sha256({ sourceKind: "docs", sourceId: "source-1" })] });
    // Private cache file. POSIX carries that in the mode bits and they are pinned exactly. NTFS has
    // no mode bits: Node projects 0o666 for every writable file there, so on win32 the assertion is
    // the part that still exists: a regular file its owner can read and replace. The cache applies no
    // Windows ACL, so there is nothing stricter to assert on NTFS.
    const stats = statSync(path);
    expect(stats.isFile()).toBe(true);
    expect(stats.mode & 0o600).toBe(0o600);
    if (process.platform !== "win32") expect(stats.mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain("source-1");
  });
  it.each(["actorId", "projectId", "workspaceId", "surface", "lifecycle", "sessionId"] as const)("never reuses another %s", key => {
    save();
    expect(cachedContextReadRecipe("snapshot", { ...scope, [key]: "different" })).toBeUndefined();
  });
  it("declines absent session identity, disabled cache, secrets and overlong inputs", () => {
    expect(rememberContextReadRecipe("snapshot", { ...scope, sessionId: undefined }, {}, {}, [])).toMatchObject({ reason: "session-scope-required" });
    expect(save({ task: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") })).toMatchObject({ reason: "secret-shaped-input" });
    expect(save({ task: "a".repeat(4097) })).toMatchObject({ reason: "recipe-bounds" });
    expect(save({ maxTokens: "not-a-number" })).toMatchObject({ reason: "recipe-bounds" });
    expect(save({ memoryMode: "unknown" })).toMatchObject({ reason: "recipe-bounds" });
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
    expect(save()).toMatchObject({ reason: "cache-disabled" });
  });
  it("expires, recovers malformed/oversize files, and bounds the complete cache", () => {
    save();
    vi.advanceTimersByTime(CONTEXT_READ_RECIPE_TTL_MS + 1);
    expect(cachedContextReadRecipe("snapshot", scope)).toBeUndefined();
    for (const raw of ["{broken", JSON.stringify({ version: 1, entries: { bad: null }, recipes: { bad: { version: 1 } } }), " ".repeat(CONTEXT_FRAME_CACHE_MAX_BYTES + 1)]) {
      writeFileSync(path, raw);
      expect(cachedContextReadRecipe("snapshot", scope)).toBeUndefined();
      expect(save()).toEqual({ status: "stored" });
    }
    for (let i = 0; i < 40; i++) rememberContextReadRecipe(`snapshot-${i}`, scope, { task: "x".repeat(4000) }, {}, []);
    const cache = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(cache.recipes).length).toBeLessThanOrEqual(32);
    expect(statSync(path).size).toBeLessThanOrEqual(CONTEXT_FRAME_CACHE_MAX_BYTES);
  });
  it("refuses conflicting recipes for an otherwise identical snapshot", () => {
    save();
    expect(save({ task: "different task" })).toMatchObject({ reason: "ambiguous-read-recipe" });
    expect(() => cachedContextReadRecipe("snapshot", scope)).toThrow(/ambiguous/);
  });
  it("proves bundle snapshot identity is sensitive to unique task queries", () => {
    const data = createDemoDataset();
    const a = buildContextBundle(data, { ...scope, task: "recipe unique query alpha" });
    const b = buildContextBundle(data, { ...scope, task: "recipe unique query beta" });
    expect(a.contextSnapshotId).not.toBe(b.contextSnapshotId);
  });
  it("persists bounded selected-content digests without retaining evidence text", () => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, task: "deploy release approval" });
    expect(bundle.items.length).toBeGreaterThan(0);
    const digests = contextContinuationSourceDigests(bundle.items);
    expect(rememberContextReadRecipe("digest-snapshot", scope, { task: "deploy release approval" }, {}, [], undefined, digests)).toEqual({ status: "stored" });
    const recipe = cachedContextReadRecipe("digest-snapshot", scope)!;
    expect(recipe.sourceDigests).toEqual(digests.slice(0, 64));
    expect(recipe.sourceContentsTruncated).toBe(digests.length > 64);
    const file = readFileSync(path, "utf8");
    for (const item of bundle.items) {
      expect(file).not.toContain(item.sourceId);
      expect(file).not.toContain(item.content);
    }
    const cache = JSON.parse(file);
    for (const value of Object.values(cache.recipes) as any[]) value.sourceDigests[0].contentHash = "not-a-digest";
    writeFileSync(path, JSON.stringify(cache));
    expect(cachedContextReadRecipe("digest-snapshot", scope)).toBeUndefined();
  });

  it("uses stable source tuples despite query-dependent item ids, rank changes and duplicates", () => {
    const before = [{ id: "query-a-rank-1", sourceKind: "docs", sourceId: "a" }, { id: "query-a-rank-2", sourceKind: "memories", sourceId: "b" }];
    const after = [{ id: "query-b-rank-1", sourceKind: "memories", sourceId: "b" }, { id: "query-b-rank-2", sourceKind: "docs", sourceId: "a" }, before[0]!];
    expect(contextReadRecipeSourceIds(after)).toEqual(contextReadRecipeSourceIds(before));
    expect(contextReadRecipeSourceIds(after)).toHaveLength(2);
  });

});
