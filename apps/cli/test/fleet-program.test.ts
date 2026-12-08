import { describe, expect, it, vi } from "vitest";
import {
  buildProgramCallCache,
  createDemoDataset,
  createInitialConductorState,
  encodeConductorJournalEntry,
  hashProgramCallSpec,
  type ConductorEvent,
  type ConductorJournalEntry,
  type ConductorLaneState,
  type ConductorState,
  type HubDataset,
  type JoinFanoutResult,
  type JoinPolicy,
  type ProgramCallCache
} from "@serai/core";

import { runFleetProgram, type RunFleetProgramInput } from "../src/fleet-program.js";
import {
  isLaneSuccess,
  normalizeProgramLaneSpec,
  type FleetProgramContext,
  type FleetProgramDelegationSeed,
  type FleetProgramHooks,
  type FleetProgramLaneResult,
  type FleetProgramModule
} from "../src/fleet-program-contract.js";

const GROUP = { fanOutGroupId: "fog-program", workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const BUDGET = { recommendedMaxConcurrent: 3, profile: "test" };

describe("program lane provider normalization", () => {
  it("normalizes providerAdapter into the hashable lane spec", () => {
    const normalized = normalizeProgramLaneSpec({
      laneId: "claude-qa",
      role: "qa",
      providerAdapter: "  claude/sonnet/default  ",
      brief: "Read-only review",
      claims: []
    }, 0);

    expect(normalized.providerAdapter).toBe("claude/sonnet/default");
    expect(hashProgramCallSpec(normalized)).not.toBe(hashProgramCallSpec({
      ...normalized,
      providerAdapter: "claude/opus/default"
    }));
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
    ["non-string", 42 as unknown as string]
  ])("rejects %s providerAdapter values", (_label, providerAdapter) => {
    expect(() => normalizeProgramLaneSpec({
      brief: "Review",
      claims: [],
      providerAdapter
    }, 0)).toThrow(/providerAdapter must be a non-empty string/);
  });
});

type TaskStatus = "succeeded" | "failed" | "blocked" | "cancelled";
type LaneTerminal = {
  status?: "settled" | "quarantined";
  runStatus?: TaskStatus;
  respawnCount?: number;
  gate?: { command: string; exitCode: number };
  quarantineReason?: string;
  safeResult?: Record<string, unknown>;
};

type CommandHandler = (command: string, opts: { cwd?: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

class FakeHooks implements FleetProgramHooks {
  state: ConductorState = createInitialConductorState({ ...GROUP, surface: "codex", parentRunId: "parent-run" });
  dataset: HubDataset = createDemoDataset();
  journalEntries: ConductorJournalEntry[] = [];
  events: ConductorEvent[] = [];
  delegateCalls: FleetProgramDelegationSeed[][] = [];
  delegateJoinPolicies: JoinPolicy[] = [];
  provisions: string[] = [];
  spawns: string[] = [];
  waits: string[] = [];
  commandCalls: Array<{
    command: string;
    cwd?: string;
    timeoutMs: number;
    effect: "verification" | "integration";
  }> = [];
  inspectCalls: Array<{ laneId: string; worktreePath: string; baseCommit: string; claims: string[] }> = [];
  reportCalls: Array<{ name: string; data: Record<string, unknown> }> = [];
  lanePins = new Map<string, { headSha: string; commits: string[] }>();
  joinCalls: Array<{ runId: string; joinPolicy: string; requireFleetVerification: boolean }> = [];
  operationCalls: string[] = [];
  terminals = new Map<string, LaneTerminal>();
  commandHandler?: CommandHandler;
  joinError?: Error;
  joinResult: JoinFanoutResult = {} as JoinFanoutResult;
  rejectPhase = false;
  activeWaits = 0;
  maxActiveWaits = 0;
  private tick = 0;

  constructor() {
    this.dataset.workflowTasks = [];
  }

  async delegateLanes(seeds: FleetProgramDelegationSeed[], joinPolicy: JoinPolicy = "all"): Promise<{ bindings: Array<{ laneId: string; taskId: string; runId?: string }>; parentRunId?: string }> {
    this.delegateCalls.push(seeds);
    this.delegateJoinPolicies.push(joinPolicy);
    const bindings = seeds.map((seed) => {
      const taskId = `task-${seed.spec.laneId}`;
      const runId = `run-${seed.spec.laneId}`;
      this.state.lanes[seed.spec.laneId] = laneState(seed.spec.laneId, {
        taskId,
        runId,
        readOnly: seed.spec.claims.length === 0,
        programPhase: seed.programPhase
      });
      upsertTask(this.dataset, taskId, runId, { status: "running" });
      return { laneId: seed.spec.laneId, taskId, runId };
    });
    return { bindings, parentRunId: "parent-run" };
  }

  async provisionLane(laneId: string): Promise<{ exitCode: number }> {
    this.provisions.push(laneId);
    return { exitCode: 0 };
  }

  async spawnLane(laneId: string): Promise<void> {
    this.spawns.push(laneId);
    const lane = this.state.lanes[laneId];
    if (lane) lane.status = "spawned";
  }

  async waitForLaneTerminal(laneId: string): Promise<void> {
    this.waits.push(laneId);
    this.activeWaits += 1;
    this.maxActiveWaits = Math.max(this.maxActiveWaits, this.activeWaits);
    await Promise.resolve();
    const terminal = this.terminals.get(laneId) ?? {
      status: "settled",
      runStatus: "succeeded",
      safeResult: { summary: `${laneId} done`, evidenceRefs: [`evidence/${laneId}`] }
    };
    const lane = this.state.lanes[laneId] ?? laneState(laneId, { taskId: `task-${laneId}`, runId: `run-${laneId}` });
    lane.status = terminal.status ?? "settled";
    if (terminal.runStatus) lane.runStatus = terminal.runStatus;
    lane.respawnCount = terminal.respawnCount ?? lane.respawnCount;
    lane.settledAt = this.now();
    if (terminal.gate) lane.gate = { command: terminal.gate.command, status: terminal.gate.exitCode === 0 ? "passed" : "failed", exitCode: terminal.gate.exitCode };
    if (terminal.quarantineReason) lane.quarantineReason = terminal.quarantineReason;
    this.state.lanes[laneId] = lane;
    upsertTask(this.dataset, lane.taskId, lane.runId ?? `run-${laneId}`, {
      status: terminal.runStatus ?? "succeeded",
      safeResult: terminal.safeResult ?? { summary: `${laneId} done`, evidenceRefs: [`evidence/${laneId}`] }
    });
    this.activeWaits -= 1;
  }

  async applyEvent(event: ConductorEvent): Promise<void> {
    if (this.rejectPhase && event.kind === "program-phase") throw new Error("phase write failed");
    this.events.push(event);
  }

  getState(): ConductorState {
    return this.state;
  }

  snapshot(): HubDataset {
    return this.dataset;
  }

  journal(entry: ConductorJournalEntry): void {
    this.journalEntries.push(entry);
  }

  async runCommand(command: string, opts: {
    cwd?: string;
    timeoutMs: number;
    effect: "verification" | "integration";
  }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.operationCalls.push(`command:${command}`);
    this.commandCalls.push({
      command,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeoutMs: opts.timeoutMs,
      effect: opts.effect
    });
    if (this.commandHandler) return this.commandHandler(command, opts);
    if (command === "git rev-parse HEAD") {
      return { exitCode: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async inspectLaneCommits(input: {
    laneId: string;
    worktreePath: string;
    baseCommit: string;
    claims: string[];
  }): Promise<{ headSha: string; commits: string[] }> {
    this.operationCalls.push(`inspect:${input.laneId}`);
    this.inspectCalls.push(input);
    return this.lanePins.get(input.laneId) ?? {
      headSha: "a".repeat(40),
      commits: ["a".repeat(40)]
    };
  }

  async publishReport(spec: {
    name: string;
    data: Record<string, unknown>;
  }): Promise<{ path: string; timelineRecorded: boolean }> {
    this.reportCalls.push(spec);
    return { path: `/reports/${spec.name}.json`, timelineRecorded: true };
  }

  async joinFanout(input: { runId: string; joinPolicy: JoinPolicy; requireFleetVerification: boolean }): Promise<JoinFanoutResult> {
    this.operationCalls.push(`join:${input.joinPolicy}`);
    this.joinCalls.push(input);
    if (this.joinError) throw this.joinError;
    return this.joinResult;
  }

  now(): string {
    this.tick += 1;
    return `2026-07-04T10:00:${String(this.tick).padStart(2, "0")}.000Z`;
  }

  addSettledLane(laneId: string, input: { readOnly?: boolean; settledAt?: string; runStatus?: TaskStatus } = {}): void {
    this.state.lanes[laneId] = laneState(laneId, {
      taskId: `task-${laneId}`,
      runId: `run-${laneId}`,
      readOnly: input.readOnly ?? false,
      status: "settled",
      runStatus: input.runStatus ?? "succeeded",
      settledAt: input.settledAt ?? this.now()
    });
  }
}

function laneState(
  laneId: string,
  overrides: Partial<ConductorLaneState> & { taskId?: string; runId?: string } = {}
): ConductorLaneState {
  return {
    laneId,
    taskId: overrides.taskId ?? `task-${laneId}`,
    ...(overrides.runId ? { runId: overrides.runId } : {}),
    readOnly: overrides.readOnly ?? false,
    status: overrides.status ?? "delegated",
    respawnCount: overrides.respawnCount ?? 0,
    ...(overrides.programPhase ? { programPhase: overrides.programPhase } : {}),
    ...(overrides.runStatus ? { runStatus: overrides.runStatus } : {}),
    ...(overrides.settledAt ? { settledAt: overrides.settledAt } : {}),
    ...(overrides.gate ? { gate: overrides.gate } : {}),
    ...(overrides.quarantineReason ? { quarantineReason: overrides.quarantineReason } : {})
  };
}

function upsertTask(
  dataset: HubDataset,
  taskId: string,
  runId: string,
  input: { status: "running" | TaskStatus; safeResult?: Record<string, unknown> }
): void {
  const existing = dataset.workflowTasks.find((task) => task.id === taskId);
  const task = existing ?? {
    id: taskId,
    workspaceId: GROUP.workspaceId,
    projectId: GROUP.projectId,
    scope: "project",
    kind: "delegation",
    title: taskId,
    runId,
    actorId: GROUP.actorId,
    assignedActorId: "agent_lane",
    assignedSurface: "codex",
    safeInput: {},
    sourceReceiptIds: [],
    status: "running",
    createdAt: "2026-07-04T10:00:00.000Z",
    updatedAt: "2026-07-04T10:00:00.000Z"
  };
  task.status = input.status;
  task.updatedAt = "2026-07-04T10:01:00.000Z";
  if (input.status !== "running") task.completedAt = "2026-07-04T10:01:00.000Z";
  if (input.safeResult) task.safeResult = input.safeResult;
  if (!existing) dataset.workflowTasks.push(task);
}

function moduleWith(
  fn: (ctx: FleetProgramContext) => Promise<unknown>,
  joinPolicy?: JoinPolicy,
  mutation: "none" | "integration" = "none"
): FleetProgramModule {
  return {
    meta: { name: "test", mutation, ...(joinPolicy ? { joinPolicy } : {}) },
    default: fn
  };
}

async function runProgram(
  fake: FakeHooks,
  program: (ctx: FleetProgramContext) => Promise<unknown>,
  overrides: Partial<RunFleetProgramInput> = {}
) {
  return runFleetProgram({
    module: moduleWith(program),
    programPath: "fleets/test.mjs",
    hooks: fake,
    cache: emptyCache(),
    group: GROUP,
    budget: BUDGET,
    repoRoot: "/repo",
    baseCommit: "base",
    worktreePathForLane: (laneId) => `/worktrees/${laneId}`,
    onLog: () => undefined,
    ...overrides
  });
}

function emptyCache(): ProgramCallCache {
  return { calls: new Map(), warnings: [] };
}

function cacheFrom(entries: ConductorJournalEntry[]): ProgramCallCache {
  return buildProgramCallCache(entries.map((entry) => encodeConductorJournalEntry(entry)));
}

function programCalls(fake: FakeHooks): Array<Extract<ConductorJournalEntry, { kind: "program-call" }>> {
  return fake.journalEntries.filter((entry): entry is Extract<ConductorJournalEntry, { kind: "program-call" }> => entry.kind === "program-call");
}

describe("runFleetProgram lane", () => {
  it("runs two sequential lanes with truthful lifted results and journal entries", async () => {
    const fake = new FakeHooks();
    const seen: FleetProgramLaneResult[] = [];

    const result = await runProgram(fake, async (ctx) => {
      seen.push(await ctx.lane({ laneId: "lane-a", brief: "A", claims: ["a.ts"] }));
      seen.push(await ctx.lane({ laneId: "lane-b", brief: "B", claims: ["b.ts"] }));
    });

    expect(result).toEqual({ outcome: "completed" });
    expect(fake.delegateCalls.map((batch) => batch.map((seed) => seed.spec.laneId))).toEqual([["lane-a"], ["lane-b"]]);
    expect(fake.provisions).toEqual(["lane-a", "lane-b"]);
    expect(fake.spawns).toEqual(["lane-a", "lane-b"]);
    expect(fake.waits).toEqual(["lane-a", "lane-b"]);
    expect(seen).toMatchObject([
      {
        laneId: "lane-a",
        taskId: "task-lane-a",
        claims: ["a.ts"],
        laneStatus: "settled",
        runStatus: "succeeded",
        summary: "lane-a done",
        evidenceRefs: ["evidence/lane-a"],
        headSha: "a".repeat(40),
        commits: ["a".repeat(40)]
      },
      {
        laneId: "lane-b",
        taskId: "task-lane-b",
        claims: ["b.ts"],
        laneStatus: "settled",
        runStatus: "succeeded",
        summary: "lane-b done",
        evidenceRefs: ["evidence/lane-b"],
        headSha: "a".repeat(40),
        commits: ["a".repeat(40)]
      }
    ]);
    expect(programCalls(fake).map((entry) => [entry.callIndex, entry.status, entry.taskId ?? ""])).toEqual([
      [0, "started", ""],
      [0, "started", "task-lane-a"],
      [0, "finished", "task-lane-a"],
      [1, "started", ""],
      [1, "started", "task-lane-b"],
      [1, "finished", "task-lane-b"]
    ]);
    expect(fake.events.at(-1)).toMatchObject({ kind: "program-finished" });
  });

  it("lifts review authority only from the canonical safe-result field", async () => {
    const fake = new FakeHooks();
    fake.terminals.set("reviewer", {
      safeResult: {
        reviewDecision: "reject",
        summary: JSON.stringify({ reviewDecision: "approve", reason: "non-authoritative summary" }),
        evidenceRefs: ["review-rerun: rejected"],
        reviewedTaskIds: ["task-executor"],
        reviewedHeads: { "task-executor": "b".repeat(40) }
      }
    });
    let reviewer: FleetProgramLaneResult | undefined;

    await runProgram(fake, async (ctx) => {
      reviewer = await ctx.lane({ laneId: "reviewer", role: "code-reviewer", brief: "Review only.", claims: [] });
    });

    expect(reviewer).toMatchObject({
      reviewDecision: "reject",
      summary: JSON.stringify({ reviewDecision: "approve", reason: "non-authoritative summary" }),
      evidenceRefs: ["review-rerun: rejected"],
      reviewedTaskIds: ["task-executor"],
      reviewedHeads: { "task-executor": "b".repeat(40) }
    });
  });

  it.each([
    [{ criterionId: "AC-1", verdict: "pass", evidenceRefs: ["review-rerun: acceptance"] }],
    [null, { criterionId: "AC-1", verdict: "pass", evidenceRefs: [] }],
    "malformed"
  ].map((payload) => [payload]))("preserves criterion review payloads for fail-closed program validation (%j)", async (payload) => {
    const fake = new FakeHooks();
    fake.terminals.set("reviewer", { safeResult: { summary: "review", acceptanceReviews: payload } });
    let reviewer: FleetProgramLaneResult | undefined;
    await runProgram(fake, async (ctx) => {
      reviewer = await ctx.lane({ laneId: "reviewer", role: "code-reviewer", brief: "Review only.", claims: [] });
    });
    expect(reviewer?.acceptanceReviews).toEqual(payload);
  });

  it("expands named ownership bundles before delegating a program lane", async () => {
    const fake = new FakeHooks();

    await runProgram(fake, async (ctx) => {
      await ctx.lane({
        laneId: "contract-owner",
        brief: "Own the complete conductor policy contract.",
        claims: ["docs/ARCHITECTURE.md"],
        ownershipBundles: ["fleet-conductor-contract"]
      });
    });

    expect(fake.delegateCalls[0]?.[0]?.spec).toMatchObject({
      ownershipBundles: ["fleet-conductor-contract"],
      claims: [
        "docs/ARCHITECTURE.md",
        "packages/core/src/fleet-conductor/types.ts",
        "packages/core/src/fleet-conductor/policy.ts",
        "packages/core/test/fleet-conductor.test.ts"
      ]
    });
  });

  it("rejects unknown program ownership bundles", async () => {
    const fake = new FakeHooks();
    await expect(runProgram(fake, async (ctx) => {
      await ctx.lane({
        laneId: "unknown-owner",
        brief: "Do not infer files.",
        ownershipBundles: ["guess-from-prose"]
      });
    })).resolves.toEqual({ outcome: "escalated", escalationReason: expect.stringMatching(/unknown fleet ownership bundle/) });
    expect(fake.delegateCalls).toHaveLength(0);
  });

  it("coalesces same-microtask lane calls into one delegation batch", async () => {
    const fake = new FakeHooks();

    await runProgram(fake, async (ctx) => {
      await ctx.parallel([
        () => ctx.lane({ laneId: "a", brief: "A", claims: ["a"] }),
        () => ctx.lane({ laneId: "b", brief: "B", claims: ["b"] }),
        () => ctx.lane({ laneId: "c", brief: "C", claims: ["c"] })
      ]);
    });

    expect(fake.delegateCalls.map((batch) => batch.map((seed) => seed.spec.laneId))).toEqual([["a", "b", "c"]]);
  });

  it("honors the parallel concurrency budget", async () => {
    const fake = new FakeHooks();

    await runProgram(
      fake,
      async (ctx) => {
        await ctx.parallel([
          () => ctx.lane({ laneId: "a", brief: "A", claims: ["a"] }),
          () => ctx.lane({ laneId: "b", brief: "B", claims: ["b"] }),
          () => ctx.lane({ laneId: "c", brief: "C", claims: ["c"] })
        ]);
      },
      { budget: { recommendedMaxConcurrent: 1, profile: "serial" } }
    );

    expect(fake.delegateCalls.map((batch) => batch.map((seed) => seed.spec.laneId))).toEqual([["a"], ["b"], ["c"]]);
    expect(fake.maxActiveWaits).toBe(1);
  });

  it("resolves failed and quarantined lanes so programs can branch", async () => {
    const fake = new FakeHooks();
    fake.terminals.set("failed", { status: "settled", runStatus: "failed", safeResult: { summary: "failed" } });
    fake.terminals.set("quarantined", {
      status: "quarantined",
      runStatus: "blocked",
      quarantineReason: "silent",
      respawnCount: 2,
      safeResult: { summary: "blocked" }
    });
    const branches: unknown[] = [];

    await runProgram(fake, async (ctx) => {
      const failed = await ctx.lane({ laneId: "failed", brief: "F", claims: ["f"] });
      const quarantined = await ctx.lane({ laneId: "quarantined", brief: "Q", claims: ["q"] });
      branches.push(isLaneSuccess(failed), quarantined.quarantineReason, quarantined.respawnCount);
    });

    expect(branches).toEqual([false, "silent", 2]);
  });

  it("turns spec failures into rejected lane promises and null parallel slots", async () => {
    const fake = new FakeHooks();
    let results: Array<FleetProgramLaneResult | null> = [];

    await runProgram(fake, async (ctx) => {
      results = await ctx.parallel([
        () => ctx.lane({ laneId: "ok", brief: "OK", claims: ["ok"] }),
        () => ctx.lane({ laneId: "bad" } as never)
      ]);
    });

    expect(results[0]).toMatchObject({ laneId: "ok" });
    expect(results[1]).toBeNull();
    expect(programCalls(fake).some((entry) => entry.status === "finished" && entry.error?.includes("brief is required"))).toBe(true);
  });

  it("rejects duplicate lane ids", async () => {
    const fake = new FakeHooks();
    let duplicate = "";

    await runProgram(fake, async (ctx) => {
      await ctx.lane({ laneId: "dup", brief: "A", claims: ["a"] });
      try {
        await ctx.lane({ laneId: "dup", brief: "B", claims: ["b"] });
      } catch (error) {
        duplicate = error instanceof Error ? error.message : String(error);
      }
    });

    expect(duplicate).toContain("duplicate laneId dup");
    expect(fake.delegateCalls.map((batch) => batch.map((seed) => seed.spec.laneId))).toEqual([["dup"]]);
  });
});

describe("runFleetProgram gate", () => {
  it("runs commands with default cwd and timeout and journals the exit code", async () => {
    const fake = new FakeHooks();
    let exitCode = -1;

    await runProgram(fake, async (ctx) => {
      exitCode = (await ctx.gate("pnpm test")).exitCode;
    });

    expect(exitCode).toBe(0);
    expect(fake.commandCalls).toEqual([{
      command: "pnpm test",
      cwd: "/repo",
      timeoutMs: 900_000,
      effect: "verification"
    }]);
    expect(programCalls(fake).at(-1)).toMatchObject({ callKind: "gate", status: "finished", result: { exitCode: 0 } });
  });

  it("rejects ordinary gate shell execution for a mutation-declaring program", async () => {
    const fake = new FakeHooks();
    const program = async (ctx: FleetProgramContext) => {
      await ctx.gate("git push origin HEAD:main");
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, undefined, "integration")
    });

    expect(result).toEqual({
      outcome: "escalated",
      escalationReason: "program threw: integration programs cannot use ordinary gate shell execution; use report() or integrate()"
    });
    expect(fake.commandCalls).toHaveLength(0);
  });

  it("persists mutation-program reports as structured data without a shell effect", async () => {
    const fake = new FakeHooks();
    const program = async (ctx: FleetProgramContext) => {
      await ctx.report({ name: "cycle-digest", data: { status: "failed", reason: "bounded" } });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, undefined, "integration")
    });

    expect(result).toEqual({ outcome: "completed" });
    expect(fake.reportCalls).toEqual([
      { name: "cycle-digest", data: { status: "failed", reason: "bounded" } }
    ]);
    expect(fake.commandCalls).toHaveLength(0);
    expect(programCalls(fake).at(-1)).toMatchObject({
      callKind: "report",
      status: "finished",
      result: { path: "/reports/cycle-digest.json", timelineRecorded: true }
    });
  });

  it("rejects cyclic report data before hashing or invoking the host", async () => {
    const fake = new FakeHooks();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const program = async (ctx: FleetProgramContext) => {
      await ctx.report({ name: "cycle-digest", data: cyclic });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, undefined, "integration")
    });

    expect(result).toEqual({
      outcome: "escalated",
      escalationReason: "program threw: report: data must be an acyclic JSON tree without repeated object references"
    });
    expect(fake.reportCalls).toHaveLength(0);
    expect(programCalls(fake).at(-1)).toMatchObject({
      callKind: "report",
      status: "finished",
      error: "report: data must be an acyclic JSON tree without repeated object references"
    });
  });
});

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);

function authorizeLane(
  fake: FakeHooks,
  laneId: string,
  pin: { headSha: string; commits: string[] }
): void {
  const evidence = [`evidence/${laneId}`];
  fake.lanePins.set(laneId, pin);
  fake.terminals.set(laneId, {
    runStatus: "succeeded",
    safeResult: { summary: `${laneId} done`, evidenceRefs: evidence }
  });
  fake.terminals.set(`review-${laneId}`, {
    runStatus: "succeeded",
    safeResult: {
      summary: `${laneId} reviewed`,
      reviewDecision: "approve",
      reviewedTaskIds: [`task-${laneId}`],
      reviewedHeads: { [`task-${laneId}`]: pin.headSha },
      evidenceRefs: [...evidence, `review-rerun/${laneId}`]
    }
  });
}

async function settleReviewed(
  ctx: FleetProgramContext,
  laneIds: string[]
): Promise<{
  lanes: string[];
  reviews: Array<{ executorLaneId: string; reviewerLaneId: string }>;
}> {
  const executors = await Promise.all(laneIds.map((laneId) =>
    ctx.lane({ laneId, brief: `Execute ${laneId}`, claims: [`${laneId}.ts`] })
  ));
  const reviewers = await Promise.all(executors.map((executor) =>
    ctx.lane({
      laneId: `review-${executor.laneId}`,
      role: "code-reviewer",
      brief: `Review task ${executor.taskId} at ${executor.headSha}.`,
      claims: []
    })
  ));
  return {
    lanes: executors.map((item) => item.laneId),
    reviews: executors.map((item, index) => ({
      executorLaneId: item.laneId,
      reviewerLaneId: reviewers[index]!.laneId
    }))
  };
}

describe("runFleetProgram integrate", () => {
  it("joins, rechecks immutable heads, and cherry-picks only the settlement commit set", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "pick-a", { headSha: HEAD_B, commits: [HEAD_A, HEAD_B] });
    authorizeLane(fake, "pick-b", { headSha: HEAD_C, commits: [HEAD_C] });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["pick-a", "pick-b"]);
      integrated = await ctx.integrate({
        ...authorization,
        order: "completion",
        conflict: "escalate",
        join: true,
        joinPolicy: "all"
      });
    };

    await runProgram(fake, program, { module: moduleWith(program, "all", "integration") });

    expect(integrated).toMatchObject({
      picked: [
        { laneId: "pick-a", commits: [HEAD_A, HEAD_B] },
        { laneId: "pick-b", commits: [HEAD_C] }
      ],
      joined: true
    });
    expect(fake.commandCalls.map((call) => call.command)).toEqual([
      "git status --porcelain=v1 --untracked-files=all",
      `git cherry-pick --allow-empty --empty=keep ${HEAD_A}`,
      `git cherry-pick --allow-empty --empty=keep ${HEAD_B}`,
      `git cherry-pick --allow-empty --empty=keep ${HEAD_C}`
    ]);
    expect(fake.commandCalls.map((call) => call.effect)).toEqual([
      "verification",
      "integration",
      "integration",
      "integration"
    ]);
    const joinIndex = fake.operationCalls.indexOf("join:all");
    const liveInspectIndex = fake.operationCalls.lastIndexOf("inspect:pick-a");
    const mutationIndex = fake.operationCalls.findIndex((item) => item.startsWith("command:git cherry-pick"));
    expect(joinIndex).toBeGreaterThan(-1);
    expect(liveInspectIndex).toBeGreaterThan(joinIndex);
    expect(mutationIndex).toBeGreaterThan(liveInspectIndex);
  });

  it("declares first-success at delegation and integrates only the canonical winner", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "lane-a", { headSha: HEAD_A, commits: [HEAD_A] });
    authorizeLane(fake, "lane-b", { headSha: HEAD_B, commits: [HEAD_B] });
    fake.joinResult = {
      winnerTaskId: "task-lane-b",
      winnerTaskIds: ["task-lane-b"]
    } as JoinFanoutResult;
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["lane-a", "lane-b"]);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "first-success"
      });
    };

    await runProgram(fake, program, {
      module: moduleWith(program, "first-success", "integration")
    });

    expect(integrated).toMatchObject({
      picked: [{ laneId: "lane-b", commits: [HEAD_B] }],
      skipped: [{ laneId: "lane-a", reason: "not selected by first-success" }],
      joined: true
    });
  });

  it.each([
    ["new commit", { headSha: HEAD_B, commits: [HEAD_A, HEAD_B] }],
    ["amended commit", { headSha: HEAD_B, commits: [HEAD_B] }]
  ])("rejects post-review %s before integration mutation", async (_name, livePin) => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      fake.lanePins.set("seed", livePin);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "all"
      });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: `integration drift: lane seed changed after review (pinned ${HEAD_A}, live ${HEAD_B})`
    });
    expect(result.outcome).toBe("escalated");
    expect(fake.joinCalls).toHaveLength(1);
    expect(fake.commandCalls).toHaveLength(0);
  });

  it("governs a custom integration effect behind join, review, and live head verification", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "all",
        custom: { command: "node scripts/custom-integrate.mjs", timeoutMinutes: 30 }
      });
    };

    await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      joined: true,
      customCommand: { exitCode: 0 },
      picked: [{ laneId: "seed", commits: [HEAD_A] }]
    });
    expect(fake.commandCalls).toEqual([
      {
        command: "git status --porcelain=v1 --untracked-files=all",
        cwd: "/repo",
        timeoutMs: 60_000,
        effect: "verification"
      },
      {
        command: "git rev-parse HEAD",
        cwd: "/repo",
        timeoutMs: 60_000,
        effect: "verification"
      },
      {
        command: "node scripts/custom-integrate.mjs",
        cwd: "/repo",
        timeoutMs: 1_800_000,
        effect: "integration"
      },
      {
        command: "git status --porcelain=v1 --untracked-files=all",
        cwd: "/repo",
        timeoutMs: 60_000,
        effect: "verification"
      },
      {
        command: "git rev-parse HEAD",
        cwd: "/repo",
        timeoutMs: 60_000,
        effect: "verification"
      }
    ]);
    expect(fake.operationCalls.indexOf("join:all")).toBeLessThan(
      fake.operationCalls.indexOf("command:node scripts/custom-integrate.mjs")
    );
  });

  it("rejects a dirty custom-integration target before running the command", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.commandHandler = async (command) => ({
      exitCode: 0,
      stdout: command.startsWith("git status") ? "?? generated.txt\n" : "",
      stderr: ""
    });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "all",
        custom: { command: "node scripts/custom-integrate.mjs" }
      });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({ escalated: "custom integration target is not clean before command" });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.commandCalls.map((call) => call.command)).toEqual([
      "git status --porcelain=v1 --untracked-files=all"
    ]);
  });

  it.each([
    ["tracked", " M tracked.ts\n"],
    ["untracked", "?? generated.txt\n"]
  ])("rejects a custom command that leaves a %s mutation", async (_kind, dirtyStatus) => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    let statusChecks = 0;
    fake.commandHandler = async (command) => {
      if (command.startsWith("git status")) {
        statusChecks += 1;
        return { exitCode: 0, stdout: statusChecks === 1 ? "" : dirtyStatus, stderr: "" };
      }
      if (command === "git rev-parse HEAD") {
        return { exitCode: 0, stdout: `${HEAD_A}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "all",
        custom: { command: "node scripts/custom-integrate.mjs" }
      });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({ escalated: "custom integration target is not clean after command" });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.commandCalls.map((call) => call.command)).toEqual([
      "git status --porcelain=v1 --untracked-files=all",
      "git rev-parse HEAD",
      "node scripts/custom-integrate.mjs",
      "git status --porcelain=v1 --untracked-files=all"
    ]);
  });

  it.each([
    ["commit", HEAD_B],
    ["amend or reset", HEAD_C]
  ])("rejects a custom command that leaves a clean checkout at a different HEAD after %s", async (_kind, liveHead) => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    let headChecks = 0;
    fake.commandHandler = async (command) => {
      if (command.startsWith("git status")) return { exitCode: 0, stdout: "", stderr: "" };
      if (command === "git rev-parse HEAD") {
        headChecks += 1;
        return { exitCode: 0, stdout: `${headChecks === 1 ? HEAD_A : liveHead}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({
        ...authorization,
        joinPolicy: "all",
        custom: { command: "node scripts/custom-integrate.mjs" }
      });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: `custom integration target HEAD changed after command (pinned ${HEAD_A}, live ${liveHead})`
    });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.commandCalls.map((call) => call.command)).toEqual([
      "git status --porcelain=v1 --untracked-files=all",
      "git rev-parse HEAD",
      "node scripts/custom-integrate.mjs",
      "git status --porcelain=v1 --untracked-files=all",
      "git rev-parse HEAD"
    ]);
  });

  it("rejects reviewer task/head supersets instead of treating partial inclusion as authority", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.terminals.get("review-seed")!.safeResult = {
      ...fake.terminals.get("review-seed")!.safeResult,
      reviewedTaskIds: ["task-seed", "task-unbound"],
      reviewedHeads: {
        "task-seed": HEAD_A,
        "task-unbound": HEAD_B
      }
    };
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: "integration authorization failed for reviewer review-seed: reviewer task coverage does not exactly match its executor bindings"
    });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.joinCalls).toHaveLength(0);
    expect(fake.commandCalls).toHaveLength(0);
  });

  // Issue #189: approve must never outrank a verification status.
  it.each([
    ["review-seed", "failed", "reviewer verification did not pass (verification_not_passed)"],
    ["review-seed", "blocked", "reviewer verification did not pass (verification_not_passed)"],
    ["review-seed", "banana", "reviewer verification did not pass (verification_not_passed)"],
    ["review-seed", ["passed"], "reviewer verification did not pass (verification_not_passed)"],
    ["seed", "failed", "executor seed verification did not pass (verification_not_passed)"],
    ["seed", "blocked", "executor seed verification did not pass (verification_not_passed)"]
  ])("refuses integration when lane %s reports verificationStatus %j beside an approve verdict", async (laneId, verificationStatus, reason) => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.terminals.get(laneId)!.safeResult = { ...fake.terminals.get(laneId)!.safeResult, verificationStatus };
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: `integration authorization failed for reviewer review-seed: ${reason}`
    });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.joinCalls).toHaveLength(0);
    expect(fake.commandCalls).toHaveLength(0);
  });

  it("integrates when both the executor and the approving reviewer report verificationStatus passed", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    for (const laneId of ["seed", "review-seed"]) {
      fake.terminals.get(laneId)!.safeResult = { ...fake.terminals.get(laneId)!.safeResult, verificationStatus: " Passed " };
    }
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    await runProgram(fake, program, { module: moduleWith(program, "all", "integration") });

    expect(integrated).toMatchObject({ picked: [{ laneId: "seed", commits: [HEAD_A] }], joined: true });
  });

  it("rejects a writable lane posing as the integration reviewer", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.lanePins.set("review-seed", { headSha: HEAD_B, commits: [HEAD_B] });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const executor = await ctx.lane({
        laneId: "seed",
        brief: "execute",
        claims: ["seed.ts"]
      });
      const reviewer = await ctx.lane({
        laneId: "review-seed",
        role: "executor",
        brief: "pretend to review while writable",
        claims: ["review.ts"]
      });
      integrated = await ctx.integrate({
        lanes: [executor.laneId],
        reviews: [{ executorLaneId: executor.laneId, reviewerLaneId: reviewer.laneId }],
        joinPolicy: "all"
      });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: "integration authorization failed for reviewer review-seed: reviewer was not a read-only lane"
    });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.joinCalls).toHaveLength(0);
  });

  it("refuses a dirty normal integration target before the first cherry-pick", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.commandHandler = async (command) => command.startsWith("git status ")
      ? { exitCode: 0, stdout: " M unrelated.ts\n", stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" };
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({ escalated: "integration target is not clean" });
    expect(outcome.outcome).toBe("escalated");
    expect(fake.commandCalls.map((call) => call.command)).toEqual([
      "git status --porcelain=v1 --untracked-files=all"
    ]);
  });

  it("forbids custom integration with a winner-selecting join policy", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      await ctx.integrate({
        ...authorization,
        joinPolicy: "first-success",
        custom: { command: "node scripts/custom-integrate.mjs" }
      });
    };

    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "first-success", "integration")
    });

    expect(outcome).toEqual({
      outcome: "escalated",
      escalationReason: "program threw: integrate: custom integration requires joinPolicy all so its static command cannot bypass winner selection"
    });
    expect(fake.joinCalls).toHaveLength(0);
    expect(fake.commandCalls).toHaveLength(0);
  });

  it("aborts and escalates on exact-SHA cherry-pick conflict", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.commandHandler = async (command) => ({
      exitCode: command.includes(HEAD_A) ? 1 : 0,
      stdout: "",
      stderr: command.includes(HEAD_A) ? "conflict" : ""
    });
    let integrated;
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      integrated = await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(integrated).toMatchObject({
      escalated: `integration conflict: lane seed commit ${HEAD_A}`,
      picked: [{ laneId: "seed", commits: [] }]
    });
    expect(fake.commandCalls.map((call) => call.command)).toContain("git cherry-pick --abort");
    expect(result.outcome).toBe("escalated");
  });

  it("escalates on join failure before live inspection or mutation", async () => {
    const fake = new FakeHooks();
    authorizeLane(fake, "seed", { headSha: HEAD_A, commits: [HEAD_A] });
    fake.joinError = new Error("verification failed");
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["seed"]);
      await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration")
    });

    expect(result).toEqual({ outcome: "escalated", escalationReason: "join failed: verification failed" });
    expect(fake.inspectCalls).toHaveLength(1);
    expect(fake.commandCalls).toHaveLength(0);
  });

  it("rejects attempts to disable canonical join before any integration effect", async () => {
    const fake = new FakeHooks();
    const program = async (ctx: FleetProgramContext) => {
      await ctx.integrate({
        lanes: ["seed"],
        reviews: [{ executorLaneId: "seed", reviewerLaneId: "review-seed" }],
        join: false,
        joinPolicy: "all"
      });
    };

    const result = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration"),
      parentRunId: "parent-run"
    });

    expect(result).toEqual({
      outcome: "escalated",
      escalationReason: "program threw: integrate: verified join cannot be disabled before local mutation"
    });
    expect(fake.joinCalls).toHaveLength(0);
    expect(fake.commandCalls).toHaveLength(0);
  });
});

describe("runFleetProgram lifecycle", () => {
  it("keeps the first escalation reason and does not apply program-finished", async () => {
    const fake = new FakeHooks();

    const result = await runProgram(fake, async (ctx) => {
      ctx.escalate("first");
      ctx.escalate("second");
    });

    expect(result).toEqual({ outcome: "escalated", escalationReason: "first" });
    expect(fake.events.filter((event) => event.kind === "program-escalated")).toEqual([{ kind: "program-escalated", at: expect.any(String), reason: "first" }]);
    expect(fake.events.some((event) => event.kind === "program-finished")).toBe(false);
  });

  it("turns module throws into escalated outcomes", async () => {
    const fake = new FakeHooks();

    const result = await runProgram(fake, async () => {
      throw new Error("boom");
    });

    expect(result).toEqual({ outcome: "escalated", escalationReason: "program threw: boom" });
  });
});

describe("runFleetProgram resume cache", () => {
  it("replays finished calls without live side effects", async () => {
    const first = new FakeHooks();
    await runProgram(first, async (ctx) => {
      await ctx.lane({ laneId: "cached", brief: "cached", claims: ["cached"] });
      await ctx.gate("pnpm test");
    });

    const second = new FakeHooks();
    const seen: unknown[] = [];
    await runProgram(second, async (ctx) => {
      seen.push(await ctx.lane({ laneId: "cached", brief: "cached", claims: ["cached"] }));
      seen.push(await ctx.gate("pnpm test"));
    }, { cache: cacheFrom(first.journalEntries) });

    expect(seen).toMatchObject([{ laneId: "cached" }, { exitCode: 0 }]);
    expect(second.delegateCalls).toHaveLength(0);
    expect(second.provisions).toHaveLength(0);
    expect(second.spawns).toHaveLength(0);
  });

  it("reattaches started lanes with task ids", async () => {
    const seed = new FakeHooks();
    await runProgram(seed, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    });
    const entries = programCalls(seed).filter((entry) => entry.status === "started");
    const fake = new FakeHooks();
    fake.state.lanes.reattach = laneState("reattach", {
      taskId: "task-reattach",
      runId: "run-reattach",
      status: "settled",
      runStatus: "succeeded",
      settledAt: "2026-07-04T10:00:00.000Z"
    });

    await runProgram(fake, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    }, { cache: cacheFrom(entries) });

    expect(fake.waits).toEqual(["reattach"]);
    expect(fake.delegateCalls).toHaveLength(0);
    expect(fake.provisions).toHaveLength(0);
  });

  it("uses the longest unchanged prefix and reruns drifted and later calls live", async () => {
    const first = new FakeHooks();
    await runProgram(first, async (ctx) => {
      await ctx.lane({ laneId: "a", brief: "same", claims: ["a"] });
      await ctx.lane({ laneId: "b", brief: "old", claims: ["b"] });
      await ctx.lane({ laneId: "c", brief: "same-c", claims: ["c"] });
    });

    const second = new FakeHooks();
    await runProgram(second, async (ctx) => {
      await ctx.lane({ laneId: "a", brief: "same", claims: ["a"] });
      await ctx.lane({ laneId: "b", brief: "new", claims: ["b"] });
      await ctx.lane({ laneId: "c", brief: "same-c", claims: ["c"] });
    }, { cache: cacheFrom(first.journalEntries) });

    expect(second.delegateCalls.map((batch) => batch.map((seed) => seed.spec.laneId))).toEqual([["b"], ["c"]]);
  });

  it("reruns a cached lane when only its provider adapter changes", async () => {
    const first = new FakeHooks();
    await runProgram(first, async (ctx) => {
      await ctx.lane({
        laneId: "provider-drift",
        providerAdapter: "codex/gpt-5.6-sol/high",
        brief: "same brief",
        claims: ["provider/**"]
      });
    });

    const second = new FakeHooks();
    await runProgram(second, async (ctx) => {
      await ctx.lane({
        laneId: "provider-drift",
        providerAdapter: "claude/sonnet/default",
        brief: "same brief",
        claims: ["provider/**"]
      });
    }, { cache: cacheFrom(first.journalEntries) });

    expect(second.delegateCalls).toHaveLength(1);
    expect(second.delegateCalls[0]?.[0]?.spec.providerAdapter).toBe("claude/sonnet/default");
  });

  it("re-arms a re-attached lane that was delegated but never spawned before the crash", async () => {
    const seed = new FakeHooks();
    await runProgram(seed, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    });
    const entries = programCalls(seed).filter((entry) => entry.status === "started");

    const fake = new FakeHooks();
    fake.state.lanes.reattach = laneState("reattach", {
      taskId: "task-reattach",
      runId: "run-reattach",
      status: "delegated"
    });

    await runProgram(fake, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    }, { cache: cacheFrom(entries) });

    expect(fake.delegateCalls).toHaveLength(0);
    expect(fake.provisions).toEqual(["reattach"]);
    expect(fake.spawns).toEqual(["reattach"]);
    expect(fake.waits).toEqual(["reattach"]);
  });

  it("does not re-provision a re-attached lane that is already spawned", async () => {
    const seed = new FakeHooks();
    await runProgram(seed, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    });
    const entries = programCalls(seed).filter((entry) => entry.status === "started");

    const fake = new FakeHooks();
    fake.state.lanes.reattach = laneState("reattach", {
      taskId: "task-reattach",
      runId: "run-reattach",
      status: "spawned"
    });

    await runProgram(fake, async (ctx) => {
      await ctx.lane({ laneId: "reattach", brief: "reattach", claims: ["r"] });
    }, { cache: cacheFrom(entries) });

    expect(fake.delegateCalls).toHaveLength(0);
    expect(fake.provisions).toHaveLength(0);
    expect(fake.spawns).toHaveLength(0);
    expect(fake.waits).toEqual(["reattach"]);
  });

  it("restores the escalated outcome from a cached integrate result without re-applying the event", async () => {
    const first = new FakeHooks();
    authorizeLane(first, "conflicted", { headSha: HEAD_A, commits: [HEAD_A] });
    first.commandHandler = async (command) => {
      if (command.startsWith("git status ")) return { exitCode: 0, stdout: "", stderr: "" };
      if (command.startsWith("git cherry-pick --abort")) return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "conflict" };
    };
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["conflicted"]);
      await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };
    const module = moduleWith(program, "all", "integration");
    const firstOutcome = await runProgram(first, program, { module });
    expect(firstOutcome.outcome).toBe("escalated");

    const second = new FakeHooks();
    const secondOutcome = await runProgram(second, program, {
      module,
      cache: cacheFrom(first.journalEntries),
      parentRunId: "parent-run",
    });

    expect(secondOutcome).toEqual({
      outcome: "escalated",
      escalationReason: `integration conflict: lane conflicted commit ${HEAD_A}`
    });
    expect(second.events.filter((event) => event.kind === "program-escalated")).toHaveLength(0);
    expect(second.commandCalls).toHaveLength(0);
  });

  it("seeds integrate()'s join target from input.parentRunId so an all-cached resume still joins", async () => {
    const seed = new FakeHooks();
    authorizeLane(seed, "done", { headSha: HEAD_A, commits: [HEAD_A] });
    const seedProgram = async (ctx: FleetProgramContext) => {
      await settleReviewed(ctx, ["done"]);
    };
    await runProgram(seed, seedProgram, {
      module: moduleWith(seedProgram, "all", "integration")
    });

    const fake = new FakeHooks();
    fake.lanePins.set("done", { headSha: HEAD_A, commits: [HEAD_A] });
    const program = async (ctx: FleetProgramContext) => {
      const authorization = await settleReviewed(ctx, ["done"]);
      await ctx.integrate({ ...authorization, joinPolicy: "all" });
    };
    const outcome = await runProgram(fake, program, {
      module: moduleWith(program, "all", "integration"),
      cache: cacheFrom(seed.journalEntries),
      parentRunId: "manifest-parent-run"
    });

    expect(outcome).toEqual({ outcome: "completed" });
    expect(fake.joinCalls).toEqual([
      { runId: "manifest-parent-run", joinPolicy: "all", requireFleetVerification: true }
    ]);
  });
});

describe("runFleetProgram escalation durability", () => {
  it("re-applies a lost program-escalated write at program end (exactly one durable event)", async () => {
    const fake = new FakeHooks();
    let escalationAttempts = 0;
    const original = fake.applyEvent.bind(fake);
    fake.applyEvent = async (event) => {
      if (event.kind === "program-escalated") {
        escalationAttempts += 1;
        if (escalationAttempts === 1) throw new Error("write lost");
      }
      return original(event);
    };

    const outcome = await runProgram(fake, async (ctx) => {
      ctx.escalate("boom");
    });

    expect(outcome).toEqual({ outcome: "escalated", escalationReason: "boom" });
    expect(escalationAttempts).toBe(2);
    expect(fake.events.filter((event) => event.kind === "program-escalated")).toHaveLength(1);
    expect(fake.events.filter((event) => event.kind === "program-finished")).toHaveLength(0);
  });

  it("does not double-apply the escalation event when the first write succeeds", async () => {
    const fake = new FakeHooks();

    const outcome = await runProgram(fake, async (ctx) => {
      ctx.escalate("boom");
    });

    expect(outcome).toEqual({ outcome: "escalated", escalationReason: "boom" });
    expect(fake.events.filter((event) => event.kind === "program-escalated")).toHaveLength(1);
  });

  it("rejects when the escalation event cannot be delivered at all, for the daemon to retry", async () => {
    const fake = new FakeHooks();
    const original = fake.applyEvent.bind(fake);
    fake.applyEvent = async (event) => {
      if (event.kind === "program-escalated") throw new Error("hub down");
      return original(event);
    };

    await expect(
      runProgram(fake, async (ctx) => {
        ctx.escalate("boom");
      })
    ).rejects.toThrow(/hub down/);
  });
});

describe("runFleetProgram pipeline and phase", () => {
  it("runs pipeline items independently without a stage barrier and drops throwing items", async () => {
    const fake = new FakeHooks();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstStageDelay = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    await runProgram(fake, async (ctx) => {
      const pipeline = ctx.pipeline(
        [0, 1, 2],
        async (_prev, _item, index) => {
          order.push(`s1-${index}`);
          if (index === 0) await firstStageDelay;
          if (index === 2) throw new Error("drop");
          return index;
        },
        (prev, _item, index) => {
          order.push(`s2-${index}`);
          return Number(prev) + 10;
        }
      );
      await vi.waitFor(() => expect(order).toContain("s1-1"));
      releaseFirst();
      expect(await pipeline).toEqual([10, 11, null]);
    }, { budget: { recommendedMaxConcurrent: 2, profile: "pipe" } });

    expect(order.indexOf("s1-1")).toBeLessThan(order.indexOf("s2-0"));
    expect(order).not.toContain("s2-2");
  });

  it("applies phase fire-and-forget and survives applyEvent failures", async () => {
    const fake = new FakeHooks();
    fake.rejectPhase = true;

    const result = await runProgram(fake, async (ctx) => {
      ctx.phase("seam");
      await Promise.resolve();
    });

    expect(result).toEqual({ outcome: "completed" });
  });
});
