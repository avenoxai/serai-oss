import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countTokens, createDemoDataset, JsonlHubStore, type WorkspaceTuningOverrideRecord } from "@serai/core";
import { CONTEXT_FRAME_CACHE_MAX_BYTES } from "../src/dispatch/context-frame-cache.js";
import { runHub, parseJson, MULTI_COMMAND_TEST_TIMEOUT_MS } from "./cli-subprocess-helpers.js";

const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex", "--session", "recipe-subprocess"];
describe("fresh-process snapshot read recipe replay", () => {
  let dir: string;
  let cachePath: string;
  let env: Record<string, string>;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "serai-read-recipe-cli-")); cachePath = join(dir, "cache.json"); env = { SERAI_CONTEXT_CACHE_PATH: cachePath, SERAI_MEMORY_MODE: "wiki" }; });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  async function command(args: string[], extraEnv = {}) {
    const result = await runHub([...args, "--json", ...scope], { ...env, ...extraEnv });
    expect(result.code, result.stderr || result.stdout).toBe(0);
    return parseJson(result.stdout) as any;
  }
  async function boot() {
    return command(["session-start", "--task", "repair unique recipe alpha", "--intent", "unique recipe evidence delta", "--goal", "null", "--purpose", "boot", "--maxItems", "3"]);
  }
  it("retains source evidence through the final CLI JSON scrub and writer", async () => {
    env.SERAI_STORE_PATH = join(dir, "delivery-store.jsonl");
    env.SERAI_BENCH_TRACE = "1";
    const result = await runHub(["context-frame", "--json", ...scope, "--task", "Serai external agents", "--maxFrameTokens", "999999"], env);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const store = new JsonlHubStore(createDemoDataset(), env.SERAI_STORE_PATH);
    const traces = await store.listBenchTraces({ workspaceId: "ws_demo", decisionKind: "context.output" });
    expect(traces).toHaveLength(1);
    const trace = traces[0]!;
    if (trace.payload.kind !== "context.output") throw new Error("Expected context output trace");
    const delivery = trace.payload.delivery!;
    expect(delivery.payload.sha256).toBe(createHash("sha256").update(result.stdout).digest("hex"));
    expect(delivery.payload.utf8Bytes).toBe(Buffer.byteLength(result.stdout));
    expect(delivery.coverage.sourceObserved).toBe(true);
    expect(delivery.scopeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(delivery.selected.count).toBeGreaterThan(0);
    expect(delivery.compiled.count).toBeGreaterThan(0);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it.each([
    ["one uncached", "skill/skill_serai_agent_bootstrap", 1_768, true, true],
    ["multiple", "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge", 5_200, true, false],
    ["impossible", "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge", 100, false, false]
  ])("budgets %s named resource bodies against final decorated stdout", async (_label, include, cap, expectedFits, uncached) => {
    const started = await command(["context-frame", "--include", "skills", "--maxFrameTokens", "999999"]);
    const result = await runHub([
      "context-frame", "--json", ...scope,
      "--contextSnapshotId", started.contextSnapshotId,
      "--include", include,
      "--maxFrameTokens", String(cap)
    ], uncached ? { ...env, SERAI_CONTEXT_CACHE_PATH: "off" } : env);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const parsed = parseJson(result.stdout) as any;
    expect(countTokens(result.stdout, "mixed") <= cap).toBe(expectedFits);
    expect(Object.values(parsed.resources).every((resource: any) => resource.continuation.budget.overBudget === !expectedFits)).toBe(true);
    if (expectedFits && include.includes(",")) {
      expect(Object.values(parsed.resources).every((resource: any) => typeof resource.markdown === "string")).toBe(true);
    } else if (!expectedFits) {
      expect(Object.values(parsed.resources).every((resource: any) => resource.markdown === undefined)).toBe(true);
    }
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("picks the named-resource representation from the final stdout across a sweep of caps", async () => {
    const started = await command(["context-frame", "--include", "skills", "--maxFrameTokens", "999999"]);
    const read = async (cap: number, extra: string[] = []) => {
      const result = await runHub([
        "context-frame", "--json", ...scope, "--contextSnapshotId", started.contextSnapshotId,
        "--include", "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge",
        "--maxFrameTokens", String(cap), ...extra
      ], env);
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const parsed = parseJson(result.stdout) as any;
      const resources = Object.values(parsed.resources) as any[];
      return {
        cap, tokens: countTokens(result.stdout, "mixed"), version: parsed.version as string,
        bodies: resources.filter(resource => typeof resource.markdown === "string").length,
        overBudget: resources.map(resource => resource.continuation.budget.overBudget as boolean)
      };
    };
    // Reference sizes of the two whole-body representations, each from its own fresh process.
    const [compactWhole, structuredWhole] = [await read(999_999, ["--compact"]), await read(999_999)];
    expect(compactWhole).toMatchObject({ version: "context-frame.compact.v1", bodies: 2 });
    expect(structuredWhole).toMatchObject({ version: "context-frame.v1", bodies: 2 });
    expect(compactWhole.tokens).toBeLessThan(structuredWhole.tokens);
    // Timings and wire counters are written with a different digit count from one process to
    // the next, so a cap this close to a reference size may land on either side of it.
    const jitter = 16;
    const caps = [
      // Every 50 tokens from 200 below to 200 above the compact representation with whole bodies.
      ...Array.from({ length: 9 }, (_, index) => compactWhole.tokens - 200 + index * 50),
      // The reviewed overrun, the region where the structured frame fits only without bodies,
      // and both sides of the structured representation with whole bodies.
      5_640, 5_660, 6_000, structuredWhole.tokens - 2 * jitter, structuredWhole.tokens + 2 * jitter
    ];
    for (let index = 0; index < caps.length; index += 2) {
      for (const run of await Promise.all(caps.slice(index, index + 2).map(cap => read(cap)))) {
        const label = JSON.stringify(run);
        // The body-free compact card is far below every cap here, so nothing may overrun.
        expect(run.tokens, label).toBeLessThanOrEqual(run.cap);
        expect(run.overBudget, label).toEqual([false, false]);
        // Bodies are never withheld while the compact representation could carry them whole.
        if (run.cap >= compactWhole.tokens + jitter) expect(run.bodies, label).toBe(2);
        // The structured frame is kept whenever it fits together with every whole body.
        if (run.cap >= structuredWhole.tokens + jitter) expect(run.version, label).toBe("context-frame.v1");
      }
    }
  // Two multi-command windows (120_000 each); keep the literal discoverable by the
  // watchdog scanner, which deliberately resolves constants without evaluating expressions.
  }, 240_000);
  it("returns named bodies whole when the caller requested no response cap", async () => {
    const started = await boot();
    const frame = await command([
      "context-frame", "--contextSnapshotId", started.sessionStart.contextSnapshotId,
      "--include", "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge"
    ]);
    // The replayed boot purpose budgets the frame body. It is not a cap on the named reads.
    expect(frame.served.readRecipe).toBe("replayed");
    expect(frame.diagnostics.requestDiagnostics.frame.requested.maxFrameTokens).toBeUndefined();
    const resources = Object.values(frame.resources) as any[];
    expect(resources).toHaveLength(2);
    expect(resources.every(resource => typeof resource.markdown === "string")).toBe(true);
    expect(resources.every(resource => resource.continuation.budget.overBudget === false)).toBe(true);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("preserves task, intent, explicit goal clearing and resolved memory mode across processes", async () => {
    const started = await boot();
    const id = started.sessionStart.contextSnapshotId;
    const frame = await command(["context-frame", "--contextSnapshotId", id, "--include", "memories,documents"], { SERAI_MEMORY_MODE: "mem0" });
    expect(frame.contextSnapshotId).toBe(id);
    expect(frame.served.readRecipe).toBe("replayed");
    expect(frame.served.exactSnapshot).toBe(false);
    expect(frame.intent.hash).toBe(started.frame.intent.hash);
    expect(frame.goal.active).toBe(false);
    expect(frame.memoryProvider.mode).toBe("wiki");
    const persisted = Object.values(JSON.parse(readFileSync(cachePath, "utf8")).recipes) as any[];
    expect(persisted.some(recipe => recipe.flags.task === "repair unique recipe alpha" && recipe.flags.intent === "unique recipe evidence delta" && recipe.flags.goal === "null")).toBe(true);
    expect(frame.served.tuningChanged).toBe(false);
    expect(frame.served.currentContextSnapshotId).toBe(frame.contextSnapshotId);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("preserves a real unique goal lens and reports current source changes", async () => {
    const storePath = join(dir, "store.jsonl");
    env.SERAI_STORE_PATH = storePath;
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    store.appendGoalProfile({ id: "goal_recipe_unique", scope: "project", workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "agent_codex",
      name: "Unique recipe goal", description: "Preserve recipe query", anchors: ["recipequartz"],
      sourceWeightOverrides: {}, toolBoosts: {}, skillBoosts: {}, status: "active", sourceReceiptIds: [],
      createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
    const started = await command(["session-start", "--task", "recipequartz unique evidence", "--intent", "recipequartz goal recall", "--goal", "goal_recipe_unique"]);
    const created = await command(["document-create", "--title", "recipequartz unique evidence", "--content", "recipequartz unique evidence for recipequartz goal recall"]);
    const frame = await command(["context-frame", "--contextSnapshotId", started.sessionStart.contextSnapshotId, "--include", "documents,goals"]);
    expect(frame.goal).toMatchObject({ active: true, id: "goal_recipe_unique" });
    expect(frame.intent.hash).toBe(started.frame.intent.hash);
    expect(frame.served).toMatchObject({ readRecipe: "replayed", snapshotChanged: true, exactSnapshot: false });
    expect(frame.included.documents.some((doc: { id: string }) => doc.id === created.document.id)).toBe(true);
    expect(frame.served.sourceDelta.added.length).toBeGreaterThan(0);
    expect(frame.served.sourceDelta.added.every((id: string) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("rejects conflicting query/lens flags and refuses recipe reuse across sessions", async () => {
    const started = await boot();
    const id = started.sessionStart.contextSnapshotId;
    for (const [key, value] of [["task", "different query"], ["intent", "different intent"], ["goal", "different-goal"], ["query", "different query hint"]]) {
      const conflict = await runHub(["context-frame", "--json", ...scope, "--contextSnapshotId", id, "--include", "memories", `--${key}`, value], env);
      expect(conflict.code).toBe(1);
      expect((parseJson(conflict.stdout) as any).error.message).toContain(`conflicts with --${key}`);
    }
    const changedSession = await runHub(["context-frame", "--json", ...scope.slice(0, -2), "--session", "another-session", "--contextSnapshotId", id, "--include", "memories"], env);
    expect(changedSession.code).toBe(0);
    expect((parseJson(changedSession.stdout) as any).served.readRecipe).toBe("unavailable");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("labels unavailable cache and tuning drift explicitly", async () => {
    env.SERAI_STORE_PATH = join(dir, "tuning-store.jsonl");
    const started = await boot();
    const id = started.sessionStart.contextSnapshotId;
    const originalRecipe = Object.values(JSON.parse(readFileSync(cachePath, "utf8")).recipes)[0] as { tuningHash: string };
    // A fixture-only active override changes the actual next process's resolved tuning.
    const override = { id: "tuning-recipe-fixture", workspaceId: "ws_demo", revision: 1,
      values: { "retrieval.bootMaxTokens": 600 }, status: "active", proposedBy: "agent_codex",
      proposedAt: new Date().toISOString(), activatedAt: new Date().toISOString() } satisfies WorkspaceTuningOverrideRecord;
    writeFileSync(`${env.SERAI_STORE_PATH}.tuning-overrides.jsonl`, JSON.stringify(override) + "\n");
    const changed = await command(["context-frame", "--contextSnapshotId", id, "--include", "memories"]);
    expect(changed.served.tuningChanged).toBe(true);
    expect(changed.served.originalTuningHash).toBe(originalRecipe.tuningHash);
    expect(changed.served.currentTuningHash).not.toBe(originalRecipe.tuningHash);
    const disabled = await command(["context-frame", "--contextSnapshotId", id, "--include", "memories"], { SERAI_CONTEXT_CACHE_PATH: "off" });
    expect(disabled.served).toMatchObject({ readRecipe: "unavailable", recipeReason: "cache-disabled", exactSnapshot: false });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("reports expired, malformed and oversized recipes as unavailable in fresh processes", async () => {
    const started = await boot();
    const id = started.sessionStart.contextSnapshotId;
    const cache = JSON.parse(readFileSync(cachePath, "utf8"));
    for (const recipe of Object.values(cache.recipes) as Array<{ storedAt: string }>) recipe.storedAt = "2000-01-01T00:00:00Z";
    for (const raw of [JSON.stringify(cache), "{broken", " ".repeat(CONTEXT_FRAME_CACHE_MAX_BYTES + 1)]) {
      writeFileSync(cachePath, raw);
      const frame = await command(["context-frame", "--contextSnapshotId", id, "--include", "memories"]);
      expect(frame.served).toMatchObject({ from: "live", readRecipe: "unavailable", exactSnapshot: false });
    }
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("refuses changed automatic goal resolution instead of switching the snapshot lens", async () => {
    env.SERAI_STORE_PATH = join(dir, "goal-store.jsonl");
    const store = new JsonlHubStore(createDemoDataset(), env.SERAI_STORE_PATH);
    const originalGoal = store.appendGoalProfile({ id: "goal_recipe_auto", scope: "project", workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "agent_codex",
      name: "Quartz zircon cobalt", description: "Quartz zircon cobalt repair", anchors: ["quartz", "zircon", "cobalt"],
      sourceWeightOverrides: {}, toolBoosts: {}, skillBoosts: {}, status: "active", sourceReceiptIds: [],
      createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
    const started = await command(["session-start", "--task", "quartz zircon cobalt repair"]);
    expect(started.frame.goal).toMatchObject({ id: originalGoal.id, active: true });
    const current = new JsonlHubStore(createDemoDataset(), env.SERAI_STORE_PATH);
    current.appendGoalProfile({ ...originalGoal, status: "archived" });
    const hydration = await runHub(["context-frame", "--json", ...scope, "--contextSnapshotId", started.sessionStart.contextSnapshotId, "--include", "memories"], env);
    expect(hydration.code).toBe(1);
    expect((parseJson(hydration.stdout) as any).error.message).toMatch(/goal or inherited intent changed/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("never returns a historical frame body when its replay recipe is unavailable", async () => {
    const initial = await command(["context-frame", "--include", "memories", "--maxFrameTokens", "999999"]);
    const cache = JSON.parse(readFileSync(cachePath, "utf8"));
    expect(initial.version).toBe("context-frame.v1");
    expect(initial.included.memories.length).toBeGreaterThan(0);
    // A valid legacy disk observation, deliberately without a replay recipe. Modern
    // bootstrap no longer eagerly writes full bodies; this is the compatible old format.
    const historical = structuredClone(initial);
    historical.included.memories[0].content = "STALE_LEGACY_FRAME_MUST_NEVER_REENTER";
    cache.frames = { [initial.contextSnapshotId]: { frame: historical, storedAt: new Date().toISOString(),
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", lifecycle: "session-start", sessionId: "recipe-subprocess" } } };
    cache.recipes = {};
    writeFileSync(cachePath, JSON.stringify(cache));
    const current = await command(["context-frame", "--contextSnapshotId", initial.contextSnapshotId, "--include", "memories"]);
    expect(current.served).toMatchObject({ from: "live", readRecipe: "unavailable", exactSnapshot: false });
    expect(current.served.sourceContentDelta.comparison).toBe("unknown");
    expect(JSON.stringify(current)).not.toContain("STALE_LEGACY_FRAME_MUST_NEVER_REENTER");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("preserves a queryless boot without introducing the parser's default hook event", async () => {
    const started = await command(["session-start"]);
    const original = Object.values(JSON.parse(readFileSync(cachePath, "utf8")).recipes)[0] as { flags: Record<string, unknown> };
    expect(original.flags.event).toBeUndefined();
    const frame = await command(["context-frame", "--contextSnapshotId", started.sessionStart.contextSnapshotId, "--include", "memories"]);
    expect(frame.contextSnapshotId).toBe(started.frame.contextSnapshotId);
    expect(frame.served).toMatchObject({ readRecipe: "replayed", sourceDelta: { added: [], removed: [] } });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  it("rejects conflicting goal aliases in separated and equals forms", async () => {
    const started = await boot();
    for (const flags of [["--goalId", "changed"], ["--goal-id", "changed"], ["--goalId=changed"], ["--goal-id=changed"]]) {
      const result = await runHub(["context-frame", "--json", ...scope, "--contextSnapshotId", started.sessionStart.contextSnapshotId, "--include", "memories", ...flags], env);
      expect(result.code).toBe(1);
      expect((parseJson(result.stdout) as any).error.message).toMatch(/conflicts with --goal/);
    }
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

});
