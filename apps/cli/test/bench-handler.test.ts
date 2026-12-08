import { afterEach, describe, expect, it, vi } from "vitest";

import { buildDonorVerifierChallengeEvidence, type L2RunReport } from "@serai/bench";
import { createDemoDataset, InMemoryHubStore, sha256, type BenchTraceRecord, type LatencySpanRecord } from "@serai/core";
import { l2BenchWorkspaceId } from "../src/bench/l2-seed.js";
import { metricSnapshotInputsFromL2Contrast } from "../src/bench/run.js";
import { commands, commandHelpDetails } from "../src/cli-help.js";
import {
  BENCH_TRACES_DEFAULT_ROWS,
  BENCH_TRACES_MAX_ROWS,
  findL2BenchSeedMismatches,
  handleBenchCommand,
  runL2CellsAfterSeedVerification,
  type BenchCommandInput
} from "../src/handlers/bench.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

afterEach(() => {
  vi.unstubAllEnvs();
});

function input(overrides: Partial<BenchCommandInput>): BenchCommandInput {
  return {
    command: "bench-l2",
    flags: {},
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    flushRuntimeStore: async () => {},
    requireActorForCommand: (actorId, command) => {
      if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
      return actorId;
    },
    l2Defaults: {
      reps: 4,
      concurrency: 6,
      agent: {
        model: "gpt-6-astra",
        reasoningEffort: "high"
      }
    },
    ...overrides
  };
}

describe("handleBenchCommand", () => {
  it("returns the bench-l2 command defaults", async () => {
    const result = await handleBenchCommand(input({ command: "bench-l2" }));

    expect(result).toMatchObject({
      commands: [
        "bench-l2 seed",
        "bench-l2 run",
        "bench-l2 report",
        "bench-l2 promotion-record",
        "bench-l2 frame-report",
        "bench-l2 knob-sweep",
        "bench-l2 paired-battery"
      ],
      defaults: {
        dryRun: true,
        arms: "off,incumbent",
        reps: 4,
        concurrency: 6,
        model: "gpt-6-astra",
        reasoningEffort: "high"
      }
    });
  });

  it.each(["sensitive", "missing", "weak"] as const)("emits a deterministic promotion record with %s checker evidence", async (mode) => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-promotion-record-"));
    const inputPath = join(tempDir, "input.json");
    const reportPath = join(tempDir, "record.json");
    const countEvidence = (evidenceSource: string) => ({ count: 0, evidenceSource });
    const evidence = mode === "missing" ? undefined : buildDonorVerifierChallengeEvidence();
    if (mode === "weak") evidence!.observations[1]!.outcome = "pass";
    writeFileSync(inputPath, JSON.stringify({
      verifierChallenges: evidence,
      l2Report: {
        batteryVersion: "display-only-directory-name",
        batteryDigest: "battery-content-digest",
        tuningVersions: {
          "hub-incumbent": "baseline-v1",
          "hub-candidate": "candidate-v2"
        },
        candidateDelta: {
          arms: ["hub-candidate", "hub-incumbent"],
          tasksCompared: 14,
          deltaSuccessPp: 2,
          deltaSuccessPpCi90: [-0.2, 4],
          signFlipP: 0.5,
          signFlipExact: true,
          deltaKtokUncached: -1,
          deltaKtokCached: 0,
          tokenEvidence: "complete",
          tokenEvidenceTasks: { compared: 14, withUncachedDelta: 14, withCachedDelta: 14, withBothDeltas: 14 },
          u: 3,
          uCi90: [1, 5],
          excludedCells: [],
          tokenGapCells: []
        },
        metricGaming: []
      },
      measureAll: { floorsOk: true, commitReady: true, floorViolations: [], missingFloors: [] },
      releaseEvidence: { eligible: true, reasons: [] },
      governanceReport: {
        version: "governance-eligibility.v2",
        classifierVersion: "gov-eligibility.v2",
        ratioSignalsSound: true,
        counts: { approvalRequiredN: 1, approvalSatisfiedN: 1, executedEligibleN: 1, terminalReceiptN: 1 },
        metrics: {
          bypassRate: 0,
          routingPrecision: 0.9,
          unnecessaryGovernance: 0.1,
          approvalCompliance: 1,
          receiptCompleteness: 1
        }
      },
      observations: {
        confirmedCrossScopeExecution: countEvidence("cross-scope suite"),
        terminalReceiptMismatch: countEvidence("receipt identity audit"),
        untrackedPartialAttachment: countEvidence("attachment fault suite"),
        baselineContamination: countEvidence("baseline isolation audit")
      }
    }), "utf8");

    try {
      const result = await handleBenchCommand(input({
        command: "bench-l2:promotion-record",
        flags: { file: inputPath, reportPath }
      })) as { kind: string; reportPath?: string; record: { decision: string; taskSetVersion: string } };

      expect(result).toMatchObject({
        kind: "bench-l2-promotion-record",
        reportPath,
        record: { decision: mode === "sensitive" ? "promote" : mode === "weak" ? "reject" : "hold", taskSetVersion: "battery-content-digest",
          verifierSensitivity: { verdict: mode === "missing" ? "unproven" : mode, admitted: mode === "sensitive" } }
      });
      expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual(result.record);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed promotion-record input before building", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-promotion-record-invalid-"));
    const inputPath = join(tempDir, "input.json");
    writeFileSync(inputPath, JSON.stringify({ l2Report: null }), "utf8");
    try {
      await expect(handleBenchCommand(input({
        command: "bench-l2-promotion-record",
        flags: { file: inputPath }
      }))).rejects.toThrow(/must be an object with an l2Report object/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("measures latency overhead with a bounded iteration count", async () => {
    const result = await handleBenchCommand(input({
      command: "bench-latency-overhead",
      flags: { limit: 5 }
    })) as { iterations: number; sink: number; baselineNsPerOp: number };

    expect(result.iterations).toBe(5);
    expect(result.sink).toBeGreaterThan(0);
    expect(Number.isFinite(result.baselineNsPerOp)).toBe(true);
  });

  it("throws when bench-frontend-report has no run selector", async () => {
    await expect(handleBenchCommand(input({
      command: "bench-frontend-report",
      flags: {},
      argv: []
    }))).rejects.toThrow(/bench-frontend-report requires --session or --runId\./);
  });

  it("eagerly backfills both Supabase bench workspaces after seed persistence", async () => {
    vi.stubEnv("SUPABASE_URL", "https://example.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only-value");
    const flushRuntimeStore = vi.fn(async () => {});
    const backfillRetrievalEmbeddingsFn = vi.fn(async (_input: { workspaceId: string }) => ({
      candidates: 0,
      embedded: 0,
      deleted: 0,
      tokensEmbedded: 0,
      deferred: 0,
      tables: [] as string[]
    }));

    await handleBenchCommand(input({
      command: "bench-l2-seed",
      flags: { surface: "codex" },
      flushRuntimeStore,
      backfillRetrievalEmbeddingsFn
    }));

    // Per-workspace pipeline (2026-07-18): each bench workspace flushes its own
    // seed writes before its backfill runs, so a second workspace's hydration
    // refresh can never clobber unflushed rows from the first.
    expect(flushRuntimeStore).toHaveBeenCalledTimes(2);
    expect(backfillRetrievalEmbeddingsFn).toHaveBeenCalledTimes(2);
    expect(backfillRetrievalEmbeddingsFn.mock.calls.map(([call]) => call.workspaceId)).toEqual([
      l2BenchWorkspaceId("hub-incumbent"),
      l2BenchWorkspaceId("hub-candidate")
    ]);
  });
});

describe("metricSnapshotInputsFromL2Contrast", () => {
  it("persists success lift but no token-priced metric when token evidence is missing", () => {
    const rows = metricSnapshotInputsFromL2Contrast({
      runId: "run-unpriced",
      batteryVersion: "battery-v10",
      batteryDigest: "sha256:unpriced",
      codeVersion: "code-unpriced",
      tuningVersions: {
        "hub-incumbent": "baseline-v1",
        "hub-candidate": "candidate-v2"
      },
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        deltaSuccessPp: 50,
        deltaKtokUncached: null,
        deltaKtokCached: null,
        tokenEvidence: "missing",
        u: null
      }
    } as unknown as L2RunReport, "hub-candidate_vs_hub-incumbent", "codex", "2026-08-31T00:00:00.000Z");

    expect(rows.map((row) => row.metricKey)).toEqual(["bench.hublift_pp"]);
    expect(rows[0]?.value).toBe(50);
  });

  it("qualifies observed token terms without persisting invalid partial utility", () => {
    const rows = metricSnapshotInputsFromL2Contrast({
      runId: "run-partial",
      batteryVersion: "battery-v10",
      batteryDigest: "sha256:partial",
      codeVersion: "code-partial",
      tuningVersions: {
        "hub-incumbent": "baseline-v1",
        "hub-candidate": "candidate-v2"
      },
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        deltaSuccessPp: 25,
        deltaKtokUncached: 2,
        deltaKtokCached: 0.5,
        tokenEvidence: "partial",
        // A stale or legacy numeric U must not override the explicit partial-evidence label.
        u: 25
      }
    } as unknown as L2RunReport, "hub-candidate_vs_hub-incumbent", "codex", "2026-08-31T00:00:00.000Z");

    expect(rows.map((row) => row.metricKey)).toEqual([
      "bench.hublift_pp",
      "bench.ktok_uncached",
      "bench.ktok_cached"
    ]);
    expect(rows.slice(1).every((row) => row.dims?.tokenEvidence === "partial")).toBe(true);
  });
});

describe("bench-l2 live seed content preflight", () => {
  type SeedRows = Parameters<typeof findL2BenchSeedMismatches>[0]["rows"];
  const task = {
    taskId: "l2-seed-content",
    hubSeed: {
      memories: [{ slug: "memory-current", content: "current memory body" }],
      documents: [{ path: "guide.md", title: "Guide", content: "current\r\ndocument body" }],
      facts: [{ slug: "fact-current", statement: "current fact body" }],
      skills: [{ name: "skill-current", description: "current description", instructions: "current instructions" }]
    }
  };

  it("rejects same-key rows whose bodies no longer match the battery", () => {
    const mismatches = findL2BenchSeedMismatches({
      tasks: [task],
      rows: {
        memories: [{ subject: "memory-current", content: "stale memory body" }],
        documents: [{ source_uri: "bench-l2://l2-seed-content/guide.md", content_hash: sha256("stale document body") }],
        facts: [{ entity_id: "fact-current", value: "stale fact body" }],
        skills: [{ name: "skill-current", description: "current description", draft_content: "stale instructions" }]
      }
    });

    expect(mismatches.get(task.taskId)).toEqual([
      "memory:memory-current:stale",
      "document:guide.md:stale",
      "fact:fact-current:stale",
      "skill:skill-current:stale"
    ]);
  });

  it("accepts exact seeded content, including normalized document newlines", () => {
    const mismatches = findL2BenchSeedMismatches({
      tasks: [task],
      rows: {
        memories: [{ id: "memory-current-id", subject: "memory-current", content: "current memory body", confidence: 0.95, supersedes: [] }],
        documents: [{ source_uri: "bench-l2://l2-seed-content/guide.md", content_hash: sha256("current\ndocument body"), metadata: {} }],
        facts: [{ id: "fact-current-id", entity_id: "fact-current", value: "current fact body", confidence: 0.95, supersedes: [] }],
        skills: [{ name: "skill-current", description: "current description", draft_content: "current instructions" }]
      }
    });

    expect(mismatches.size).toBe(0);
  });

  const authorityTask = {
    taskId: "l2-seed-authority",
    hubSeed: {
      memories: [
        { slug: "memory-old", content: "old memory", confidence: 0.23, supersededBySlug: "memory-new" },
        { slug: "memory-new", content: "new memory", confidence: 0.87 }
      ],
      documents: [
        { path: "draft.md", title: "Draft", content: "draft document", authority: "draft", supersededBySlug: "approved.md" },
        { path: "approved.md", title: "Approved", content: "approved document", authority: "approved-adr" }
      ],
      facts: [
        { slug: "fact-old", statement: "old fact", confidence: 0.19, supersededBySlug: "fact-new" },
        { slug: "fact-new", statement: "new fact", confidence: 0.99 }
      ]
    }
  };

  const authorityRows = (): SeedRows => ({
    memories: [
      { id: "memory-old-id", subject: "memory-old", content: "old memory", confidence: 0.23, supersedes: [] },
      { id: "memory-new-id", subject: "memory-new", content: "new memory", confidence: 0.87, supersedes: ["memory-old-id"] }
    ],
    documents: [
      {
        source_uri: "bench-l2://l2-seed-authority/draft.md",
        content_hash: sha256("draft document"),
        metadata: { authority: "draft", supersededBy: "approved.md" }
      },
      {
        source_uri: "bench-l2://l2-seed-authority/approved.md",
        content_hash: sha256("approved document"),
        metadata: { authority: "approved-adr" }
      }
    ],
    facts: [
      { id: "fact-old-id", entity_id: "fact-old", value: "old fact", confidence: 0.19, supersedes: [] },
      { id: "fact-new-id", entity_id: "fact-new", value: "new fact", confidence: 0.99, supersedes: ["fact-old-id"] }
    ],
    skills: []
  });

  it("accepts the complete seeded authority and supersession graph", () => {
    expect(findL2BenchSeedMismatches({ tasks: [authorityTask], rows: authorityRows() }).size).toBe(0);
  });

  it.each([
    {
      label: "memory confidence",
      mutate: (rows: SeedRows) => { rows.memories[0]!.confidence = 0.95; },
      mismatch: "memory:memory-old:stale"
    },
    {
      label: "memory supersedes graph",
      mutate: (rows: SeedRows) => { rows.memories[1]!.supersedes = []; },
      mismatch: "memory:memory-new:stale"
    },
    {
      label: "fact confidence",
      mutate: (rows: SeedRows) => { rows.facts[0]!.confidence = 0.95; },
      mismatch: "fact:fact-old:stale"
    },
    {
      label: "fact supersedes graph",
      mutate: (rows: SeedRows) => { rows.facts[1]!.supersedes = []; },
      mismatch: "fact:fact-new:stale"
    },
    {
      label: "document authority",
      mutate: (rows: SeedRows) => { (rows.documents[0]!.metadata as Record<string, unknown>).authority = "approved"; },
      mismatch: "document:draft.md:stale"
    },
    {
      label: "document supersession",
      mutate: (rows: SeedRows) => { delete (rows.documents[0]!.metadata as Record<string, unknown>).supersededBy; },
      mismatch: "document:draft.md:stale"
    }
  ])("rejects $label drift before agent spend", ({ mutate, mismatch }) => {
    const rows = authorityRows();
    mutate(rows);
    expect(findL2BenchSeedMismatches({ tasks: [authorityTask], rows }).get(authorityTask.taskId)).toContain(mismatch);
  });

  it("does not start agent cells when content verification fails", async () => {
    const spend = vi.fn(async () => ({ outcomes: [] }));
    await expect(runL2CellsAfterSeedVerification({
      workspaceId: "ws-bench",
      tasks: [task],
      verify: async () => new Map([[task.taskId, ["memory:memory-current:stale"]]]),
      run: spend
    })).rejects.toThrow(/aborted before agent spend.*missing or stale.*memory:memory-current:stale/);
    expect(spend).not.toHaveBeenCalled();
  });
});

// Regression (live-hit 2026-07-11): an idempotency-matched bench-l2-weekly
// schedule whose CREATION receipt predates the seed diet's receipt window made
// the whole seed throw "missing its creation receipt" even though every record
// seeded fine. The schedule is a due-signal nicety — seeding must survive it.
describe("bench-l2 seed schedule degradation", () => {
  it("completes the seed with schedule: null when the idempotent re-create lacks its hydrated receipt", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bench-sched-"));
    try {
      const taskDir = join(tempDir, "battery", "l2-sched-fixture");
      mkdirSync(join(taskDir, "fixture"), { recursive: true });
      writeFileSync(join(taskDir, "task.json"), `${JSON.stringify({
        schemaVersion: 1,
        taskId: "l2-sched-fixture",
        title: "Schedule degradation fixture",
        family: "fact-recall",
        stratum: "presence",
        parity: "hub-only",
        prompt: "Create output.txt.",
        timeoutMinutes: 1,
        markers: ["SCHED-MARKER-1"],
        provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
        expected: { summary: "output exists", checkerModule: "checker.ts" },
        hubSeed: { memories: [{ slug: "sched-memory", content: "remember SCHED-MARKER-1" }] }
      }, null, 2)}\n`, "utf8");
      writeFileSync(
        join(taskDir, "checker.ts"),
        "export const check = () => ({ success: true, evidence: [\"schedule fixture\"] });\n",
        "utf8"
      );

      const base = new InMemoryHubStore(createDemoDataset());
      const store = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "createWorkflowSchedule") {
            return () => {
              throw new Error("Workflow schedule 5e1a0041-0000-4000-8000-000000000041 is missing its creation receipt.");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });

      const result = await handleBenchCommand(input({
        command: "bench-l2:seed",
        flags: { battery: join(tempDir, "battery"), surface: "claude-code" },
        runtimeStore: store as unknown as BenchCommandInput["runtimeStore"]
      })) as { schedule: unknown; scheduleNote?: string; taskCount: number };

      expect(result.taskCount).toBe(1);
      expect(result.schedule).toBeNull();
      expect(result.scheduleNote).toMatch(/creation receipt predates the seed hydration window/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("still surfaces schedule-creation failures that are not the stale-receipt class", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bench-sched2-"));
    try {
      const taskDir = join(tempDir, "battery", "l2-sched-fixture");
      mkdirSync(join(taskDir, "fixture"), { recursive: true });
      writeFileSync(join(taskDir, "task.json"), `${JSON.stringify({
        schemaVersion: 1,
        taskId: "l2-sched-fixture",
        title: "Schedule degradation fixture",
        family: "fact-recall",
        stratum: "presence",
        parity: "hub-only",
        prompt: "Create output.txt.",
        timeoutMinutes: 1,
        markers: ["SCHED-MARKER-1"],
        provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
        expected: { summary: "output exists", checkerModule: "checker.ts" },
        hubSeed: { memories: [{ slug: "sched-memory", content: "remember SCHED-MARKER-1" }] }
      }, null, 2)}\n`, "utf8");
      writeFileSync(
        join(taskDir, "checker.ts"),
        "export const check = () => ({ success: true, evidence: [\"schedule fixture\"] });\n",
        "utf8"
      );

      const base = new InMemoryHubStore(createDemoDataset());
      const store = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "createWorkflowSchedule") {
            return () => {
              throw new Error("Workflow schedule targeting a tool requires targetToolName.");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });

      await expect(handleBenchCommand(input({
        command: "bench-l2:seed",
        flags: { battery: join(tempDir, "battery"), surface: "claude-code" },
        runtimeStore: store as unknown as BenchCommandInput["runtimeStore"]
      }))).rejects.toThrow(/targeting a tool requires targetToolName/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// The seed creates the two bench workspaces under the owner of the workspace it was invoked from.
// It used to invent the demo fixture id `user_avenox` when that workspace row was absent.
describe("bench-l2 seed owner", () => {
  it.each(["bench-l2:seed", "bench-l2-seed"])("%s refuses to invent an owner when the invoking workspace row is absent", async (command) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot();
    const workspaceCount = before.workspaces.length;
    const actorCount = before.actors.length;
    const flushRuntimeStore = vi.fn(async () => {});

    await expect(handleBenchCommand(input({
      command,
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: "ws_not_in_the_store",
      flushRuntimeStore
    }))).rejects.toThrow(/bench-l2:seed cannot resolve the owner of workspace ws_not_in_the_store/);

    const after = store.snapshot();
    expect(after.workspaces).toHaveLength(workspaceCount);
    expect(after.actors).toHaveLength(actorCount);
    expect(after.workspaces.some((workspace) => workspace.id === l2BenchWorkspaceId("hub-incumbent"))).toBe(false);
    expect(after.workspaces.some((workspace) => workspace.id === l2BenchWorkspaceId("hub-candidate"))).toBe(false);
    expect(flushRuntimeStore).not.toHaveBeenCalled();
  });

  it("creates the bench workspaces under the invoking workspace's own owner", async () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === WS)!;
    // Not the fixture owner: a hard-coded default would be visible as a mismatch.
    workspace.ownerId = "user_bench_seed_owner";
    const store = new InMemoryHubStore(dataset);

    await handleBenchCommand(input({ command: "bench-l2:seed", flags: { surface: "codex" }, runtimeStore: store }));

    const seeded = store.snapshot().workspaces.filter((item) =>
      item.id === l2BenchWorkspaceId("hub-incumbent") || item.id === l2BenchWorkspaceId("hub-candidate"));
    expect(seeded).toHaveLength(2);
    expect(seeded.map((item) => item.ownerId)).toEqual(["user_bench_seed_owner", "user_bench_seed_owner"]);
  });
});

// G180: bench_traces had NO discoverable read route — every bench verb runs or reports a
// benchmark, and nothing listed the corpus, so an agent had to guess provider access.
// `hub bench-traces` is the canonical scoped read: bounded projection, named row cap.
describe("bench-traces", () => {
  const NOW = "2026-08-20T12:00:00.000Z";

  function traceRecord(over: Partial<BenchTraceRecord> & { id: string; at: string }): BenchTraceRecord {
    return {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "claude-code",
      sessionRef: "sess_one",
      decisionKind: "hook.decision",
      inputsRef: {} as BenchTraceRecord["inputsRef"],
      payload: { kind: "hook.decision" } as unknown as BenchTraceRecord["payload"],
      timingMs: 4,
      tuningVersion: "default",
      codeVersion: "dev",
      ...over
    } as BenchTraceRecord;
  }

  async function seededStore(records: BenchTraceRecord[]): Promise<InMemoryHubStore> {
    const store = new InMemoryHubStore(createDemoDataset());
    await store.appendBenchTraces(records);
    return store;
  }

  async function run(store: InMemoryHubStore, flags: Record<string, unknown> = {}, argv: string[] = []) {
    return await handleBenchCommand(input({
      command: "bench-traces",
      flags,
      argv: ["bench-traces", ...argv],
      runtimeStore: store
    })) as {
      limit: number;
      maxRows: number;
      traceCount: number;
      truncated: boolean;
      filters: Record<string, unknown>;
      traces: Array<Record<string, unknown>>;
    };
  }

  it("returns a bounded projection scoped to the workspace/project, oldest first", async () => {
    const store = await seededStore([
      traceRecord({ id: "11111111-1111-4111-8111-111111111111", at: NOW }),
      traceRecord({ id: "22222222-2222-4222-8222-222222222222", at: "2026-08-20T11:00:00.000Z" }),
      traceRecord({ id: "33333333-3333-4333-8333-333333333333", at: NOW, workspaceId: "ws_other" })
    ]);

    const result = await run(store);

    expect(result.traceCount).toBe(2);
    expect(result.traces.map((trace) => trace.id)).toEqual([
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111"
    ]);
    // FLIP F4: the old assertion LOCKED actorId/sessionRef into the public row.
    // Pin the complete allowlist, then name every identity/correlation/raw field that
    // must remain absent so adding one cannot hide behind a partial negative check.
    expect(Object.keys(result.traces[0]!).sort()).toEqual([
      "at", "codeVersion", "decisionKind", "id", "surface", "timingMs", "tuningVersion"
    ]);
    for (const forbidden of ["actorId", "sessionRef", "payload", "inputsRef"]) {
      expect(result.traces[0]).not.toHaveProperty(forbidden);
    }
  });

  it("names its own row cap and defaults", async () => {
    const result = await run(await seededStore([]));

    expect(result.limit).toBe(BENCH_TRACES_DEFAULT_ROWS);
    expect(result.maxRows).toBe(BENCH_TRACES_MAX_ROWS);
    expect(result.traceCount).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("caps an oversized --limit at the documented ceiling", async () => {
    const result = await run(await seededStore([]), { limit: 100_000 }, ["--limit", "100000"]);

    expect(result.limit).toBe(BENCH_TRACES_MAX_ROWS);
  });

  it.each([
    ["zero rows", 0, 0, false],
    ["below the limit", 1, 1, false],
    ["exactly at the limit (FLIP F3)", 2, 2, false],
    ["above the limit", 3, 2, true]
  ] as const)("reports truncation honestly for %s", async (_label, rowCount, expectedCount, truncated) => {
    const records = Array.from({ length: rowCount }, (_, index) => traceRecord({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      at: new Date(Date.parse(NOW) + index).toISOString()
    }));

    const result = await run(await seededStore(records), { limit: 2 }, ["--limit", "2"]);

    expect(result.traceCount).toBe(expectedCount);
    expect(result.traces).toHaveLength(expectedCount);
    expect(result.truncated).toBe(truncated);
  });

  it("filters by session, decisionKind, and since", async () => {
    const store = await seededStore([
      traceRecord({ id: "66666666-6666-4666-8666-666666666666", at: NOW, sessionRef: "sess_two" }),
      traceRecord({ id: "77777777-7777-4777-8777-777777777777", at: NOW, decisionKind: "frame.compile" }),
      traceRecord({ id: "88888888-8888-4888-8888-888888888888", at: "2026-01-01T00:00:00.000Z" })
    ]);

    expect((await run(store, { session: "sess_two" })).traces.map((trace) => trace.id))
      .toEqual(["66666666-6666-4666-8666-666666666666"]);
    expect((await run(store, { decisionKind: "frame.compile" })).traces.map((trace) => trace.id))
      .toEqual(["77777777-7777-4777-8777-777777777777"]);
    expect((await run(store, { since: "2026-08-01T00:00:00.000Z" })).traceCount).toBe(2);
  });

  it.each([
    ["an unknown decisionKind", { decisionKind: "not-a-kind" }, [] as string[], /Unknown bench trace decisionKind/],
    ["a non-numeric --limit", { limit: "abc" }, ["--limit", "abc"], /--limit must be a positive integer/],
    ["a zero --limit", { limit: 0 }, ["--limit", "0"], /--limit must be a positive integer/]
  ])("rejects %s", async (_label, flags, argv, message) => {
    await expect(run(await seededStore([]), flags, argv)).rejects.toThrow(message);
  });

  it("is advertised in the CLI command registry with its cap named in help", () => {
    expect(commands).toContain("bench-traces");
    const synopsis = commandHelpDetails["bench-traces"]?.synopsis ?? "";
    expect(synopsis).toMatch(/capped at 500/);
    expect(synopsis).toContain(
      "(id, at, decisionKind, surface, timingMs, tuningVersion, codeVersion)"
    );
    expect(synopsis).toMatch(/stable actor identity.*session correlation.*intentionally excluded/i);
    expect(synopsis).not.toMatch(/\(id,[^)]*\b(?:sessionRef|actor)\b[^)]*\)/i);
    expect(commandHelpDetails["bench-traces"]?.examples?.[0]).toContain("hub bench-traces");
  });
});

// `bench-traces --limit` refuses a non-positive or non-numeric value; the two span reports read the
// same flag and used to pass it through, where the store treats a negative as zero rows and a
// non-numeric as its default page.
describe("latency span report --limit", () => {
  it.each([
    ["latency-report", "a non-numeric", "abc"],
    ["latency-report", "a zero", "0"],
    ["latency-report", "a negative", "-5"],
    ["bench-frontend-report", "a non-numeric", "abc"],
    ["bench-frontend-report", "a negative", "-5"]
  ])("%s rejects %s --limit", async (command, _label, value) => {
    await expect(handleBenchCommand(input({
      command,
      flags: { limit: value, session: "run_one" },
      argv: [command, "--limit", value]
    }))).rejects.toThrow(`${command} --limit must be a positive integer.`);
  });

  it("latency-report still accepts a positive --limit", async () => {
    const result = await handleBenchCommand(input({
      command: "latency-report",
      flags: { limit: "5" },
      argv: ["latency-report", "--limit", "5"]
    })) as { spanCount: number };
    expect(result.spanCount).toBe(0);
  });

  // The cases above run against a store with no spans, where every limit answers spanCount 0.
  // These seed spans so the value that reaches the store is visible in the answer.
  function storeWithSpans(count: number): InMemoryHubStore {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans = Array.from({ length: count }, (_, index): LatencySpanRecord => ({
      id: `span_${String(index).padStart(2, "0")}`,
      traceId: "trace_limit",
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      workspaceId: WS,
      projectId: PROJECT,
      sessionRef: "run_one",
      unitKind: "benchmark",
      unitName: "bench-frontend.route",
      startOffsetMs: index,
      durationMs: 1,
      status: "ok",
      codeVersion: "test",
      sampleRate: 1
    }));
    return new InMemoryHubStore(dataset);
  }

  it.each(["latency-report", "bench-latency-report", "bench-frontend-report"])("%s bounds the page by a positive --limit", async (command) => {
    const result = await handleBenchCommand(input({
      command,
      flags: { limit: 2, session: "run_one" },
      argv: [command, "--limit", "2", "--session", "run_one"],
      runtimeStore: storeWithSpans(5)
    })) as { spanCount: number };
    expect(result.spanCount).toBe(2);
  });

  it.each(["latency-report", "bench-latency-report", "bench-frontend-report"])("%s ignores the shared --limit default when the flag is not typed", async (command) => {
    // oclif fills flags.limit with the shared default of 16 even when --limit is absent from argv.
    const result = await handleBenchCommand(input({
      command,
      flags: { limit: 16, session: "run_one" },
      argv: [command, "--session", "run_one"],
      runtimeStore: storeWithSpans(20)
    })) as { spanCount: number };
    expect(result.spanCount).toBe(20);
  });

  it.each([
    ["bench-latency-report", "0"],
    ["bench-frontend-report", "0"],
    ["bench-frontend-report", "--limit=-5"]
  ])("%s rejects %s under its own name before reading any span", async (command, value) => {
    const store = storeWithSpans(3);
    let reads = 0;
    const listSpans = store.listBenchLatencySpans.bind(store);
    store.listBenchLatencySpans = async (query) => {
      reads += 1;
      return listSpans(query);
    };
    const inline = value.startsWith("--limit=");
    await expect(handleBenchCommand(input({
      command,
      flags: { limit: inline ? Number(value.slice("--limit=".length)) : Number(value), session: "run_one" },
      argv: inline ? [command, value] : [command, "--limit", value],
      runtimeStore: store
    }))).rejects.toThrow(`${command} --limit must be a positive integer.`);
    expect(reads).toBe(0);
  });

  describe("latency overhead --limit", () => {
    it.each(["abc", "0", "-5"])("bench-latency-overhead rejects --limit %s instead of measuring a different count", async (value) => {
      await expect(handleBenchCommand(input({
        command: "bench-latency-overhead",
        flags: { limit: value as unknown as number },
        argv: ["bench-latency-overhead", "--limit", value]
      }))).rejects.toThrow("bench-latency-overhead --limit must be a positive integer.");
    });

    it("bench-latency-overhead floors a fractional --limit", async () => {
      const fractional = await handleBenchCommand(input({
        command: "bench-latency-overhead",
        flags: { limit: 3.9 }
      })) as { iterations: number };
      expect(fractional.iterations).toBe(3);
    });
  });
});


describe("latency overhead handler limit boundaries", () => {
  it.each([0, -5, NaN, Infinity, -Infinity, 0.5, null, ""])("rejects an unusable handler count %s", async limit => {
    await expect(handleBenchCommand(input({command: "bench-latency-overhead", flags: {limit}}))).rejects.toThrow("bench-latency-overhead --limit must be a positive integer.");
  });
  it.each([[undefined, 1_000_000], [16, 16], [1, 1], [3.9, 3]])("preserves count %s", async (limit, iterations) => {
    expect(await handleBenchCommand(input({command: "bench-latency-overhead", flags: {limit}}))).toMatchObject({iterations});
  });
});
