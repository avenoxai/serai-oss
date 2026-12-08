import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as bench from "@serai/bench";
import type { L2TaskSpec } from "@serai/bench";
import {
  createDemoDataset,
  DEFAULT_TUNING,
  hydrationSectionsForCliCommand,
  InMemoryHubStore
} from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildL2FrameSeedManifest,
  buildL2FrameTaskQuery,
  compileL2FrameForTask,
  computeL2FrameStageMetrics,
  createCliL2CellBootstrapper,
  runL2CellsAfterSeedVerification,
  runL2FrameReport,
  type L2FrameReportRunnerInput
} from "../src/bench/l2-frame-report.js";
import {
  appendSeededHubRecordsToCapsuleWithItems,
  formatL2BootstrapPromptCapsuleDiagnostics,
  renderL2BootstrapPromptCapsule,
  validateL2BootstrapPromptCapsule,
  L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING,
  type L2DeliveredCapsuleItem
} from "../src/bench/l2-prompt-capsule.js";
import { commands } from "../src/cli-help.js";
import {
  handleBenchCommand,
  type BenchCommandInput
} from "../src/handlers/bench.js";

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const cliIndexSource = readFileSync(resolve(import.meta.dirname, "../src/index.ts"), "utf8");
const benchHandlerSource = readFileSync(resolve(import.meta.dirname, "../src/handlers/bench.ts"), "utf8");
const frameReportSource = readFileSync(resolve(import.meta.dirname, "../src/bench/l2-frame-report.ts"), "utf8");

function benchInput(overrides: Partial<BenchCommandInput>): BenchCommandInput {
  return {
    command: "bench-l2:frame-report",
    flags: { surface: "codex" },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    argv: [],
    flushRuntimeStore: async () => {},
    requireActorForCommand: (actorId) => actorId,
    l2Defaults: {
      reps: 1,
      concurrency: 1,
      agent: {
        model: "gpt-6-astra",
        reasoningEffort: "high"
      }
    },
    ...overrides
  };
}

function frameTask(input: {
  taskId: string;
  family?: L2TaskSpec["family"];
  marker?: string;
  documentPath?: string;
  documentDecoy?: boolean;
  factSlug?: string;
  factDecoy?: boolean;
}): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: input.taskId,
    title: input.taskId,
    family: input.family ?? "needle-retrieval",
    stratum: "quality",
    parity: "workdir",
    prompt: `Resolve ${input.taskId} from the seeded Hub context.`,
    timeoutMinutes: 1,
    markers: input.marker ? [input.marker] : [],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "test",
      createdAt: "2026-07-24T00:00:00.000Z"
    },
    expected: {
      summary: "test",
      checkerModule: "./check.js"
    },
    hubSeed: {
      documents: input.documentPath ? [{
        path: input.documentPath,
        title: input.documentPath,
        content: `document for ${input.taskId}`,
        ...(input.documentDecoy ? { decoy: true } : {})
      }] : [],
      facts: input.factSlug ? [{
        slug: input.factSlug,
        statement: `fact ${input.marker ?? input.factSlug}`,
        ...(input.factDecoy ? { decoy: true } : {})
      }] : []
    }
  } as L2TaskSpec;
}

describe("bench-l2 frame-report registration and dispatch", () => {
  it("registers both command spellings, dispatch cases, flags, and a bounded hydration diet", () => {
    // W-41-9: these names used to be registered by an import-time `commands.push(...)` in index.ts,
    // which made them invisible to the static reference generator. The registration must now come
    // from the canonical `commands` literal in cli-help.ts, not from a module side effect.
    expect(cliIndexSource).not.toContain("commands.push(");
    for (const verb of ["bench-l2-frame-report", "bench-l2:frame-report", "bench-stage-candidate"]) {
      expect(commands, `${verb} must be registered in the cli-help.ts literal`).toContain(verb);
    }
    expect(cliIndexSource).toContain('case "bench-l2:frame-report":');
    expect(cliIndexSource).toContain('case "bench-l2-frame-report":');
    expect(cliIndexSource).toContain("arm: Flags.string");
    expect(cliIndexSource).toContain("out: Flags.string");
    expect(hydrationSectionsForCliCommand("bench-l2:frame-report")).toEqual([
      "kernel",
      "governance",
      "workspace"
    ]);
    expect(hydrationSectionsForCliCommand("bench-l2-frame-report")).toEqual([
      "kernel",
      "governance",
      "workspace"
    ]);
  });

  it("thin-dispatches the default v10 incumbent invocation to the frame-report runner", async () => {
    const runner = vi.fn(async (_input: L2FrameReportRunnerInput) => ({ ok: true }));
    const result = await handleBenchCommand(benchInput({
      runL2FrameReportFn: runner as unknown as typeof runL2FrameReport
    }));

    expect(result).toEqual({ ok: true });
    expect(runner).toHaveBeenCalledOnce();
    expect(runner.mock.calls[0]?.[0]).toMatchObject({
      arm: "hub-incumbent",
      surface: "codex",
      batteryDir: resolve(workspaceRoot, "packages", "bench", "battery", "v10"),
      cliEntry: resolve(workspaceRoot, "apps", "cli", "src", "index.ts")
    });
  });

  it("uses the same normalized 400-character task query as real cells", () => {
    const query = buildL2FrameTaskQuery({
      prompt: `  alpha\n\tbeta ${"z".repeat(500)}  `
    });

    expect(query.startsWith("hub-bench L2 cell: alpha beta ")).toBe(true);
    expect(query).toHaveLength(400);
    expect(query).not.toMatch(/\s{2,}/);
  });
});

describe("bench-l2 frame-report metrics", () => {
  it("classifies own documents and both cross-task and manifest-declared decoys", () => {
    const ownTask = frameTask({
      taskId: "l2-own",
      documentPath: "own.md",
      factSlug: "own-decoy",
      factDecoy: true
    });
    const otherTask = frameTask({
      taskId: "l2-other",
      documentPath: "other.md"
    });
    const manifest = buildL2FrameSeedManifest(
      [ownTask, otherTask],
      [
        { id: "doc-own", source_uri: "bench-l2://l2-own/own.md", metadata: { taskId: "l2-own" } },
        { id: "doc-other", source_uri: "bench-l2://l2-other/other.md", metadata: { taskId: "l2-other" } }
      ]
    );
    const items: L2DeliveredCapsuleItem[] = [
      {
        rank: 1,
        origin: "frame",
        sourceKind: "docs",
        sourceId: "chunk-own",
        title: "own.md#1",
        score: 0.9,
        metadata: { documentId: "doc-own" }
      },
      {
        rank: 2,
        origin: "frame",
        sourceKind: "docs",
        sourceId: "chunk-other",
        title: "other.md#1",
        score: 0.8,
        metadata: { documentId: "doc-other" }
      },
      {
        rank: 3,
        origin: "seed",
        sourceKind: "memories",
        sourceId: "own-decoy",
        title: "own-decoy",
        score: null,
        metadata: {
          taskId: "l2-own",
          seedKind: "fact",
          seedKey: "own-decoy",
          decoy: true
        }
      }
    ];

    const metrics = computeL2FrameStageMetrics({
      taskId: ownTask.taskId,
      items,
      manifest
    });

    expect(metrics).toMatchObject({
      slots: 3,
      ownDocHitAt5: true,
      ownDocHitAtSlots: true,
      bestOwnDocRank: 1,
      decoySlots: 2,
      decoyShare: 2 / 3
    });
    expect(metrics.items.map((item) => ({
      rank: item.rank,
      ownDocument: item.ownDocument,
      decoy: item.decoy,
      seededTaskId: item.seededTaskId
    }))).toEqual([
      { rank: 1, ownDocument: true, decoy: false, seededTaskId: "l2-own" },
      { rank: 2, ownDocument: false, decoy: true, seededTaskId: "l2-other" },
      { rank: 3, ownDocument: false, decoy: true, seededTaskId: "l2-own" }
    ]);
  });

  it("keeps raw and delivered metrics separate when seed append evicts the rank-12 own document", () => {
    const marker = "frame-marker-evict";
    const ownTask = frameTask({
      taskId: "l2-evicted",
      marker,
      documentPath: "own.md",
      factSlug: "marker-fact"
    });
    const manifest = buildL2FrameSeedManifest(
      [ownTask],
      [{ id: "doc-own", source_uri: "bench-l2://l2-evicted/own.md", metadata: { taskId: "l2-evicted" } }]
    );
    const frameItems = Array.from({ length: 12 }, (_unused, index) => ({
      sourceKind: index === 11 ? "docs" : "memories",
      sourceId: index === 11 ? "chunk-own" : `filler-${index + 1}`,
      title: index === 11 ? "own.md#1" : `filler-${index + 1}`,
      score: 1 - index / 100,
      metadata: index === 11 ? { documentId: "doc-own" } : {}
    }));
    const payload = JSON.stringify({
      frame: {
        scope: {
          workspaceId: "ws",
          projectId: "project",
          actorId: "actor",
          surface: "codex"
        },
        untrustedEvidence: [],
        retrieval: {
          items: frameItems.map((item, index) => ({
            ...item,
            content: `ranked filler ${index + 1}`
          }))
        }
      }
    });
    const rendered = renderL2BootstrapPromptCapsule(payload);
    const delivery = appendSeededHubRecordsToCapsuleWithItems(
      rendered,
      ownTask,
      frameItems,
      undefined
    );
    const rawMetrics = computeL2FrameStageMetrics({
      taskId: ownTask.taskId,
      items: frameItems.map((item, index) => ({
        ...item,
        rank: index + 1,
        origin: "frame" as const
      })),
      manifest
    });
    const deliveredMetrics = computeL2FrameStageMetrics({
      taskId: ownTask.taskId,
      items: delivery.items,
      manifest
    });

    expect(delivery).toMatchObject({
      retainedFrameItems: 11,
      droppedFrameItems: 1,
      appendedSeedItems: 1
    });
    expect(rawMetrics).toMatchObject({
      ownDocHitAt5: false,
      ownDocHitAtSlots: true,
      bestOwnDocRank: 12
    });
    expect(deliveredMetrics).toMatchObject({
      ownDocHitAt5: false,
      ownDocHitAtSlots: false,
      bestOwnDocRank: null
    });
    expect(delivery.capsule.promptPrefix).toContain(marker);
    expect(delivery.capsule.promptPrefix).not.toContain("own.md#1");
  });
});

describe("bench-l2 frame-report seed gate", () => {
  it("aborts on a mismatch before any frame compile runs", async () => {
    const compile = vi.fn(async () => "compiled");
    const task = frameTask({ taskId: "l2-seed-mismatch", documentPath: "truth.md" });

    await expect(runL2CellsAfterSeedVerification({
      workspaceId: "bench-workspace",
      tasks: [task],
      verify: async () => new Map([[task.taskId, ["document:truth.md:stale"]]]),
      run: compile
    })).rejects.toThrow(
      /bench-l2 run aborted before agent spend: 1 task\(s\).*Re-run bench-l2 seed/
    );
    expect(compile).not.toHaveBeenCalled();
  });
});

describe("bench-l2 cell bootstrapper delivery attribution (W-37-9b)", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
  });

  function cellWorkdir(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-l2-bootstrap-"));
    cleanup.push(dir);
    return dir;
  }

  function sessionStartPayload(input: {
    items: Array<{ sourceKind: string; sourceId: string; title: string; content: string; metadata?: Record<string, unknown> }>;
  }): string {
    return JSON.stringify({
      frame: {
        scope: {
          workspaceId: "ws-bench",
          projectId: "proj-cell",
          actorId: "actor-bench",
          surface: "codex"
        },
        untrustedEvidence: [],
        retrieval: { items: input.items }
      }
    });
  }

  async function runBootstrapper(input: {
    task: L2TaskSpec;
    payload: string;
    seedDelivery?: "shipping" | "oracle-diagnostic";
  }) {
    const workdir = cellWorkdir();
    const bootstrapper = createCliL2CellBootstrapper({
      repoRoot: workspaceRoot,
      cliEntry: resolve(workspaceRoot, "apps", "cli", "src", "index.ts"),
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      sessionStart: async () => input.payload
    });
    return await bootstrapper({
      assignment: {
        cellId: "run1:l2-attribution:hub-incumbent:r0",
        taskId: input.task.taskId,
        arm: "hub-incumbent",
        rep: 0,
        projectId: "proj-cell"
      },
      task: input.task,
      workspaceId: "ws-bench",
      projectId: "proj-cell",
      actorId: "actor-bench",
      surface: "codex",
      homeDir: cellWorkdir(),
      runSpec: {
        prompt: "task prompt",
        workdir,
        timeoutMs: 60_000,
        env: {},
        model: "gpt-6-astra",
        reasoningEffort: "high"
      },
      startedAt: "2026-09-16T00:00:00.000Z",
      seedDelivery: input.seedDelivery ?? "shipping",
      // These cases pin the W-37-9 seed-delivery lanes on the runner-capsule layout; the
      // shipping renderer has its own suites (bench-l2-shipping-render/-parity).
      capsuleRenderer: "runner-capsule"
    });
  }

  const marker = "attribution-marker-91af";
  const missedTask = frameTask({
    taskId: "l2-attribution",
    marker,
    documentPath: "own.md",
    factSlug: "own-fact"
  });

  it("reports the raw-frame miss and the runner-supplied append it already computed", async () => {
    const bootstrap = await runBootstrapper({
      task: missedTask,
      seedDelivery: "oracle-diagnostic",
      payload: sessionStartPayload({
        items: [
          { sourceKind: "memories", sourceId: "other-1", title: "neighbour-1", content: "unrelated neighbour context" },
          { sourceKind: "memories", sourceId: "other-2", title: "neighbour-2", content: "another unrelated row" }
        ]
      })
    });

    // Retrieval never surfaced the task's own document, so the oracle lane appended
    // the runner's own copies. That is exactly the number a certifying report must
    // see instead of a silently repaired capsule.
    expect(bootstrap.seedDelivery).toMatchObject({
      retainedFrameItems: 2,
      droppedFrameItems: 0,
      appendedSeedItems: 2,
      seededMarkerHits: 1,
      seededMarkerTotal: 1
    });
    expect(bootstrap.seedDelivery?.raw).toMatchObject({
      slots: 2,
      ownDocHitAt5: false,
      ownDocHitAtSlots: false,
      bestOwnDocRank: null
    });
    expect(bootstrap.seedDelivery?.delivered.slots).toBe(4);
    expect(bootstrap.promptPrefix).toContain(marker);
  });

  it("carries no capsule items array onto the cell outcome, only the stage summary", async () => {
    const bootstrap = await runBootstrapper({
      task: missedTask,
      seedDelivery: "oracle-diagnostic",
      payload: sessionStartPayload({
        items: [{ sourceKind: "memories", sourceId: "other-1", title: "neighbour-1", content: "unrelated neighbour context" }]
      })
    });

    // The per-cell outcome is persisted for every cell in a battery; the full item
    // list belongs to the frame report, not to the durable outcome row.
    expect(bootstrap.seedDelivery?.raw).not.toHaveProperty("items");
    expect(bootstrap.seedDelivery?.delivered).not.toHaveProperty("items");
    expect(Object.keys(bootstrap.seedDelivery!.raw).sort()).toEqual([
      "bestOwnDocRank",
      "decoyShare",
      "decoySlots",
      "ownDocHitAt5",
      "ownDocHitAtSlots",
      "slots"
    ]);
  });
});

describe("bench-l2 seed delivery modes (W-37-9a)", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
  });

  function modeWorkdir(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-l2-mode-"));
    cleanup.push(dir);
    return dir;
  }

  const marker = "seed-delivery-marker-4d17";

  /** Seeds exist in the store; the session-start frame simply never returns them. */
  const missedTask = frameTask({
    taskId: "l2-missed",
    marker,
    documentPath: "own.md",
    factSlug: "own-fact"
  });

  function payloadWithItems(count: number): string {
    return JSON.stringify({
      frame: {
        scope: {
          workspaceId: "ws-bench",
          projectId: "proj-cell",
          actorId: "actor-bench",
          surface: "codex"
        },
        untrustedEvidence: [],
        retrieval: {
          items: Array.from({ length: count }, (_unused, index) => ({
            sourceKind: "memories",
            sourceId: `neighbour-${index + 1}`,
            title: `neighbour-${index + 1}`,
            content: `unrelated neighbouring-project context row ${index + 1}`
          }))
        }
      }
    });
  }

  async function compile(input: {
    payload: string;
    seedDelivery: "shipping" | "oracle-diagnostic";
    task?: L2TaskSpec;
  }) {
    const task = input.task ?? missedTask;
    return await compileL2FrameForTask({
      repoRoot: workspaceRoot,
      cliEntry: resolve(workspaceRoot, "apps", "cli", "src", "index.ts"),
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      resolvedArmTuning: { tuning: DEFAULT_TUNING },
      assignment: { cellId: "run1:l2-missed:hub-incumbent:r0", arm: "hub-incumbent" },
      workspaceId: "ws-bench",
      projectId: "proj-cell",
      actorId: "actor-bench",
      surface: "codex",
      homeDir: modeWorkdir(),
      task,
      runSpec: {
        prompt: "task prompt",
        workdir: modeWorkdir(),
        timeoutMs: 60_000,
        env: {},
        model: "gpt-6-astra",
        reasoningEffort: "high"
      },
      manifest: buildL2FrameSeedManifest([task]),
      seedDelivery: input.seedDelivery,
      capsuleRenderer: "runner-capsule",
      sessionStart: async () => input.payload
    });
  }

  it("delivers the frame capsule unchanged in shipping mode when the task's own seeds never surface", async () => {
    const payload = payloadWithItems(3);
    const compiled = await compile({ payload, seedDelivery: "shipping" });

    // The agent reads exactly what retrieval returned: no marker, no runner-supplied
    // section, byte-identical to the rendered frame.
    expect(compiled.deliveredCapsule).toEqual(renderL2BootstrapPromptCapsule(payload));
    expect(compiled.deliveredCapsule.promptPrefix).not.toContain(marker);
    expect(compiled.deliveredCapsule.promptPrefix).not.toContain("Seeded Hub Records");
    expect(compiled.diagnostics.delivery).toEqual({
      mode: "shipping",
      renderer: "runner-capsule",
      model: "session-start-argv",
      retainedFrameItems: 3,
      droppedFrameItems: 0,
      appendedSeedItems: 0
    });
    // The miss is a recorded outcome, not an exception.
    expect(compiled.diagnostics.capsule.seededMarkerHits).toBe(0);
    expect(compiled.diagnostics.capsule.seededMarkerTotal).toBe(1);
    expect(compiled.diagnostics.capsule.seedDelivery).toBe("shipping");
    expect(compiled.deliveredMetrics.ownDocHitAtSlots).toBe(false);
    expect(compiled.deliveredMetrics.markerDelivery).toMatchObject({ seededHits: 0, seededTotal: 1, seededRate: 0 });
  });

  it("records a total retrieval miss in shipping mode instead of failing the cell", async () => {
    const payload = payloadWithItems(0);
    const compiled = await compile({ payload, seedDelivery: "shipping" });

    // Zero rendered context AND hubSeed entries used to be a hard integrity error,
    // which turned a context-starved hub arm into an infra failure instead of a
    // measurement. Under shipping delivery it is the measurement.
    expect(compiled.diagnostics.capsule.contextItems).toBe(0);
    expect(compiled.diagnostics.capsule.seedEntries).toBeGreaterThan(0);
    expect(compiled.diagnostics.capsule.seededMarkerHits).toBe(0);
    expect(compiled.diagnostics.delivery.appendedSeedItems).toBe(0);
    expect(compiled.rawMetrics.ownDocHitAtSlots).toBe(false);
    expect(compiled.deliveredMetrics.ownDocHitAtSlots).toBe(false);
  });

  it("keeps oracle-diagnostic mode byte-identical to the legacy seeded append, eviction included", async () => {
    const payload = payloadWithItems(12);
    const compiled = await compile({ payload, seedDelivery: "oracle-diagnostic" });

    const legacy = appendSeededHubRecordsToCapsuleWithItems(
      renderL2BootstrapPromptCapsule(payload),
      missedTask,
      [],
      DEFAULT_TUNING
    );
    expect(compiled.deliveredCapsule).toEqual(legacy.capsule);
    expect(compiled.deliveredCapsule.promptPrefix).toContain(marker);
    expect(compiled.diagnostics.delivery).toEqual({
      mode: "oracle-diagnostic",
      renderer: "runner-capsule",
      model: "session-start-argv",
      retainedFrameItems: 11,
      droppedFrameItems: 1,
      appendedSeedItems: 1
    });
    expect(compiled.diagnostics.capsule.seededMarkerHits).toBe(1);
  });

  it("keeps failing the cell closed in BOTH modes on a delivery-independent integrity fault", async () => {
    // Dropping the seed rescue must not turn the capsule gate off: a capsule
    // compiled against the wrong scope is still an infra fault in either lane.
    const wrongScopePayload = JSON.stringify({
      frame: {
        scope: {
          workspaceId: "ws-somebody-else",
          projectId: "proj-cell",
          actorId: "actor-bench",
          surface: "codex"
        },
        untrustedEvidence: [],
        retrieval: { items: [] }
      }
    });

    await expect(compile({ payload: wrongScopePayload, seedDelivery: "shipping" }))
      .rejects.toThrow(/capsule failed integrity checks:.*scope workspaceId mismatch: expected ws-bench, got ws-somebody-else/);
    await expect(compile({ payload: wrongScopePayload, seedDelivery: "oracle-diagnostic" }))
      .rejects.toThrow(/capsule failed integrity checks:.*scope workspaceId mismatch: expected ws-bench, got ws-somebody-else/);
  });

  it.each(["shipping", "oracle-diagnostic"] as const)("carries abstention and degradation onto the cell outcome (%s)", async (seedDelivery) => {
    const degraded = seedDelivery === "shipping";
    const parsed = JSON.parse(payloadWithItems(3));
    const execution = { arm: "lexical", degraded, ...(degraded ? { degradedFrom: "hybrid", reason: "provider unavailable" } : {}) };
    parsed.frame.state = { retrievalSummary: { execution } };
    parsed.frame.retrieval = { ...parsed.frame.retrieval, abstention: "No relevant workspace context found for this task." };
    const payload = JSON.stringify(parsed);
    const bootstrapper = createCliL2CellBootstrapper({
      repoRoot: workspaceRoot,
      cliEntry: resolve(workspaceRoot, "apps", "cli", "src", "index.ts"),
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      sessionStart: async () => payload
    });
    const bootstrap = await bootstrapper({
      assignment: {
        cellId: "run1:l2-missed:hub-incumbent:r0",
        taskId: missedTask.taskId,
        arm: "hub-incumbent",
        rep: 0,
        projectId: "proj-cell"
      },
      task: missedTask,
      workspaceId: "ws-bench",
      projectId: "proj-cell",
      actorId: "actor-bench",
      surface: "codex",
      homeDir: modeWorkdir(),
      runSpec: {
        prompt: "task prompt",
        workdir: modeWorkdir(),
        timeoutMs: 60_000,
        env: {},
        model: "gpt-6-astra",
        reasoningEffort: "high"
      },
      startedAt: "2026-09-16T00:00:00.000Z",
      seedDelivery,
      capsuleRenderer: "runner-capsule"
    });

    expect(bootstrap.seedDelivery?.execution).toEqual(execution);
    const oracle = seedDelivery === "oracle-diagnostic";
    expect(bootstrap.seedDelivery?.mode).toBe(seedDelivery);
    expect(bootstrap.seedDelivery?.presentationFields).toEqual(["abstention"]);
    expect(bootstrap.seedDelivery?.presentationIntact).toBe(true);
    expect(bootstrap.seedDelivery?.seedsAppendedAfterAbstention).toBe(oracle);
    expect(bootstrap.seedDelivery?.appendedSeedItems).toBe(oracle ? 2 : 0);
    expect(bootstrap.seedDelivery?.retainedFrameItems).toBe(3);
    expect(bootstrap.seedDelivery?.raw.slots).toBe(3);
    expect(bootstrap.seedDelivery?.delivered.slots).toBe(oracle ? 5 : 3);
    expect(bootstrap.seedDelivery?.droppedFrameItems).toBe(0);
    expect(bootstrap.seedDelivery?.delivered.ownDocHitAtSlots).toBe(oracle);
    expect(bootstrap.seedDelivery?.raw.ownDocHitAtSlots).toBe(false);
    expect(bootstrap.promptPrefix?.includes(marker)).toBe(oracle);
  });

  it("passes shipping delivery to the cell runner through the certifying handler", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z"));
    const stop = new Error("fixture runner reached; no adapter executed");
    const runner = vi.spyOn(bench, "runL2Cells").mockRejectedValue(stop);
    const runId = `delivery-contract-${modeWorkdir().split("/").pop()}`;
    try {
      await expect(handleBenchCommand(benchInput({
        command: "bench-l2:run",
        flags: {
          live: true, battery: resolve(workspaceRoot, "packages/bench/battery/v10"),
          arms: "off", reps: 1, seed: 1, concurrency: 1, adapter: "codex", surface: "codex", runId
        }
      }))).rejects.toBe(stop);
      expect(runner).toHaveBeenCalledTimes(1);
      // HUBREV-P1: the certifying run pins BOTH delivery axes, not only the seed lane.
      expect(runner.mock.calls[0]?.[0]).toMatchObject({ runId, seedDelivery: "shipping", capsuleRenderer: "shipping", arms: ["hub-off"] });
      // F8: each invocation gets its own fresh scratch home, still recognizable as a bench home.
      const homeDir = runner.mock.calls[0]?.[0].scope?.homeDir ?? "";
      expect(homeDir.split("/").pop()).toMatch(new RegExp(`^serai-bench-home-${runId}-[A-Za-z0-9]{6}$`));
      expect(runner.mock.calls[0]?.[0].tasks.length).toBeGreaterThan(0);
      expect(frameReportSource).toMatch(/seedDelivery:\s*"oracle-diagnostic"/);
    } finally {
      runner.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("L2 capsule integrity gates by delivery mode (W-37-9a)", () => {
  const seededMarker = "gate-marker-08bc";
  const task = {
    markers: [seededMarker],
    hubSeed: { memories: [{ slug: "own-memory", content: `own memory containing ${seededMarker}` }] }
  };
  const scope = {
    workspaceId: "ws-bench",
    projectId: "proj-cell",
    actorId: "actor-bench",
    surface: "codex"
  };

  function framePayload(items: Array<{ sourceKind: string; title: string; content: string }>): string {
    return JSON.stringify({
      frame: {
        scope,
        untrustedEvidence: [],
        retrieval: { items }
      }
    });
  }

  it("keeps the missing-seeded-marker error for the oracle lane, including by default", () => {
    const payload = framePayload([{ sourceKind: "memories", title: "neighbour", content: "unrelated row" }]);
    const capsule = renderL2BootstrapPromptCapsule(payload);

    const explicit = validateL2BootstrapPromptCapsule(payload, capsule, task, scope, { seedDelivery: "oracle-diagnostic" });
    const legacyDefault = validateL2BootstrapPromptCapsule(payload, capsule, task, scope);

    expect(explicit.ok).toBe(false);
    expect(explicit.errors).toContain(`capsule missing seeded markers: ${seededMarker}`);
    expect(legacyDefault.errors).toEqual(explicit.errors);
    expect(explicit.diagnostics.seedDelivery).toBe("oracle-diagnostic");
  });

  it("records the missing seeded marker as an outcome in shipping mode", () => {
    const payload = framePayload([{ sourceKind: "memories", title: "neighbour", content: "unrelated row" }]);
    const capsule = renderL2BootstrapPromptCapsule(payload);

    const validation = validateL2BootstrapPromptCapsule(payload, capsule, task, scope, { seedDelivery: "shipping" });

    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.diagnostics).toMatchObject({
      seedDelivery: "shipping",
      seededMarkerHits: 0,
      seededMarkerTotal: 1,
      contextItems: 1
    });
  });

  it("records a context-starved hub arm as an outcome in shipping mode and an error in the oracle lane", () => {
    const payload = framePayload([]);
    const capsule = renderL2BootstrapPromptCapsule(payload);

    const shipping = validateL2BootstrapPromptCapsule(payload, capsule, task, scope, { seedDelivery: "shipping" });
    const oracle = validateL2BootstrapPromptCapsule(payload, capsule, task, scope, { seedDelivery: "oracle-diagnostic" });

    expect(shipping.ok).toBe(true);
    expect(shipping.diagnostics).toMatchObject({ contextItems: 0, skillHints: 0, seedEntries: 1 });
    expect(oracle.errors.join("\n")).toContain("capsule delivered no rendered context or skill hints");
  });

  it("still enforces every delivery-independent gate in shipping mode", () => {
    const payload = framePayload([{ sourceKind: "memories", title: "neighbour", content: "unrelated row" }]);
    const capsule = renderL2BootstrapPromptCapsule(payload);

    const overBudget = validateL2BootstrapPromptCapsule(
      payload,
      { ...capsule, estimatedTokens: L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING + 1 },
      task,
      scope,
      { seedDelivery: "shipping" }
    );
    const wrongScope = validateL2BootstrapPromptCapsule(
      payload,
      capsule,
      task,
      { ...scope, workspaceId: "ws-other" },
      { seedDelivery: "shipping" }
    );
    const notRunnerOwned = validateL2BootstrapPromptCapsule(
      payload,
      { promptPrefix: "bare prompt", estimatedTokens: 4 },
      task,
      scope,
      { seedDelivery: "shipping" }
    );

    expect(overBudget.errors.join("\n")).toContain("exceeds ceiling");
    expect(wrongScope.errors.join("\n")).toContain("scope workspaceId mismatch: expected ws-other, got ws-bench");
    expect(notRunnerOwned.errors.join("\n")).toContain("capsule missing runner-owned heading");
  });

  it("reports the delivery lane in the formatted diagnostics evidence line", () => {
    const payload = framePayload([{ sourceKind: "memories", title: "neighbour", content: "unrelated row" }]);
    const capsule = renderL2BootstrapPromptCapsule(payload);
    const validation = validateL2BootstrapPromptCapsule(payload, capsule, task, scope, { seedDelivery: "shipping" });

    expect(formatL2BootstrapPromptCapsuleDiagnostics(validation)).toContain("seedDelivery=shipping");
    expect(formatL2BootstrapPromptCapsuleDiagnostics(validation)).toContain("seededMarkerHits=0/1");
  });
});
