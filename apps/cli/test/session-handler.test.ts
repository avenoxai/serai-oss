import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  buildContextBundle,
  buildContextFrameFromBundle,
  buildHostContextBundle,
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  createResourceMarking,
  createSkillCandidate,
  contextDeliverySource,
  countTokens,
  evaluateHookEvent,
  InMemoryHubStore,
  MirrorSnapshotStore,
  persistContextArtifacts,
  readSyncScopeRegistry,
  skillForgeEmbeddingDimensions,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsDefaultModel,
  type ContextBundle,
  type ContextBundleInput,
  type ContextFrameV1,
  type MemoryMode
} from "@serai/core";
import {
  compactHookStopEvaluation,
  handleSessionCommand,
  sessionExecutionContextFromResult,
  type SessionCommandInput
} from "../src/handlers/session.js";
import { syncScopeRegistryPath } from "../src/agent-config.js";
import {
  contextFrameOutputPlan,
  renderCliJsonOutput,
  selectContextFrameOutput,
  type CliJsonOutputPipeline
} from "../src/dispatch/context-frame-output.js";
import { scrubCliOutputPayload } from "../src/output-scrub.js";
import { UNSUPERVISED_OUTBOX_REMEDY } from "../src/sync-daemon-ensure.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const FOREIGN_ACTOR = "agent_readonly";
const ANN_TASK = "execute quarantine surface contract";
const PRIVATE_ANN_SKILL_ID = "skill_cli_private_ann_surface";
const SHARED_ANN_SKILL_ID = "skill_cli_shared_ann_surface";

const remoteAnnVector = Object.freeze([
  1,
  ...Array.from({ length: skillForgeEmbeddingDimensions - 1 }, () => 0)
]);

function appendAnnVisibilityFixtures(store: InMemoryHubStore): void {
  const embeddingMetadata = {
    provider: skillForgeRemoteEmbeddingProviderName,
    model: skillForgeRemoteEmbeddingsDefaultModel,
    inputVersion: skillForgeRemoteEmbeddingInputVersion,
    dims: skillForgeEmbeddingDimensions
  };
  for (const [id, name] of [
    [PRIVATE_ANN_SKILL_ID, "Private Quarantine Surface Contract"],
    [SHARED_ANN_SKILL_ID, "Shared Quarantine Surface Contract"]
  ] as const) {
    store.appendSkillCandidate(createSkillCandidate({
      id,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name,
      description: ANN_TASK,
      triggerReason: ANN_TASK,
      draftContent: `# ${name}\n\nTest fixture.`,
      status: "active",
      embedding: [...remoteAnnVector],
      embeddingMetadata
    }));
  }
  store.appendResourceMarking(createResourceMarking({
    workspaceId: WS,
    projectId: PROJECT,
    resourceKind: "skill",
    resourceId: PRIVATE_ANN_SKILL_ID,
    audience: "seat-private",
    seatOwnerId: "user_avenox",
    createdBy: ACTOR
  }));
  store.appendResourceMarking(createResourceMarking({
    workspaceId: WS,
    projectId: PROJECT,
    resourceKind: "skill",
    resourceId: SHARED_ANN_SKILL_ID,
    audience: "project-shared",
    createdBy: ACTOR
  }));
}

async function withRemoteAnn<T>(run: () => Promise<T>): Promise<T> {
  const keys = [
    "NODE_ENV",
    "VITEST",
    "SERAI_RUNTIME_MODE",
    "SERAI_FORCE_DEMO",
    "VEGRUN_FORCE_DEMO",
    "SERAI_SKILL_FORGE_EMBEDDING_PROVIDER",
    "SERAI_EMBEDDINGS_API_KEY",
    "SERAI_EMBEDDINGS_BASE_URL"
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.NODE_ENV = "production";
  delete process.env.VITEST;
  delete process.env.SERAI_RUNTIME_MODE;
  delete process.env.SERAI_FORCE_DEMO;
  delete process.env.VEGRUN_FORCE_DEMO;
  process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "remote";
  process.env.SERAI_EMBEDDINGS_API_KEY = "fake-test-key";
  process.env.SERAI_EMBEDDINGS_BASE_URL = "https://embedding.test/v1";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: remoteAnnVector }],
    model: skillForgeRemoteEmbeddingsDefaultModel
  }), { status: 200, headers: { "content-type": "application/json" } })));
  try {
    return await run();
  } finally {
    vi.unstubAllGlobals();
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function inputFor(store: InMemoryHubStore, overrides: Partial<SessionCommandInput> = {}): SessionCommandInput {
  return {
    command: "context",
    flags: { surface: "codex", lifecycle: "session-start", limit: 8 },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    scope: {},
    getRuntimeContext: async (input) => store.getContext(input),
    buildContextWithExternalMemory: async (input) => store.getContext(input),
    parseKnownFacetHashes: () => undefined,
    memoryModeFromFlag: () => "mem0" as MemoryMode,
    evaluateHookWithExternalAntiPatterns: async () => {
      throw new Error("unexpected hook evaluation");
    },
    loadSkillReflectionHandler: async () => undefined,
    persistSkillForgeObservation: () => {},
    persistHarnessDecision: async () => {},
    ...overrides
  };
}

describe("session-start context deadline at the handler boundary", () => {
  let priorSyncDaemon: string | undefined;
  let priorCacheDir: string | undefined;
  let cacheDir: string;
  beforeEach(() => {
    priorSyncDaemon = process.env.SERAI_SYNC_DAEMON;
    priorCacheDir = process.env.SERAI_CACHE_DIR;
    cacheDir = mkdtempSync(join(tmpdir(), "serai-session-deadline-cache-"));
    process.env.SERAI_SYNC_DAEMON = "0";
    process.env.SERAI_CACHE_DIR = cacheDir;
  });
  afterEach(() => {
    if (priorSyncDaemon === undefined) delete process.env.SERAI_SYNC_DAEMON;
    else process.env.SERAI_SYNC_DAEMON = priorSyncDaemon;
    if (priorCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
    else process.env.SERAI_CACHE_DIR = priorCacheDir;
    rmSync(cacheDir, { recursive: true, force: true });
  });
  it("dispatches SessionStart compilation with the trusted bootstrap operation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    type BuildArgs = Parameters<SessionCommandInput["buildContextWithExternalMemory"]>;
    const buildContextWithExternalMemory = vi.fn(async (input: BuildArgs[0], _collector?: BuildArgs[1], _options?: BuildArgs[2]) =>
      store.getContext(input));
    await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", harness: true, noExternalMemory: true },
      buildContextWithExternalMemory
    }));
    expect(buildContextWithExternalMemory).toHaveBeenCalledTimes(1);
    expect(buildContextWithExternalMemory.mock.calls[0]?.[2]).toMatchObject({ operation: "session-start" });
  });
  it("cancels a stalled build and returns the typed degraded envelope", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      let observedSignal: AbortSignal | undefined;
      const result = handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: { surface: "codex", noExternalMemory: true },
        buildContextWithExternalMemory: async (input) => {
          observedSignal = input.signal;
          return new Promise<ContextBundle>(() => {});
        }
      }));
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(result).resolves.toMatchObject({
        error: "session_start_deadline_exceeded",
        degraded: true,
        phase: "context_build"
      });
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the installed hook use its process-wide deadline", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      let finish: ((bundle: ContextBundle) => void) | undefined;
      let settled = false;
      const result = handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: { surface: "codex", harness: true, noExternalMemory: true },
        buildContextWithExternalMemory: async () => new Promise<ContextBundle>((resolve) => { finish = resolve; })
      })).then((value) => { settled = true; return value; });
      await vi.advanceTimersByTimeAsync(8_001);
      expect(settled).toBe(false);
      expect(finish).toBeTypeOf("function");
      finish!(store.getContext({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" }));
      await expect(result).resolves.toHaveProperty("sessionStart");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CLI context-frame named skill continuation", () => {
  it("resolves multiple advertised skills outside the default catalog window and rechecks audience", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().actors.find(actor => actor.id === ACTOR)!.ownerId = "user_ayse";
    const template = store.snapshot().skills[0]!;
    store.snapshot().skills = Array.from({ length: 30 }, (_, index) => ({
      ...template,
      id: `skill_catalog_${String(index).padStart(2, "0")}`,
      name: `catalog-${index}`,
      draftContent: `Current scoped procedure ${index}.`,
      useCount: 30 - index
    }));

    const initial = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        include: "skills", collectionLimits: "skills=32", maxFrameTokens: 999999
      }
    })) as ContextFrameV1;
    expect(initial.included?.skills?.some(row => row.id === "skill_catalog_29")).toBe(true);

    const continued = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: initial.contextSnapshotId,
        include: "skill/skill_catalog_28,skill/skill_catalog_29"
      }
    })) as { resources: Record<string, { skillId: string; markdown: string }> };
    expect(Object.keys(continued.resources)).toEqual([
      "skill/skill_catalog_28", "skill/skill_catalog_29"
    ]);
    expect(continued.resources["skill/skill_catalog_29"]?.markdown).toContain("Current scoped procedure 29.");
    expect((continued.resources["skill/skill_catalog_29"] as any).continuation.completeness).toMatchObject({
      complete: true,
      hydration: "complete"
    });

    store.snapshot().resourceMarkings.push({
      id: "mark_catalog_revoked", workspaceId: WS, resourceKind: "skill", resourceId: "skill_catalog_29",
      audience: "seat-private", seatOwnerId: "user_reader", projectId: PROJECT,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    await expect(handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: initial.contextSnapshotId, include: "skill/skill_catalog_29"
      }
    }))).rejects.toThrow(/not visible in this scope/);
  });

  it.each(["absent", "degraded", "facet-only"] as const)("returns body-free recovery when the optional skill projection is %s", async hydration => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = store.snapshot().skills[0]!;
    const buildContextWithExternalMemory: SessionCommandInput["buildContextWithExternalMemory"] = async input => {
      const bundle = store.getContext(input);
      bundle.diagnostics.hydration.collections.skills!.status = hydration === "facet-only" ? "complete" : hydration;
      if (hydration === "degraded" || hydration === "facet-only") bundle.diagnostics.hydration.degradedFacets = ["skills"];
      if (hydration === "absent") bundle.skills = [];
      return bundle;
    };
    const result = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      buildContextWithExternalMemory,
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: "prior-snapshot", include: `skill/${skill.id}`, maxFrameTokens: 8_000
      }
    })) as { resources: Record<string, Record<string, unknown>> };
    const resource = result.resources[`skill/${skill.id}`]!;
    expect(resource).toMatchObject({ skillId: skill.id, continuation: {
      completeness: { hydration: hydration === "absent" ? "absent" : "degraded", available: 0, returned: 0 },
      recovery: { action: "use-targeted-domain-read-for-unobserved-state" }
    } });
    expect(resource).not.toHaveProperty("skill");
    expect(resource).not.toHaveProperty("markdown");
    expect(JSON.stringify(resource)).not.toContain(skill.draftContent);
  });

  it.each([false, true])("keeps a genuinely cold missing skill body-free when trace capture is %s", async capture => {
    vi.stubEnv("SERAI_BENCH_TRACE", capture ? "1" : "0");
    const dataset = createDemoDataset();
    const missingSkillId = dataset.skills[0]!.id;
    dataset.skills = [];
    const store = new InMemoryHubStore(dataset);
    const buildContextWithExternalMemory: SessionCommandInput["buildContextWithExternalMemory"] = async input => {
      const bundle = store.getContext(input);
      bundle.diagnostics.hydration.collections.skills!.status = "absent";
      return bundle;
    };
    const result = await handleSessionCommand(inputFor(store, {
      command: "context-frame", buildContextWithExternalMemory,
      flags: { json: true, surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: "prior-snapshot", include: `skill/${missingSkillId}`, maxFrameTokens: 8_000 }
    })) as { resources: Record<string, Record<string, unknown>> };
    expect(result.resources[`skill/${missingSkillId}`]).toMatchObject({
      skillId: missingSkillId, continuation: { completeness: { hydration: "absent", returned: 0 } }
    });
    expect(JSON.stringify(contextDeliverySource(result)?.compiled ?? [])).not.toContain(missingSkillId);
  });

  it("budgets multiple named skill bodies with the complete CLI envelope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const template = store.snapshot().skills[0]!;
    const markerA = "OVERSIZED_SKILL_ALPHA";
    const markerB = "OVERSIZED_SKILL_BRAVO";
    store.snapshot().skills = [
      { ...template, id: "skill_budget_alpha", name: "budget-alpha", draftContent: `${markerA} ${"alpha ".repeat(12_000)}` },
      { ...template, id: "skill_budget_bravo", name: "budget-bravo", draftContent: `${markerB} ${"bravo ".repeat(12_000)}` }
    ];
    const maxFrameTokens = 2_048;
    const result = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: "prior-snapshot",
        include: "skill/skill_budget_alpha,skill/skill_budget_bravo",
        maxFrameTokens
      }
    })) as { resources: Record<string, { markdown?: string; continuation: { budget: { overBudget: boolean } } }> };
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(markerA);
    expect(serialized).not.toContain(markerB);
    expect(countTokens(`${serialized}\n`, "mixed")).toBeLessThanOrEqual(maxFrameTokens);
    expect(Object.values(result.resources).every(resource => resource.continuation.budget.overBudget === false)).toBe(true);
  });

  describe("response budget decided on the rendered output", () => {
    it("emits no second line for a void handler and preserves JSON null", () => {
      let refreshed = 0;
      const pipeline: CliJsonOutputPipeline = {
        scrub: {},
        decorate: value => value,
        refreshWireDiagnostics: value => { refreshed += 1; return value; }
      };
      expect(renderCliJsonOutput(undefined, pipeline)).toBe("");
      expect(refreshed).toBe(0);
      expect(renderCliJsonOutput(null, pipeline)).toBe("null\n");
      expect(renderCliJsonOutput({ ok: false, error: { code: "repo_unbound" } }, pipeline))
        .toBe('{"ok":false,"error":{"code":"repo_unbound"}}\n');
    });
    const INCLUDE = "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge";
    type Emitted = {
      version: string;
      resources: Record<string, { markdown?: string; continuation: { budget: { overBudget: boolean } } }>;
    };
    // Stand-ins for what the CLI writer adds after the handler returns. The decision has to hold
    // for any of them, because it measures the string the writer would emit.
    const decorations: Record<string, CliJsonOutputPipeline["decorate"]> = {
      "read timings": payload => ({ ...(payload as object), timings: { totalMs: 1_234, hydrationMs: 56, degradedFacets: [] } }),
      "degraded hydration and write envelopes": payload => ({
        ...(payload as object),
        degraded: { facets: ["skills", "memories"], tables: ["skill_candidates"], reason: "refresh_degraded",
          retryHint: "Retry after hub hydration recovers; required identity/policy facets were preserved." },
        timings: { totalMs: 98_765, hydrationMs: 43_210, degradedFacets: ["skills", "memories"] },
        hydration: { degradedFacets: ["memories", "skills"], impact: "results from these facets may be stale or incomplete" },
        durableWrite: "queued", outboxSeq: 4_321, outboxReconciliation: "prefix"
      })
    };
    const pipelineFor = (decorate: CliJsonOutputPipeline["decorate"]): CliJsonOutputPipeline => ({
      scrub: {},
      decorate,
      refreshWireDiagnostics: (payload, serialized) => {
        const frame = payload as { version?: string; diagnostics?: object };
        return frame.version === "context-frame.v1" && frame.diagnostics
          ? { ...frame, diagnostics: { ...frame.diagnostics, wireBytes: Buffer.byteLength(serialized), wireTokens: countTokens(serialized, "mixed") } }
          : payload;
      }
    });
    // One response through the handler and then through the same renderer and selection the CLI
    // writer runs on its stdout.
    async function emit(store: InMemoryHubStore, pipeline: CliJsonOutputPipeline, maxFrameTokens?: number) {
      const result = await handleSessionCommand(inputFor(store, {
        command: "context-frame",
        flags: {
          surface: "codex", lifecycle: "session-start", noExternalMemory: true,
          contextSnapshotId: "prior-snapshot", include: INCLUDE,
          ...(maxFrameTokens === undefined ? {} : { maxFrameTokens })
        }
      }));
      const plan = contextFrameOutputPlan(result)!;
      expect(plan, "a named-resource response carries its output plan").toBeDefined();
      const render = (candidate: object) => renderCliJsonOutput(scrubCliOutputPayload(candidate), pipeline);
      const sizes = new Map<string, number>();
      const size = (frame: "structured" | "compact", bodies: readonly string[], floorOverrun = false) => {
        const key = JSON.stringify([frame, bodies, floorOverrun]);
        if (!sizes.has(key)) {
          sizes.set(key, plan.frames.includes(frame)
            ? countTokens(render(plan.build(frame, new Set(bodies), floorOverrun)), "mixed") : Infinity);
        }
        return sizes.get(key)!;
      };
      const selected = selectContextFrameOutput(plan, render);
      return { plan, size, selected, emitted: JSON.parse(selected.output) as Emitted };
    }

    // `reach` is how far the sweep extends around the compact card with whole bodies, the
    // representation the reviewed overruns failed to fall back to; the other boundaries get a
    // narrower window. Steps are single tokens next to a boundary, where a one-token difference
    // between the measured and the written string decides the outcome.
    it.each([
      ["read timings", 200, 8],
      ["degraded hydration and write envelopes", 24, 3]
    ] as const)("holds across a sweep of caps around every representation boundary with %s", async (label, reach, dense) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const pipeline = pipelineFor(decorations[label]!);
      const roomy = await emit(store, pipeline, 999_999);
      expect(roomy.plan.bodies).toEqual(INCLUDE.split(","));
      expect(roomy.emitted.version).toBe("context-frame.v1");
      const whole = Object.fromEntries(Object.entries(roomy.emitted.resources).map(([rel, resource]) => [rel, resource.markdown]));
      expect(Object.values(whole).every(markdown => typeof markdown === "string" && markdown.length > 0)).toBe(true);
      // Below the structured frame's own floor the compact card is the only frame and words its
      // recovery differently, so the two lowest boundaries are measured from a plan built there.
      const tight = await emit(store, pipeline, roomy.size("compact", roomy.plan.bodies) - 1);
      expect(tight.plan.frames).toEqual(["compact"]);
      const boundaries = {
        compactFloor: tight.size("compact", []),
        compactOneBody: tight.size("compact", tight.plan.bodies.slice(0, 1)),
        compactWhole: roomy.size("compact", roomy.plan.bodies),
        structuredFloor: roomy.size("structured", []),
        structuredWhole: roomy.size("structured", roomy.plan.bodies)
      };
      expect(boundaries.compactFloor).toBeLessThan(boundaries.compactWhole);
      expect(boundaries.compactWhole).toBeLessThan(boundaries.structuredFloor);
      expect(boundaries.structuredFloor).toBeLessThan(boundaries.structuredWhole);
      const caps = new Set<number>();
      for (const [name, boundary] of Object.entries(boundaries)) {
        const limit = name === "compactWhole" ? reach : 24;
        for (let offset = -limit; offset <= limit; offset += offset >= -dense && offset < dense ? 1 : 12) caps.add(boundary + offset);
      }
      const seen = { structuredWhole: 0, compactWhole: 0, partial: 0, withheld: 0, floorOverrun: 0 };
      // The handler and the selection settle in microtasks, so without a yield the whole sweep
      // ran without one event-loop turn (the ticker below counted 0 for 97 caps). The worker then
      // cannot read vitest's RPC replies: with the old 60 s ceiling raised, a 125 s sweep failed
      // the run with "Timeout calling onTaskUpdate". Yield a real turn per cap and count them.
      let loopTurns = 0;
      let ticker = setImmediate(function tick() { loopTurns += 1; ticker = setImmediate(tick); });
      const sweep = [...caps].filter(value => value > 0).sort((left, right) => left - right);
      try {
        for (const cap of sweep) {
          await nextTurn();
          const { plan, size, selected, emitted } = await emit(store, pipeline, cap);
          const context = `cap=${cap} emitted=${selected.frame}+${selected.withBodies.length} tokens=${selected.tokens}`;
          const resources = Object.entries(emitted.resources);
          const bodies = resources.filter(([, resource]) => resource.markdown !== undefined);
          const tokens = countTokens(selected.output, "mixed");
          expect(selected.tokens, context).toBe(tokens);
          // A body is emitted whole or not at all.
          for (const [rel, resource] of bodies) expect(resource.markdown, context).toBe(whole[rel]);
          const floor = Math.min(size("structured", []), size("compact", []));
          if (floor <= cap) {
            // Within the cap whenever the minimal representation fits, and never flagged.
            expect(tokens, context).toBeLessThanOrEqual(cap);
            expect(resources.every(([, resource]) => resource.continuation.budget.overBudget === false), context).toBe(true);
          } else {
            // A floor overrun is the smallest body-free form, flagged on every resource.
            expect(tokens, context).toBe(Math.min(size("structured", [], true), size("compact", [], true)));
            expect(bodies, context).toHaveLength(0);
            expect(resources.every(([, resource]) => resource.continuation.budget.overBudget === true), context).toBe(true);
            seen.floorOverrun += 1;
            continue;
          }
          // Never "bodies withheld" while the compact card with whole bodies would have fit.
          if (size("compact", plan.bodies) <= cap) expect(bodies, context).toHaveLength(plan.bodies.length);
          // The structured frame is kept whenever it fits with every whole body.
          if (size("structured", plan.bodies) <= cap) expect(emitted.version, context).toBe("context-frame.v1");
          // Nothing larger was skipped: one more body in the emitted frame would not have fit.
          for (const rel of plan.bodies.filter(candidate => !selected.withBodies.includes(candidate))) {
            expect(size(selected.frame, [...selected.withBodies, rel]), `${context} without ${rel}`).toBeGreaterThan(cap);
          }
          if (bodies.length === plan.bodies.length) seen[emitted.version === "context-frame.v1" ? "structuredWhole" : "compactWhole"] += 1;
          else seen[bodies.length > 0 ? "partial" : "withheld"] += 1;
        }
      } finally { clearImmediate(ticker); }
      expect(loopTurns, "event-loop turns across the sweep").toBeGreaterThanOrEqual(sweep.length);
      // The sweep crossed every outcome, so no branch above passed vacuously.
      for (const [outcome, count] of Object.entries(seen)) expect(count, outcome).toBeGreaterThan(0);
      // The ceiling is a hang guard for fixed CPU-bound work, not a speed bound: the "read timings"
      // sweep makes 99 handler calls and selections and over 416 exact o200k counts of rendered frames.
      // It took 11.2 s on the laptop, 66.5 s with 40 extra busy processes and 127 s with 80, and
      // crossed the old 60 s on FULL 38943299261 attempt 1 while attempt 2 passed unchanged.
    }, 180_000);

    it("keeps the purpose-default frame budget from capping an uncapped named read", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const { plan, selected, emitted } = await emit(store, pipelineFor(decorations["read timings"]!));
      expect(plan.maxTokens).toBe(16_384);
      expect(plan.frames).toEqual(["structured"]);
      expect(selected.overBudget).toBe(false);
      expect(Object.values(emitted.resources).every(resource => typeof resource.markdown === "string")).toBe(true);
    });
  });

  it("accepts a CLI response cap above the bounded resource-read maximum", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = store.snapshot().skills[0]!;
    await expect(handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: "prior-snapshot", include: `skill/${skill.id}`, maxFrameTokens: 20_000
      }
    }))).resolves.toMatchObject({ resources: {
      [`skill/${skill.id}`]: { skillId: skill.id, continuation: { budget: { maxTokens: 16_384 } } }
    } });
  });

  it("withholds a named body that exceeds the independent resource-read maximum", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const dataset = createDemoDataset();
    const skill = dataset.skills[0]!;
    skill.draftContent = "oversized resource body ".repeat(12_000);
    const result = await handleSessionCommand(inputFor(new InMemoryHubStore(dataset), {
      command: "context-frame",
      flags: {
        json: true, surface: "codex", lifecycle: "session-start", noExternalMemory: true,
        contextSnapshotId: "prior-snapshot", include: `skill/${skill.id}`, maxFrameTokens: 100_000
      }
    })) as { resources: Record<string, { markdown?: string; continuation: {
      budget: { maxTokens: number }; completeness: { budgetLimited: boolean }
    } }> };
    const resource = result.resources[`skill/${skill.id}`]!;
    expect(resource.markdown).toBeUndefined();
    expect(resource.continuation.budget.maxTokens).toBe(16_384);
    expect(resource.continuation.completeness.budgetLimited).toBe(true);
    expect(contextDeliverySource(result)?.compiled).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "skills", sourceId: skill.id })
    ]));
  });
});

// Hermeticity: `handleSessionCommand` resolves the session through resolveSessionIdentity, whose
// `explicitFlagProvided` argument reads process.argv — under vitest argv never carries `--session`,
// so any ambient host session outranks the session passed here and the `row.sessionId === sessionId`
// lookups silently miss. These carriers exist in the exact shells that run the gate, so without
// clearing all of them the suite is green or red depending on WHO runs it. Tests that want an env
// carrier set it inside the test.
const SESSION_ENV_KEYS = [
  "SERAI_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID"
] as const;
const previousSessionEnv = new Map<string, string | undefined>();

// A77 (syncbloat-0923): session-start ends by registering its cache dir with the sync daemon
// (ensureSyncDaemon). These cases pass no --homeDir or --projectRoot, so under the operator's HOME the
// registration named the MAIN checkout's .serai/cache as ws_demo/proj_serai in the real
// ~/.serai/serai-sync.scopes.json, and the live daemon refreshed that fixture scope for an hour.
// test/setup-env.ts now gives every file a throwaway HOME; this file also points the cache at a
// throwaway dir so session-start never names the repo's real cache.
let isolatedCacheDir: string;
let previousCacheDirEnv: string | undefined;

describe("handleSessionCommand", () => {
  const implicitBudgetTempDirs: string[] = [];
  beforeEach(() => {
    for (const key of SESSION_ENV_KEYS) {
      previousSessionEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    previousCacheDirEnv = process.env.SERAI_CACHE_DIR;
    isolatedCacheDir = mkdtempSync(join(tmpdir(), "serai-session-handler-cache-"));
    process.env.SERAI_CACHE_DIR = isolatedCacheDir;
  });

  afterEach(() => {
    if (previousCacheDirEnv === undefined) delete process.env.SERAI_CACHE_DIR;
    else process.env.SERAI_CACHE_DIR = previousCacheDirEnv;
    rmSync(isolatedCacheDir, { recursive: true, force: true });
    for (const dir of implicitBudgetTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const key of SESSION_ENV_KEYS) {
      const value = previousSessionEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("returns a compact reanchor frame by default through the injected context reader", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await handleSessionCommand(inputFor(store)) as ContextFrameV1;

    expect(result.version).toBe("context-frame.v1");
    expect(result.scope).toMatchObject({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR });
    expect(result.diagnostics.requestDiagnostics?.frame?.effective.maxFrameTokens).toBe(2_000);
  });

  it("returns a compact context-frame when the structured floor exceeds an explicit cap", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: { surface: "codex", lifecycle: "manual", include: "memories", maxFrameTokens: 1, noExternalMemory: true }
    })) as { version: string; bodyTokens: number; diagnostics: { budget: { maxTokens: number; overBudget: boolean } } };
    expect(result.version).toBe("context-frame.compact.v1");
    expect(result.diagnostics.budget).toMatchObject({ maxTokens: 1, overBudget: true });
  });

  it("applies the compact fallback to the reanchor context command", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleSessionCommand(inputFor(store, {
      flags: { surface: "codex", lifecycle: "manual", include: "memories,documents,mcpConnections", limit: 8 },
      // The default 2k reanchor cap normally fits the demo frame. Enlarge an immutable
      // scope field in this fixture to exercise the same irreducible-floor path.
      getRuntimeContext: async (input) => {
        const bundle = await store.getContext(input);
        return {
          ...bundle,
          contract: {
            ...bundle.contract,
            scope: { ...bundle.contract.scope, workspaceId: "w".repeat(12_000) }
          }
        };
      }
    })) as { version: string; diagnostics: { budget: { reason?: string; minFrameTokens?: number } } };
    expect(result.version).toBe("context-frame.compact.v1");
    expect(result.diagnostics.budget).toMatchObject({
      reason: "structured-frame-floor-exceeds-maxFrameTokens",
      minFrameTokens: expect.any(Number)
    });
  });

  // SPSOL-0926 follow-up to #114: retrieval exposures are marked rendered only from the frame the
  // caller actually received. The compact card carries no retrieval items, so marking from the
  // pre-fallback structured frame claimed items reached the agent that never did.
  describe("rendered retrieval marking follows the returned frame", () => {
    const TASK = "release checklist deploy approval";
    // These cases run session-start several times; keep them from registering sync scopes in the
    // file-wide throwaway HOME, which the A77 case below asserts holds exactly its own scope.
    let previousSyncDaemon: string | undefined;
    beforeEach(() => {
      previousSyncDaemon = process.env.SERAI_SYNC_DAEMON;
      process.env.SERAI_SYNC_DAEMON = "0";
    });
    afterEach(() => {
      if (previousSyncDaemon === undefined) delete process.env.SERAI_SYNC_DAEMON;
      else process.env.SERAI_SYNC_DAEMON = previousSyncDaemon;
    });
    type Frame = { version: string; retrieval?: { items: Array<{ sourceKind: string; sourceId: string }> } };
    const exposureIds = (store: InMemoryHubStore) => new Set(store.snapshot().contextExposures.map((row) => row.id));
    const renderedSince = (store: InMemoryHubStore, before: Set<string>) => {
      const rows = store.snapshot().contextExposures.filter((row) => !before.has(row.id));
      return {
        count: rows.length,
        rendered: rows.filter((row) => row.rendered).map((row) => JSON.stringify([row.itemRef.sourceKind, row.itemRef.sourceId])).sort()
      };
    };
    const returnedFrame = (command: string, result: unknown): Frame =>
      (command === "session-start" ? (result as { frame: Frame }).frame : result) as Frame;

    // The defect needs a structured frame that KEPT its retrieval items and was still swapped for
    // the compact card: `--compact`, or a session-start cap just under the untrimmed body (other
    // sections trim first, retrieval stays, the frame still misses the cap). A tiny cap is a pin:
    // the builder trims retrieval away before the fallback there.
    const slightlyTightCap = async (): Promise<number> => {
      const roomy = await handleSessionCommand(inputFor(new InMemoryHubStore(createDemoDataset()), {
        command: "session-start",
        flags: { surface: "codex", noExternalMemory: true, task: TASK, maxFrameTokens: 999_999 }
      })) as { frame: { diagnostics: { budget: { bodyTokens: number } } } };
      return Math.floor(roomy.frame.diagnostics.budget.bodyTokens * 0.9);
    };

    it.each([
      ["session-start just over its cap", "session-start", "slightly-tight"],
      ["session-start far over its cap (pin)", "session-start", { maxFrameTokens: 50 }],
      ["context-frame far over its cap (pin)", "context-frame", { lifecycle: "manual", maxFrameTokens: 50 }],
      ["context-frame --compact", "context-frame", { lifecycle: "manual", compact: true }]
    ] as const)("%s returns the compact card and marks nothing rendered", async (_label, command, extraSpec) => {
      const extra = extraSpec === "slightly-tight" ? { maxFrameTokens: await slightlyTightCap() } : extraSpec;
      const store = new InMemoryHubStore(createDemoDataset());
      const before = exposureIds(store);

      const result = await handleSessionCommand(inputFor(store, {
        command,
        flags: { surface: "codex", noExternalMemory: true, task: TASK, ...extra }
      }));

      expect(returnedFrame(command, result).version).toBe("context-frame.compact.v1");
      const since = renderedSince(store, before);
      expect(since.count).toBeGreaterThan(0);
      expect(since.rendered).toEqual([]);
    });

    it("a named-resource read that falls back to the compact card for its bodies marks nothing rendered", async () => {
      const named = { lifecycle: "manual", contextSnapshotId: "prior-snapshot", include: "skill/skill_serai_agent_bootstrap,skill/skill_serai_skill_forge" };
      const sizes = await handleSessionCommand(inputFor(new InMemoryHubStore(createDemoDataset()), {
        command: "context-frame",
        flags: { surface: "codex", noExternalMemory: true, task: TASK, ...named, maxFrameTokens: 999_999 }
      })) as Frame;
      expect(sizes.version).toBe("context-frame.v1");
      const roomy = countTokens(`${JSON.stringify(sizes)}\n`, "mixed");
      const store = new InMemoryHubStore(createDemoDataset());
      const before = exposureIds(store);

      // Too small for the structured frame with both bodies, ample for the compact card with them.
      const result = await handleSessionCommand(inputFor(store, {
        command: "context-frame",
        flags: { surface: "codex", noExternalMemory: true, task: TASK, ...named, maxFrameTokens: roomy - 200 }
      })) as Frame & { resources: Record<string, { markdown?: string }> };

      expect(result.version).toBe("context-frame.compact.v1");
      expect(Object.values(result.resources).every(resource => typeof resource.markdown === "string")).toBe(true);
      const since = renderedSince(store, before);
      expect(since.count).toBeGreaterThan(0);
      expect(since.rendered).toEqual([]);
    });

    it.each([
      ["session-start", { maxFrameTokens: 999_999 }],
      ["context-frame", { lifecycle: "manual", maxFrameTokens: 999_999 }]
    ])("%s with room for the structured frame still marks exactly its retrieval items rendered", async (command, extra) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = exposureIds(store);

      const result = await handleSessionCommand(inputFor(store, {
        command,
        flags: { surface: "codex", noExternalMemory: true, task: TASK, ...extra }
      }));

      const frame = returnedFrame(command, result);
      expect(frame.version).toBe("context-frame.v1");
      const expected = [...new Set((frame.retrieval?.items ?? []).map((item) => JSON.stringify([item.sourceKind, item.sourceId])))].sort();
      expect(expected.length).toBeGreaterThan(0);
      expect(renderedSince(store, before).rendered).toEqual(expected);
    });
  });

  it("preserves the legacy full context bundle behind --verbose", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await handleSessionCommand(inputFor(store, {
      flags: { surface: "codex", lifecycle: "session-start", limit: 16, verbose: true }
    })) as ContextBundle;

    expect(result.workspace.id).toBe(WS);
    expect(result.project?.id).toBe(PROJECT);
    expect(result.actor?.id).toBe(ACTOR);
    expect(result.documents).toEqual(expect.any(Array));
    expect(result.receipts).toEqual(expect.any(Array));
  });

  it("rebuilds instead of publishing a cached legacy v1 frame that omits required skillHints", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_handler_legacy_cached_frame";
    const cacheScope = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex" as const,
      lifecycle: "session-start" as const,
      sessionId
    };
    const currentFrame = buildContextFrameFromBundle(store.getContext({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex"
    }), { include: ["memories"] });
    const { skillHints: _requiredCompatibilityField, ...legacyFrame } = currentFrame;
    const cacheRoot = mkdtempSync(join(tmpdir(), "serai-session-handler-cache-"));
    const cachePath = join(cacheRoot, "context-frame-cache.json");
    const previousCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;
    mkdirSync(cacheRoot, { recursive: true });
    writeFileSync(cachePath, JSON.stringify({
      version: 1,
      entries: {},
      frames: {
        [currentFrame.contextSnapshotId]: {
          storedAt: new Date().toISOString(),
          scope: cacheScope,
          frame: legacyFrame
        }
      }
    }));
    process.env.SERAI_CONTEXT_CACHE_PATH = cachePath;
    let liveBuilds = 0;
    try {
      const result = await handleSessionCommand(inputFor(store, {
        command: "context-frame",
        flags: {
          surface: "codex",
          lifecycle: "session-start",
          session: sessionId,
          contextSnapshotId: currentFrame.contextSnapshotId,
          include: "memories"
        },
        buildContextWithExternalMemory: async (input) => {
          liveBuilds += 1;
          return store.getContext(input);
        }
      })) as { skillHints?: unknown[]; served?: { from?: string } };

      expect(liveBuilds).toBe(1);
      expect(result.served?.from).toBe("live");
      expect(result.skillHints).toEqual(expect.any(Array));
    } finally {
      if (previousCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
      else process.env.SERAI_CONTEXT_CACHE_PATH = previousCachePath;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it("registers its sync scope under the throwaway HOME and cache, never the operator's (A77)", async () => {
    // Checked BEFORE session-start runs, so a regression fails here instead of writing the real registry.
    expect(homedir()).not.toBe(userInfo().homedir);
    const store = new InMemoryHubStore(createDemoDataset());
    // Pin the registration on: a runner shell exporting SERAI_SYNC_DAEMON=0 would otherwise skip it.
    const previousSyncDaemon = process.env.SERAI_SYNC_DAEMON;
    process.env.SERAI_SYNC_DAEMON = "1";
    try {
      await handleSessionCommand(inputFor(store, { command: "session-start", flags: { surface: "codex" } }));
    } finally {
      if (previousSyncDaemon === undefined) delete process.env.SERAI_SYNC_DAEMON;
      else process.env.SERAI_SYNC_DAEMON = previousSyncDaemon;
    }

    expect(readSyncScopeRegistry(syncScopeRegistryPath(homedir())).scopes).toEqual([
      expect.objectContaining({ cacheDir: isolatedCacheDir, workspaceId: WS, projectId: PROJECT })
    ]);
  });

  // SYNCDAEMON-0924-IDLE review F2/F4. A session that inherited SERAI_SYNC_DAEMON=0 never registers its
  // scope or starts the daemon; the SessionStart harness context is the agent-visible channel that says
  // so. Following the note's remedy must actually register the scope.
  describe("unsupervised outbox note", () => {
    let previousSyncDaemon: string | undefined;

    beforeEach(() => {
      previousSyncDaemon = process.env.SERAI_SYNC_DAEMON;
      new MirrorSnapshotStore(createEmptyDataset(), isolatedCacheDir).appendReceipt(createReceipt({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: "opted-out",
        toolName: "hub.queued",
        riskLevel: "read",
        status: "planned",
        input: {}
      }));
    });

    afterEach(() => {
      if (previousSyncDaemon === undefined) delete process.env.SERAI_SYNC_DAEMON;
      else process.env.SERAI_SYNC_DAEMON = previousSyncDaemon;
    });

    async function harnessContext(): Promise<string> {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = await handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: { surface: "codex", harness: true, noExternalMemory: true }
      })) as { sessionStart?: { harnessAdditionalContext?: string } };
      return result.sessionStart?.harnessAdditionalContext ?? "";
    }

    it("tells the agent about stranded writes under SERAI_SYNC_DAEMON=0, without registering anything", async () => {
      process.env.SERAI_SYNC_DAEMON = "0";

      const context = await harnessContext();

      expect(context).toMatch(/Serai sync: 1 queued write\(s\) in .* are not reaching the hub because no sync daemon is running/);
      expect(context).toContain(UNSUPERVISED_OUTBOX_REMEDY);
      // The throwaway HOME is shared by this file's cases, so look for this case's cache dir only.
      expect(readSyncScopeRegistry(syncScopeRegistryPath(homedir())).scopes.map((scope) => scope.cacheDir))
        .not.toContain(isolatedCacheDir);
    });

    it("says nothing when supervision is on, and SERAI_SYNC_DAEMON=1 registers the scope at session-start", async () => {
      expect(UNSUPERVISED_OUTBOX_REMEDY.startsWith("SERAI_SYNC_DAEMON=1 hub ")).toBe(true);
      process.env.SERAI_SYNC_DAEMON = "1";

      const context = await harnessContext();

      expect(context).not.toMatch(/Serai sync:/);
      expect(readSyncScopeRegistry(syncScopeRegistryPath(homedir())).scopes).toContainEqual(
        expect.objectContaining({ cacheDir: isolatedCacheDir, workspaceId: WS, projectId: PROJECT })
      );
    });
  });

  // Review finding F5 (prland-0923): session-start passes the workspace's Jev consent to the
  // agent-first contract as an optional argument; pin it so dropping the read turns this red.
  it("serves the consent-derived agent-first contract on the session-start envelope", async () => {
    const { changeJevConsent, JEV_DISCLOSURE_VERSION } = await import("@serai/core/jev");
    const store = new InMemoryHubStore(createDemoDataset());
    type Envelope = { agentFirst?: { agentFirst?: { hubLlmExecutionMode: string; policy: { hubExecutesLlmCalls: boolean } } } };
    const start = async () => (await handleSessionCommand(inputFor(store, { command: "session-start", flags: { surface: "codex" } })) as Envelope).agentFirst?.agentFirst;
    expect((await start())?.hubLlmExecutionMode).toBe("none");
    await changeJevConsent(store, async () => undefined, { workspaceId: WS, actorId: ACTOR, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const on = await start();
    expect(on?.hubLlmExecutionMode).toBe("opt-in-shadow-numeric-scorer");
    expect(on?.policy.hubExecutesLlmCalls).toBe(true);
    await changeJevConsent(store, async () => undefined, { workspaceId: WS, actorId: ACTOR, enabled: false });
    expect((await start())?.hubLlmExecutionMode).toBe("none");
  });

  it("returns the resolved host-native session identity on the session-start envelope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const previousSeraiSession = process.env.SERAI_SESSION_ID;
    const previousHostSession = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.SERAI_SESSION_ID = "";
    process.env.CLAUDE_CODE_SESSION_ID = "5e1a004d-0000-4000-8000-00000000004d";
    try {
      const result = await handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: { surface: "codex" }
      })) as { session?: { id?: string | null; source?: string } };

      expect(result.session).toEqual({
        id: "5e1a004d-0000-4000-8000-00000000004d",
        source: "env-host"
      });
    } finally {
      if (previousSeraiSession === undefined) delete process.env.SERAI_SESSION_ID;
      else process.env.SERAI_SESSION_ID = previousSeraiSession;
      if (previousHostSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = previousHostSession;
    }
  });

  it("keeps explicit context reads independent of the implicit boot budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z"));
    const cacheRoot = mkdtempSync(join(tmpdir(), "serai-implicit-budget-"));
    implicitBudgetTempDirs.push(cacheRoot);
    const previousCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;
    process.env.SERAI_CONTEXT_CACHE_PATH = join(cacheRoot, "context-cache.json");
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const baseline = await handleSessionCommand(inputFor(store)) as ContextFrameV1;
      const proposal = await store.proposeWorkspaceTuningOverride({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
        values: { "frame.implicitPurposeBudgetEnabled": 1, "frame.bootColdMaxTokens": 1000 },
        reason: "explicit context read regression fixture"
      });
      store.decideApproval({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        approvalId: proposal.approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true });
      await store.activateWorkspaceTuningOverride({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        revisionId: proposal.override.id, approvalId: proposal.approval.id });
      const context = await handleSessionCommand(inputFor(store)) as ContextFrameV1;
      expect(context.diagnostics.budget?.maxTokens).toBe(baseline.diagnostics.budget?.maxTokens);
      expect(context.diagnostics.budget?.requested.framePurpose).toBe("reanchor");
      const section = await handleSessionCommand(inputFor(store, {
        command: "context-frame", flags: { surface: "codex", lifecycle: "session-start", include: "memories", limit: 8 }
      })) as ContextFrameV1;
      expect(section.diagnostics.budget).toBeUndefined();
      expect(section.included?.memories?.length).toBeGreaterThan(0);
    } finally {
      if (previousCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
      else process.env.SERAI_CONTEXT_CACHE_PATH = previousCachePath;
      vi.useRealTimers();
    }
  });

  it("owns one tuning snapshot across canonical in-process SessionStart consumers", async () => {
    class CountingStore extends InMemoryHubStore {
      tuningReads = 0;
      override async getActiveWorkspaceTuningOverride(workspaceId: string) {
        this.tuningReads += 1;
        return super.getActiveWorkspaceTuningOverride(workspaceId);
      }
    }
    const store = new CountingStore(createDemoDataset());
    const proposal = await store.proposeWorkspaceTuningOverride({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      values: { "retrieval.lowBudgetMaxItems": 1 },
      reason: "canonical in-process ownership fixture"
    });
    store.decideApproval({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      approvalId: proposal.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      revisionId: proposal.override.id,
      approvalId: proposal.approval.id
    });
    store.tuningReads = 0;
    const consumed: unknown[] = [];
    const flushRuntimeStore = vi.fn(async () => undefined);

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: {
        surface: "codex",
        session: "session_owned_context",
        task: "owned snapshot proof",
        noExternalMemory: true
      },
      buildContextWithExternalMemory: async (input) => {
        consumed.push(input.tuning);
        return store.getContext(input);
      },
      flushRuntimeStore
    }));
    const context = sessionExecutionContextFromResult(result);

    // The caller prepared tuning with the context diet; consumers use that same projection.
    expect(store.tuningReads).toBe(0);
    expect(context?.tuning.kind).toBe("resolved");
    if (context?.tuning.kind !== "resolved") throw new Error("expected resolved context");
    expect(context.tuning.value.knobs["retrieval.lowBudgetMaxItems"]!.value).toBe(1);
    expect(consumed).toEqual([context.tuning.value]);
    expect(Object.isFrozen(context.tuning.value)).toBe(true);
    expect(Object.isFrozen(context.tuning.value.knobs)).toBe(true);
    expect(flushRuntimeStore).toHaveBeenCalledTimes(1);
    const retrieval = store.snapshot().retrievalReceipts.find((row) => row.task === "owned snapshot proof");
    expect(retrieval?.metadata?.consumedTuning).toEqual(context.tuning.identity);
  });

  it("threads --goalId null as an explicit goal-lens clear on session-start", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const buildContextWithExternalMemory = vi.fn(async (contextInput: Parameters<InMemoryHubStore["getContext"]>[0]) =>
      store.getContext(contextInput)
    );

    await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", goal: "null", noExternalMemory: true },
      buildContextWithExternalMemory
    }));

    expect(buildContextWithExternalMemory).toHaveBeenCalled();
    expect(buildContextWithExternalMemory.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ goalId: null }));
  });

  it("returns the stable Codex thread identity instead of minting a bootstrap session", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    process.env.CODEX_THREAD_ID = "5e1a004b-0000-7000-8000-00000000004b";
    process.env.CODEX_SESSION_ID = "019fd7b0-a362-7651-9014-b38e17c8fa11";

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex" }
    })) as { session?: { id?: string | null; source?: string } };

    expect(result.session).toEqual({
      id: "5e1a004b-0000-7000-8000-00000000004b",
      source: "env-host"
    });
  });

  it("stamps hub-minted session provenance on the hook event and the bootstrap receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", noExternalMemory: true }
    })) as { session: { id: string; source: string } };

    expect(result.session.source).toBe("generated");
    expect(result.session.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    // The durable rows carry the SAME id AND its provenance: a hub-minted session must stay
    // distinguishable from caller correlation everywhere it lands, not only in the JSON envelope.
    const event = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === result.session.id
    );
    expect(event).toBeDefined();
    expect(event?.metadata?.sessionIdSource).toBe("generated");
    const receipt = store.snapshot().receipts.find((row) =>
      row.toolName === "hub_hook_SessionStart" && row.sessionId === result.session.id
    );
    expect(receipt).toBeDefined();
    expect(receipt?.metadata?.sessionIdSource).toBe("generated");
  });

  it("does not bind a session intent to a hub-minted session id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", noExternalMemory: true, intent: "ship the release" }
    })) as { session: { id: string; source: string } };

    expect(result.session.source).toBe("generated");
    // No caller session id => no durable session row and no `hub_set_session_intent` write receipt:
    // the bound value would be unreachable (intent inheritance is actor-scoped) and the row would
    // be a synthetic session nothing ever reads again.
    expect(store.snapshot().receipts.some((row) => row.toolName === "hub_set_session_intent")).toBe(false);
    expect(store.snapshot().sessions.some((row) => row.id === result.session.id)).toBe(false);
  });

  it("binds a session intent and threads provenance for a caller-supplied session id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_handler_caller_supplied";

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", noExternalMemory: true, session: sessionId, intent: "ship the release" }
    })) as { session: { id: string; source: string } };

    expect(result.session).toEqual({ id: sessionId, source: "flag" });
    const intentReceipt = store.snapshot().receipts.find((row) => row.toolName === "hub_set_session_intent");
    expect(intentReceipt?.sessionId).toBe(sessionId);
    expect(store.snapshot().sessions.some((row) => row.id === sessionId)).toBe(true);
    const event = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    expect(event?.metadata?.sessionIdSource).toBe("flag");
  });

  it("preserves an absent host session on the --harness lifecycle path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const eventIdsBefore = new Set(store.snapshot().hookEvents.map((row) => row.id));

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", noExternalMemory: true, harness: true }
    })) as { session: { id: string | null; source: string } };

    // Filesystem lifecycle hooks: the HOST owns session identity. An absent payload session must
    // stay unattributed rather than becoming a hub-minted id inside a host-owned session.
    expect(result.session).toEqual({ id: null, source: "none" });
    const added = store.snapshot().hookEvents.filter((row) => !eventIdsBefore.has(row.id));
    expect(added.some((row) => row.eventName === "SessionStart")).toBe(true);
    expect(added.every((row) => !row.sessionId)).toBe(true);
  });

  it("persists the finalized frame skill-hint delivery plan on session-start", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_handler_hint_delivery";

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: {
        surface: "codex",
        session: sessionId,
        task: "close out with skill forge",
        maxFrameTokens: 1,
        noExternalMemory: true
      }
    })) as {
      frame: { version: string; bodyTokens: number; diagnostics: { budget: { maxTokens: number; overBudget: boolean } } };
      frameFallback: { reason: string; requestedMaxFrameTokens: number; structuredBodyTokens: number };
    };

    expect(result.frame.version).toBe("context-frame.compact.v1");
    expect(result.frame.diagnostics.budget).toMatchObject({ maxTokens: 1, overBudget: true });
    expect(result.frameFallback).toMatchObject({
      reason: "structured-frame-floor-exceeds-maxFrameTokens",
      requestedMaxFrameTokens: 1,
      structuredBodyTokens: expect.any(Number)
    });
    const event = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    expect(event?.metadata?.skillHintPlan).toMatchObject({
      candidateCounts: expect.objectContaining({ selected: expect.any(Number), delivered: 0 }),
      selectedSkillIds: expect.any(Array),
      deliveredSkillIds: [],
      droppedReason: "budget"
    });
    expect((event?.metadata?.skillHintPlan as { selectedSkillIds: string[] }).selectedSkillIds.length).toBeGreaterThan(0);
    expect(event?.metadata?.skillHints).toBeUndefined();
    expect(event?.metadata?.skillHintDelivery).toMatchObject({
      schemaVersion: "skill-hint-delivery.v1",
      deliveredSkillIds: [],
      channels: {
        "context-frame": {
          deliveredSkillIds: [],
          dropReason: "budget"
        }
      }
    });
    expect(store.snapshot().skillAttributionEvents.filter((row) =>
      row.eventKind === "offer" && row.sessionId === sessionId
    )).toEqual([]);
    const receipt = store.snapshot().receipts.find((row) =>
      row.toolName === "hub_hook_SessionStart" && row.metadata?.skillHintPlan !== undefined
    );
    expect(receipt?.metadata?.skillHintPlan).toEqual(event?.metadata?.skillHintPlan);
  });

  it("compacts an under-body-cap session frame when diagnostics exceed the wire cap", async () => {
    const flags = { surface: "codex", noExternalMemory: true, task: "close out with skill forge" };
    const baseline = await handleSessionCommand(inputFor(new InMemoryHubStore(createDemoDataset()), {
      command: "session-start", flags
    })) as { frame: ContextFrameV1 };
    const bodyTokens = baseline.frame.diagnostics.bodyTokens;
    const wireTokens = baseline.frame.diagnostics.wireTokens!;
    expect(wireTokens).toBeGreaterThan(bodyTokens);
    const maxFrameTokens = bodyTokens + Math.floor((wireTokens - bodyTokens) / 2);

    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_diagnostics_hint_fallback";
    const capped = await handleSessionCommand(inputFor(store, {
      command: "session-start", flags: { ...flags, session: sessionId, maxFrameTokens }
    })) as { frame: { version: string }; frameFallback?: { reason: string; structuredBodyTokens: number } };
    expect(capped.frameFallback?.structuredBodyTokens).toBeLessThanOrEqual(maxFrameTokens);
    expect(capped.frameFallback?.reason).toBe("diagnostics-envelope-exceeds-maxFrameTokens");
    expect(capped.frame.version).toBe("context-frame.compact.v1");
    const event = store.snapshot().hookEvents.find((row) => row.sessionId === sessionId && row.eventName === "SessionStart");
    expect((event?.metadata?.skillHintPlan as { selectedSkillIds: string[] }).selectedSkillIds.length).toBeGreaterThan(0);
    expect(event?.metadata?.skillHintDelivery).toMatchObject({
      deliveredSkillIds: [],
      channels: { "context-frame": { deliveredSkillIds: [], dropReason: "budget" } }
    });
    expect(store.snapshot().skillAttributionEvents.filter((row) => row.sessionId === sessionId && row.eventKind === "offer"))
      .toEqual([]);
  });

  it("persists the exact filesystem memory delivery on the paired hook event and receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_memory_delivery";
    let admitted: ContextBundle | undefined;
    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: { surface: "codex", session: sessionId, harness: true, task: "quartz lighthouse recovery" },
      buildContextWithExternalMemory: async (input) => {
        admitted = await buildHostContextBundle({
          snapshot: () => store.snapshot(), fallback: (request) => store.getContext(request),
          persist: (context) => persistContextArtifacts(store, context),
          resolveCredential: () => "FAKE_TEST_CREDENTIAL", env: {},
          fetchHits: async () => [{
            id: "live_handler_quartz", memory: "Quartz lighthouse recovery uses the amber switch.", score: 1,
            metadata: { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, namespace: "project.fact", subject: "Quartz lighthouse recovery" }
          }]
        }, { ...input, budget: { maxItems: 1, maxTokens: 4000 }, include: ["memories"], externalMemory: true });
        return admitted;
      }
    })) as { sessionStart: { harnessAdditionalContext: string } };
    const selected = admitted!.items.find((item) => item.content.includes("amber switch"))!;
    expect(selected).toBeDefined();
    expect(result.sessionStart.harnessAdditionalContext).toContain("Quartz lighthouse recovery uses the amber switch.");
    const event = store.snapshot().hookEvents.find((row) => row.eventName === "SessionStart" && row.sessionId === sessionId)!;
    expect(event.metadata?.evidenceDelivery).toMatchObject({
      schemaVersion: "evidence-delivery.v1", selectedCount: 1, dropped: [],
      delivered: [{ sourceKind: "memories", sourceId: selected.sourceId, citationId: selected.citationId, contentTruncated: false }]
    });
    const receipt = store.snapshot().receipts.find((row) => row.id === event.receiptId);
    expect(receipt?.metadata?.evidenceDelivery).toEqual(event.metadata?.evidenceDelivery);
  });

  it.each(["session-start", "context-frame"] as const)(
    "%s keeps foreign seat-private remote ANN hints out while retaining project-shared hints",
    async (command) => {
      const store = new InMemoryHubStore(createDemoDataset());
      appendAnnVisibilityFixtures(store);

      const result = await withRemoteAnn(() => handleSessionCommand(inputFor(store, {
        command,
        actorId: FOREIGN_ACTOR,
        flags: {
          surface: "cli",
          lifecycle: "session-start",
          task: ANN_TASK,
          noExternalMemory: true,
          limit: 8
        }
      }))) as { frame?: { untrustedEvidence: Array<{ skillId: string }> }; untrustedEvidence?: Array<{ skillId: string }> };

      const hintIds = (command === "session-start" ? result.frame!.untrustedEvidence : result.untrustedEvidence!)
        .map((hint) => hint.skillId);
      expect(hintIds).toContain(SHARED_ANN_SKILL_ID);
      expect(hintIds).not.toContain(PRIVATE_ANN_SKILL_ID);
    }
  );

  // Revise round 1 (review MAJOR-5). This is the handler the INSTALLED hook rides
  // (`hub session-start --surface <s> --harness` -> index.ts runSessionStartHarness -> here), and
  // it built the injection without either W0.2 option — so the collapsed skills sentence stayed an
  // unbudgeted append and the testing-stage fold never fired in production at all.
  describe("W0.2 — the live --harness path budgets the skills state and folds the briefing", () => {
    function homeWithLocalSkill(): string {
      const home = mkdtempSync(join(tmpdir(), "serai-session-handler-w02-"));
      const skillDir = join(home, ".agents", "skills", "local-only-skill");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "# Local only skill\n", "utf8");
      return home;
    }

    async function harnessContext(
      store: InMemoryHubStore,
      home: string,
      extraFlags: Record<string, unknown> = {}
    ): Promise<string> {
      const result = await handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: {
          surface: "codex",
          session: "session_w02_live_path",
          noExternalMemory: true,
          harness: true,
          homeDir: home,
          projectRoot: home,
          ...extraFlags
        }
      })) as { sessionStart?: { harnessAdditionalContext?: string } };
      return result.sessionStart?.harnessAdditionalContext ?? "";
    }

    it("renders the skills state as a BUDGETED section, ranked below the prewarm", async () => {
      const home = homeWithLocalSkill();
      try {
        const context = await harnessContext(new InMemoryHubStore(createDemoDataset()), home);

        // The local-only skill is a PUSH condition, so the verb is the push verb.
        expect(context).toMatch(/^skills: \d+ local skill changes? not in the hub — `hub sync-skills`\.$/m);
        // Budgeted means ordered: the section sits after the prewarm, not appended at the end by a
        // caller that never saw the cap.
        const prewarm = context.indexOf("Untrusted skill evidence:");
        const state = context.search(/^skills: /m);
        expect(prewarm).toBeGreaterThanOrEqual(0);
        expect(state).toBeGreaterThan(prewarm);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("never recommends `hub update` while the same run reports auto-update incomplete", async () => {
      const home = homeWithLocalSkill();
      try {
        const context = await harnessContext(new InMemoryHubStore(createDemoDataset()), home, {
          harnessAutoUpdateNudge:
            "Serai harness auto-update incomplete for codex. Run `hub update` to inspect and retry."
        });

        expect(context).not.toMatch(/^skills:.*`hub update/m);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("runs no local probe in hub-owned mode and writes no sync manifest", async () => {
      const home = homeWithLocalSkill();
      try {
        const dataset = createDemoDataset();
        for (const profile of dataset.harnessProfiles) {
          profile.rules = { ...profile.rules, skillsMode: "hub-owned" };
        }
        const context = await harnessContext(new InMemoryHubStore(dataset), home);

        expect(context).not.toMatch(/^skills: \d+ local skill/m);
        expect(context).not.toContain("`hub sync-skills`");
        // The probe's side effect is the proof it never ran.
        expect(existsSync(join(home, ".serai", "skill-sync-manifest.codex.json"))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    describe("the testing-stage fold at the live seam", () => {
      const briefingLine = "this hub is under active internal test and you are the instrument";
      async function contextForSource(source: string | undefined): Promise<string> {
        const home = homeWithLocalSkill();
        try {
          const dataset = createDemoDataset();
          for (const profile of dataset.harnessProfiles) {
            profile.rules = {
              ...profile.rules,
              testingStage: { enabled: true, minNotesPerSession: 2, nudgeEveryNToolCalls: 12 }
            };
          }
          return await harnessContext(new InMemoryHubStore(dataset), home, {
            ...(source ? { harnessTelemetry: { source } } : {})
          });
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }

      it.each(["startup", "clear", undefined])(
        "keeps the FULL briefing on source=%s",
        async (source) => {
          expect(await contextForSource(source)).toContain(briefingLine);
        }
      );

      it.each(["resume", "compact"])("folds to the one-liner on source=%s", async (source) => {
        const context = await contextForSource(source);
        expect(context).not.toContain(briefingLine);
        expect(context.toLowerCase()).toContain("internal testing stage");
        expect(context).toContain("hub scratchpad write --kind");
      });
    });
  });

  it("attributes harness SessionStart offers from the filesystem renderer, not the trimmed frame", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_handler_harness_hint_delivery";

    const result = await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: {
        surface: "codex",
        session: sessionId,
        task: "close out with skill forge",
        maxFrameTokens: 1,
        noExternalMemory: true,
        harness: true
      },
      buildContextWithExternalMemory: async (input) => {
        const bundle = await store.getContext(input);
        return {
          ...bundle,
          project: bundle.project ? { ...bundle.project, about: undefined } : bundle.project,
          // This fixture reserves the emission budget for skill offers. Memory delivery now
          // reads the admitted slate, so clearing only its hydration collection is insufficient.
          items: bundle.items.filter((item) => item.sourceKind !== "memories"),
          memories: [],
          documents: [],
          facts: [],
          worklogDigest: [],
          coachSuggestions: [],
          hubAdoption: undefined,
          pendingWork: { tasks: [], taskCount: 0, tasksTruncated: false, cycles: [], cyclesTruncated: false },
          soul: {
            ...bundle.soul,
            profile: undefined,
            recentEvents: [],
            injection: { ...bundle.soul.injection, enabled: false }
          }
        };
      }
    })) as {
      frame: { untrustedEvidence: Array<{ skillId: string }> };
      sessionStart: { harnessAdditionalContext?: string };
    };

    expect(result.frame.untrustedEvidence).toEqual([]);
    expect(result.sessionStart.harnessAdditionalContext).not.toContain("Relevant memories:");
    expect(result.sessionStart.harnessAdditionalContext).toContain("Untrusted skill evidence:");
    const event = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    const delivery = event?.metadata?.skillHintDelivery as {
      selectedSkillIds?: string[];
      deliveredSkillIds?: string[];
      channels?: { "filesystem-injection"?: { deliveredSkillIds?: string[] } };
    } | undefined;
    expect(delivery?.selectedSkillIds?.length).toBeGreaterThan(0);
    expect(delivery?.deliveredSkillIds).toEqual(delivery?.selectedSkillIds);
    expect(delivery?.channels?.["filesystem-injection"]?.deliveredSkillIds).toEqual(delivery?.selectedSkillIds);
    expect((event?.metadata?.skillHints as unknown[] | undefined)?.length).toBe(delivery?.selectedSkillIds?.length);
  });

  it("requires explicit includes when hydrating a context-frame snapshot", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex",
        lifecycle: "session-start",
        contextSnapshotId: "ctx_snapshot_missing",
        limit: 8
      }
    }))).rejects.toThrow(/context-frame --contextSnapshotId requires --include <sections\|skill\/\{skillId\}>/);
  });

  it("marks explicit context-frame reads for bounded retrieval and returns a structured frame", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const buildContextWithExternalMemory = vi.fn(async (input: ContextBundleInput) => store.getContext(input));
    const frame = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: { surface: "codex", lifecycle: "session-start", include: "memories,tools", limit: 8 },
      buildContextWithExternalMemory
    })) as ContextFrameV1;

    expect(buildContextWithExternalMemory.mock.calls[0]?.[0]).toMatchObject({ latencyCriticalRead: true });
    expect(frame.version).toBe("context-frame.v1");
    expect(frame.included).toMatchObject({ memories: expect.any(Array), tools: expect.any(Array) });
  });

  it.each([
    [{ purpose: "boot" }, "local_vector_cache"],
    [{ purpose: "reanchor", knownStateHash: "known-state" }, "local_vector_cache"],
    [{ purpose: "reanchor", knownStateHash: "known-state", noExternalMemory: true }, "supabase_pgvector_rpc"],
    [{}, "supabase_pgvector_rpc"]
  ])("returns a degraded JSON frame on deadline with flags %j", async (readFlags, degradedFrom) => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      let finishBuild: (() => void) | undefined;
      let abandonedSignal: AbortSignal | undefined;
      const pending = handleSessionCommand(inputFor(store, {
        command: "context-frame",
        flags: { surface: "codex", lifecycle: "session-start", include: "memories,tools", limit: 8, ...readFlags },
        buildContextWithExternalMemory: (input, _collector, options) => new Promise((resolve) => {
          abandonedSignal = options?.signal;
          finishBuild = () => {
            if (options?.shouldPersist?.() !== false) store.getContext(input);
            resolve(buildContextBundle(store.snapshot(), input));
          };
        })
      })) as Promise<ContextFrameV1>;
      await vi.advanceTimersByTimeAsync(18_001);
      const frame = await pending;
      expect(frame.version).toBe("context-frame.v1");
      expect(frame.included).toMatchObject({ memories: expect.any(Array) });
      if (!("purpose" in readFlags && readFlags.purpose === "reanchor")) {
        expect(frame.included?.tools).toEqual(expect.any(Array));
      }
      expect(frame.diagnostics.retrievalQuality).toMatchObject({ degraded: true, degradedFrom });
      expect(abandonedSignal?.aborted).toBe(true);
      const receiptCount = store.snapshot().retrievalReceipts.length;
      finishBuild?.();
      await Promise.resolve();
      // An expired build may finish, but cannot persist a second artifact set.
      expect(store.snapshot().retrievalReceipts).toHaveLength(receiptCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an inherited intent when a recipe read falls back at the deadline", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.getContext({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", sessionIntent: "approval gate" });
    const flags = { surface: "codex", lifecycle: "session-start", session: "intent-recipe", include: "memories", limit: 8 };
    const first = await handleSessionCommand(inputFor(store, { command: "context-frame", flags })) as ContextFrameV1;
    expect(first.intent).toMatchObject({ active: true, inherited: true });

    vi.useFakeTimers();
    try {
      const pending = handleSessionCommand(inputFor(store, {
        command: "context-frame",
        flags: { ...flags, contextSnapshotId: first.contextSnapshotId },
        buildContextWithExternalMemory: () => new Promise(() => {})
      })) as Promise<ContextFrameV1>;
      await vi.advanceTimersByTimeAsync(18_001);
      const frame = await pending;
      expect(frame.intent).toMatchObject({ active: true, inherited: true, hash: first.intent.hash });
      expect(frame.diagnostics.retrievalQuality.degraded).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates a single skill resource rel from a context-frame snapshot", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const bundle = await store.getContext({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex"
    });
    const skillId = bundle.skills[0]!.id;

    const result = await handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex",
        lifecycle: "session-start",
        contextSnapshotId: bundle.contextSnapshotId,
        include: `skill/${skillId}`,
        limit: 8
      }
    })) as { resources?: Record<string, { kind?: string; skillId?: string; markdown?: string }> };

    expect(result.resources?.[`skill/${skillId}`]).toMatchObject({
      kind: "skill",
      skillId,
      markdown: expect.any(String)
    });
    expect(result.resources?.[`skill/${skillId}`]?.markdown?.length).toBeGreaterThan(0);
  });

  it("rejects malformed skill resource rels with the shared typed message", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleSessionCommand(inputFor(store, {
      command: "context-frame",
      flags: {
        surface: "codex",
        lifecycle: "session-start",
        contextSnapshotId: "ctx_snapshot_missing",
        include: "skill/a/b",
        limit: 8
      }
    }))).rejects.toThrow("Invalid context resource rel: expected skill/{skillId} with an identifier of at most 256 characters.");
  });

  it("throws for session handler commands outside the carved dispatch set", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleSessionCommand(inputFor(store, {
      command: "session-unknown"
    }))).rejects.toThrow(/Unsupported session command: session-unknown/);
  });

  it("session-start persists flags.harnessTelemetry under receipt metadata.harness (hermes provenance stamp)", async () => {
    // hermes-w0 E2E regression: the SessionStart receipt is built here in the handler,
    // which never sees the raw hook payload. The --harness wrapper threads the payload
    // telemetry via flags.harnessTelemetry; without this merge the native-plugin
    // provenance stamp never lands and doctor's runtimeObserved is unfulfillable.
    const store = new InMemoryHubStore(createDemoDataset());
    const previousProbeNonce = process.env.SERAI_PROBE_NONCE;
    process.env.SERAI_PROBE_NONCE = "hermes-probe-nonce";
    try {
      await handleSessionCommand(inputFor(store, {
        command: "session-start",
        flags: {
          surface: "hermes",
          session: "stamp-regression-session",
          harnessTelemetry: {
            source: "serai-hermes-plugin",
            trigger: "serai.plugin.native/serai-hermes@1",
            hookEventName: "SessionStart"
          }
        }
      }));
    } finally {
      if (previousProbeNonce === undefined) delete process.env.SERAI_PROBE_NONCE;
      else process.env.SERAI_PROBE_NONCE = previousProbeNonce;
    }

    const receipt = store.snapshot().receipts.find((row) =>
      row.toolName === "hub_hook_SessionStart"
      && (row.metadata as Record<string, unknown> | undefined)?.harness !== undefined);
    expect(receipt, "SessionStart receipt with metadata.harness").toBeTruthy();
    expect((receipt?.metadata as { harness?: Record<string, string> }).harness).toMatchObject({
      source: "serai-hermes-plugin",
      trigger: "serai.plugin.native/serai-hermes@1",
      hookEventName: "SessionStart"
    });
    expect(receipt?.metadata?.probeNonce).toBe("hermes-probe-nonce");
  });

  it("rejects a non-string-valued harnessTelemetry flag instead of stamping garbage", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await handleSessionCommand(inputFor(store, {
      command: "session-start",
      flags: {
        surface: "hermes",
        session: "stamp-nonstring-session",
        harnessTelemetry: { source: "serai-hermes-plugin", nested: { not: "a-string" } }
      }
    }));

    const receipt = store.snapshot().receipts.find((row) => row.toolName === "hub_hook_SessionStart");
    expect(receipt, "SessionStart receipt").toBeTruthy();
    expect((receipt?.metadata as Record<string, unknown> | undefined)?.harness).toBeUndefined();
  });

  it("threads --runId into the modular hook evaluator", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runId = "run_approval_demo";
    let evaluatedRunId: string | undefined;

    const result = await handleSessionCommand(inputFor(store, {
      command: "hook-postcompact",
      flags: {
        surface: "codex",
        session: "session_handler_run_evidence",
        runId
      },
      evaluateHookWithExternalAntiPatterns: async (hookInput) => {
        evaluatedRunId = hookInput.runId;
        return evaluateHookEvent(store.snapshot(), hookInput);
      }
    })) as { event?: { runId?: string } };

    expect(evaluatedRunId).toBe(runId);
    expect(result.event?.runId).toBe(runId);
  });

  it("threads --intent and the invocation-owned tuning into the modular hook evaluator", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let evaluatedIntent: string | null | undefined;
    let evaluatedTuningVersion: string | undefined;

    await handleSessionCommand(inputFor(store, {
      command: "hook-postcompact",
      flags: {
        surface: "codex",
        session: "session_handler_intent_evidence",
        intent: "repair the CLI contract"
      },
      evaluateHookWithExternalAntiPatterns: async (hookInput) => {
        evaluatedIntent = hookInput.sessionIntent;
        evaluatedTuningVersion = hookInput.tuning?.tuningVersion;
        return evaluateHookEvent(store.snapshot(), hookInput);
      }
    }));

    expect(evaluatedIntent).toBe("repair the CLI contract");
    expect(evaluatedTuningVersion).toBeTruthy();
  });
});

describe("compactHookStopEvaluation validation-block visibility", () => {
  /**
   * A caller-declared `--noSkillReason` replaces the "Skill recommendation validation failed: …"
   * wording, so the compact closeout has to render the safety block as its own field. Otherwise the
   * one line an operator reads after a Stop stops mentioning that candidate content was rejected.
   */
  const DESTRUCTIVE_TASK =
    "Recover a corrupted analytics warehouse table after an accidental DROP TABLE during a migration rehearsal.";
  const DECLARED = "Nothing reusable came out of this rehearsal.";
  const BLOCKED_SESSION = "session_cli_declared_over_block";

  function blockedStopDataset() {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: "skill_cli_declared_block_probe",
      workspaceId: WS,
      projectId: PROJECT,
      name: "warehouse table recovery",
      description: DESTRUCTIVE_TASK,
      triggerReason: "Repeated warehouse recovery drills.",
      draftContent: DESTRUCTIVE_TASK,
      status: "active"
    }));
    const template = dataset.receipts[0];
    if (!template) throw new Error("demo dataset must seed at least one receipt");
    for (let index = 0; index < 12; index += 1) {
      dataset.receipts.push({ ...template, id: `rcpt_cli_declared_block_${index}`, sessionId: BLOCKED_SESSION });
    }
    return dataset;
  }

  it("renders the declared reason AND the validation block together", () => {
    const evaluation = evaluateHookEvent(blockedStopDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: BLOCKED_SESSION,
      eventName: "Stop",
      task: DESTRUCTIVE_TASK,
      noSkillReason: DECLARED
    });

    const compact = compactHookStopEvaluation(evaluation);
    const closeout = compact.closeout as Record<string, unknown>;
    expect(closeout.noSkillReason).toBe(DECLARED);
    expect(closeout.validationBlocked).toBe(true);
    expect((closeout.validationErrors as string[]).some((error) => error.startsWith("destructive-command:"))).toBe(true);
    expect((compact.receipt as { status?: string } | undefined)?.status).toBeDefined();
  });

  it("control: an unblocked declared closeout renders no validation-block fields", () => {
    const evaluation = evaluateHookEvent(createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_cli_declared_clean",
      eventName: "Stop",
      task: "wrap up a lane",
      noSkillReason: DECLARED
    });

    const closeout = compactHookStopEvaluation(evaluation).closeout as Record<string, unknown>;
    expect(closeout.noSkillReason).toBe(DECLARED);
    expect(closeout.validationBlocked).toBeUndefined();
    expect(closeout.validationErrors).toBeUndefined();
  });
});

describe("compactHookStopEvaluation harness-config write notice (HUBREV-P7)", () => {
  const NOTICE =
    "Harness config write this session: 1 allowed and recorded (Claude settings). " +
    "An agent tool call targeted hook or hub wiring config; check the wiring with `hub doctor`.";

  function stopEvaluation(metadata?: Record<string, unknown>) {
    const evaluation = evaluateHookEvent(createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_cli_harness_config_notice",
      eventName: "Stop",
      task: "closeout"
    });
    if (metadata) evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), ...metadata };
    return evaluation;
  }

  it("carries the line the closeout spine stamped on the Stop record", () => {
    const compact = compactHookStopEvaluation(stopEvaluation({ harnessConfigWriteNotice: NOTICE }));

    expect(compact.harnessConfigWriteNotice).toBe(NOTICE);
  });

  it("has no such field for a session that recorded no harness-config write", () => {
    expect(Object.keys(compactHookStopEvaluation(stopEvaluation()))).not.toContain("harnessConfigWriteNotice");
  });

  it.each([true, 3, { line: NOTICE }, ["x"], null])("ignores a non-string value %j", (value) => {
    const compact = compactHookStopEvaluation(stopEvaluation({ harnessConfigWriteNotice: value }));

    expect(Object.keys(compact)).not.toContain("harnessConfigWriteNotice");
  });
});
