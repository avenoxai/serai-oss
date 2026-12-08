import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createInitialConductorState,
  DEFAULT_CODEX_FLEET_MODEL,
  conductorReduce,
  hashProgramCallSpec,
  InMemoryHubStore,
  type ConductorEvent,
  type ConductorJournalEntry,
  type ConductorState,
  type DelegateBatchInput,
  type HubDataset,
  type ProgramCallCache
} from "@serai/core";
import {
  buildFleetProgramHooks,
  defaultInspectLaneCommits,
  defaultProvisionLane,
  flushWithRetry,
  publishProgramReport
} from "../src/fleet-program-host.js";
import { runFleetProgram } from "../src/fleet-program.js";
import {
  buildFleetHostUtilityEnv,
  fleetHostInspectionRoot,
  mutateFleetManifest,
  readFleetManifest,
  writeFleetManifest,
  type FleetManifest
} from "../src/fleet-supervisor.js";
import type { FleetProgramHooks, FleetProgramModule, NormalizedProgramLaneSpec } from "../src/fleet-program-contract.js";

const group = {
  fanOutGroupId: "fog-program-host",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
};

/** This repository's root, so a fixture can be built from the COMMITTED ignore rules. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Every fixture directory this file creates, removed after the test that made it. */
const fixtureDirs: string[] = [];

function fixtureDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  fixtureDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Fixture git commands must never read the operator's real HOME: a global gitconfig
// (commit.gpgsign, core.hooksPath, init.templateDir) or the default
// `~/.config/git/ignore` excludes file would otherwise decide what these fixtures
// commit and whether they look clean.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-program-host-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});

function git(cwd: string, args: string[]): string {
  // Explicit allowlist env: no ambient gitconfig, no inherited GIT_* override, and no
  // surface carrier (SERAI_INVOKING_SURFACE / SERAI_MCP_SURFACE / CLAUDECODE) reaches
  // the child, so a bare terminal, a codex lane, and CI build identical fixtures.
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0"
    }
  }).trim();
}

function initializeGitFixture(): { dir: string; baseCommit: string } {
  const dir = fixtureDir("serai-program-git-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Serai Test"]);
  git(dir, ["config", "user.email", "serai-test@example.invalid"]);
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "base.txt"]);
  git(dir, ["commit", "-m", "base"]);
  return { dir, baseCommit: git(dir, ["rev-parse", "HEAD"]) };
}

/**
 * Every path under `root` except git's own bookkeeping directory, sorted and
 * depth-first. `.git` is excluded on purpose: git rewrites index mtimes as part
 * of reading a repository, which is not worktree content.
 */
function worktreeTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !(prefix === "" && entry.name === ".git"))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(join(dir, entry.name), rel);
      } else {
        out.push(`${rel}=${readFileSync(join(dir, entry.name), "utf8")}`);
      }
    }
  };
  walk(root, "");
  return out;
}

function emptyDataset(): HubDataset {
  return {
    runs: [],
    runEvents: [],
    workflowTasks: [],
    delegationMessages: [],
    receipts: [],
    memories: [],
    facts: [],
    tools: [],
    approvals: [],
    documents: [],
    documentRevisions: [],
    documentChunks: [],
    skills: [],
    skillCandidates: [],
    skillForgeClusters: [],
    skillForgeObservations: [],
    goals: [],
    goalResourceLinks: [],
    agents: [],
    workspaceMembers: [],
    projects: [],
    contextSources: [],
    versions: [],
    checkpoints: [],
    schedules: [],
    triggers: [],
    inboundEvents: [],
    mcpConnections: [],
    integrations: [],
    secrets: [],
    souls: [],
    crews: [],
    seatProfiles: []
  } as unknown as HubDataset;
}

function fakeHooks(): { hooks: FleetProgramHooks; state: () => ConductorState; events: ConductorEvent[]; journal: ConductorJournalEntry[] } {
  let state = createInitialConductorState({ ...group });
  const events: ConductorEvent[] = [];
  const journal: ConductorJournalEntry[] = [];
  const applyEvent = async (event: ConductorEvent): Promise<void> => {
    events.push(event);
    state = conductorReduce(state, event, {
      respawn: { maxRespawns: 0 },
      answers: [],
      gates: {},
      pollFallbackSeconds: 1,
      checkinTimeoutMinutes: 1,
      logStallMinutes: 15
    }).state;
  };
  return {
    state: () => state,
    events,
    journal,
    hooks: {
      async delegateLanes(seeds) {
        const bindings = seeds.map((seed) => ({ laneId: seed.spec.laneId, taskId: `task-${seed.spec.laneId}`, runId: `run-${seed.spec.laneId}` }));
        await applyEvent({
          kind: "lanes-added",
          at: new Date().toISOString(),
          lanes: seeds.map((seed, index) => ({
            laneId: seed.spec.laneId,
            taskId: bindings[index]!.taskId,
            runId: bindings[index]!.runId,
            answers: seed.spec.answers,
            gate: seed.spec.gate,
            programPhase: seed.programPhase
          }))
        });
        state.group.parentRunId = "run-parent";
        return { bindings, parentRunId: "run-parent" };
      },
      async provisionLane() {
        return { exitCode: 0 };
      },
      async spawnLane(laneId) {
        await applyEvent({ kind: "lane-spawned", at: new Date().toISOString(), laneId, pid: 123 });
      },
      async waitForLaneTerminal(laneId) {
        await applyEvent({ kind: "completion", at: new Date(Date.now() + 1000).toISOString(), taskId: `task-${laneId}`, runStatus: "succeeded" });
      },
      applyEvent,
      getState: () => state,
      snapshot: emptyDataset,
      journal: (entry) => journal.push(entry),
      async runCommand() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async inspectLaneCommits() {
        const headSha = "a".repeat(40);
        return { headSha, commits: [headSha] };
      },
      async publishReport(spec) {
        return { path: `/tmp/${spec.name}.json`, timelineRecorded: false };
      },
      joinFanout: vi.fn(async () => ({})),
      now: () => new Date().toISOString()
    }
  };
}

describe("runFleetProgram over host-shaped hooks", () => {
  it("executes a two-phase module through host hooks and journals program calls", async () => {
    const env = fakeHooks();
    await env.hooks.applyEvent({ kind: "program-declared", at: new Date().toISOString(), programPath: "/tmp/program.mjs" });
    await env.hooks.applyEvent({ kind: "lanes-registered", at: new Date().toISOString(), lanes: [] });
    const module: FleetProgramModule = {
      default: async (ctx) => {
        ctx.phase("a");
        const a = await ctx.lane({ laneId: "lane-a", brief: "A", claims: ["a/**"] });
        ctx.phase("b");
        await ctx.lane({ laneId: "lane-b", brief: `B after ${a.taskId}`, claims: ["b/**"] });
      }
    };
    const cache: ProgramCallCache = { calls: new Map(), warnings: [] };

    const outcome = await runFleetProgram({
      module,
      programPath: "/tmp/program.mjs",
      hooks: env.hooks,
      cache,
      group: {
        fanOutGroupId: group.fanOutGroupId,
        workspaceId: group.workspaceId,
        projectId: group.projectId,
        actorId: group.actorId
      },
      budget: { recommendedMaxConcurrent: 2, profile: "manual" },
      repoRoot: "/repo",
      baseCommit: "base",
      worktreePathForLane: (laneId) => `/repo/worktrees/${laneId}`,
      onLog: () => undefined
    });

    expect(outcome).toEqual({ outcome: "completed" });
    expect(env.events.map((event) => event.kind)).toContain("program-finished");
    expect(Object.keys(env.state().lanes)).toEqual(["lane-a", "lane-b"]);
    expect(env.journal.filter((entry) => entry.kind === "program-call" && entry.status === "finished")).toHaveLength(2);
  });
});

describe("buildFleetProgramHooks", () => {
  function creationFixture(onFlush?: (path: string) => void | Promise<void>) {
    const dir = fixtureDir("serai-program-create-only-");
    const manifestPath = join(dir, "manifest.json");
    const store = new InMemoryHubStore(createDemoDataset());
    let manifest = {
      schemaVersion: 1, kind: "serai-fleet-manifest",
      createdAt: "2026-07-04T00:00:00.000Z", updatedAt: "2026-07-04T00:00:00.000Z",
      workspaceId: group.workspaceId, projectId: group.projectId, actorId: group.actorId,
      surface: "codex", profile: "manual", fanOutGroupId: group.fanOutGroupId,
      resourceBudget: { profile: "manual", launchStaggerMs: 0 },
      plan: { kind: "fleet-supervisor-plan.v1", laneCount: 0, waves: [], warnings: [] },
      lanes: []
    } as unknown as FleetManifest;
    writeFleetManifest(manifestPath, manifest);
    const delegate = vi.spyOn(store, "delegateBatch");
    const state = createInitialConductorState({ ...group });
    const hooks = buildFleetProgramHooks({
      store: Object.assign(store, { flush: async () => { await onFlush?.(manifestPath); } }),
      group: { ...group }, manifestPath,
      run: { programPath: "/tmp/program.mjs", baseCommit: "base-commit", repoRoot: dir, fleetDir: join(dir, "worktrees") },
      getManifest: () => manifest, setManifest: (next) => { manifest = next; },
      applyEvent: async () => undefined, getState: () => state, snapshot: () => store.snapshot(),
      journal: () => undefined, now: () => "2026-07-04T00:00:00.000Z",
      spawnLane: async () => undefined, waitForLaneTerminal: async () => undefined
    });
    const seeds = [{ callIndex: 0, spec: { laneId: "lane-a", role: "executor", brief: "A", claims: ["a/**"], answers: [] } }];
    return { hooks, seeds, delegate, manifestPath };
  }

  it("refuses duplicate program lanes before a second delegation", async () => {
    const fixture = creationFixture();
    await fixture.hooks.delegateLanes(fixture.seeds);
    const before = readFileSync(fixture.manifestPath, "utf8");
    await expect(fixture.hooks.delegateLanes(fixture.seeds)).rejects.toThrow(/duplicate manifest lanes/);
    expect(fixture.delegate).toHaveBeenCalledTimes(1);
    expect(readFileSync(fixture.manifestPath, "utf8")).toBe(before);
  });

  it("preserves an owner claim written while program delegation awaits flush", async () => {
    let claim: FleetManifest["ownerClaim"];
    const fixture = creationFixture((path) => {
      const changed = readFleetManifest(path);
      claim = {
        sessionId: "owner-concurrent", generation: "11111111-1111-4111-8111-111111111111",
        renewedAt: "2026-07-04T00:00:00.000Z", ttlMinutes: 10,
        worktrees: [{ worktreePath: changed.lanes[0]!.worktreePath, baseCommit: "a".repeat(40), headCommit: "b".repeat(40) }]
      };
      writeFleetManifest(path, { ...changed, ownerClaim: claim });
    });
    await fixture.hooks.delegateLanes(fixture.seeds);
    expect(readFleetManifest(fixture.manifestPath).ownerClaim).toEqual(claim);
    expect(readFleetManifest(fixture.manifestPath).lanes[0]!.taskId).toBeTruthy();
  });

  it("refuses finalization if a reserved lane gains a PID during delegation", async () => {
    let concurrent = "";
    const fixture = creationFixture((path) => {
      const changed = readFleetManifest(path);
      if (!changed.lanes[0]) return;
      changed.lanes[0].pid = 424242;
      writeFleetManifest(path, changed);
      concurrent = readFileSync(path, "utf8");
    });
    await expect(fixture.hooks.delegateLanes(fixture.seeds)).rejects.toThrow(/reservation|changed/);
    expect(fixture.delegate).toHaveBeenCalledTimes(1);
    expect(readFileSync(fixture.manifestPath, "utf8")).toBe(concurrent);
    expect(readFleetManifest(fixture.manifestPath).lanes[0]!.taskId).toBeUndefined();
  });

  const laneBSeeds = [{ callIndex: 1, spec: { laneId: "lane-b", role: "executor", brief: "B", claims: ["b/**"], answers: [] } }];
  const laneSummary = (path: string) => readFleetManifest(path).lanes.map((lane) => ({
    laneId: lane.laneId, status: lane.status, pid: lane.pid, delegated: Boolean(lane.taskId)
  }));

  it("finalizes a later batch while the conductor spawns an earlier lane during its delegation", async () => {
    let conductorWrites = 0;
    let spawnEarlierLane = false;
    const fixture = creationFixture((path) => {
      if (!spawnEarlierLane) return;
      spawnEarlierLane = false;
      // The conductor's own locked read-modify-write for wave 1 while wave 2 awaits hub I/O.
      mutateFleetManifest(path, (current) => ({
        ...current,
        lanes: current.lanes.map((lane) => lane.laneId === "lane-a" ? { ...lane, status: "spawned" as const, pid: 515151 } : lane)
      }));
      conductorWrites += 1;
    });
    await fixture.hooks.delegateLanes(fixture.seeds);
    spawnEarlierLane = true;
    const second = await fixture.hooks.delegateLanes(laneBSeeds);
    expect(conductorWrites).toBe(1);
    expect(fixture.delegate).toHaveBeenCalledTimes(2);
    expect(second.bindings.map((binding) => binding.laneId)).toEqual(["lane-b"]);
    expect(second.bindings[0]!.taskId).toBeTruthy();
    expect(laneSummary(fixture.manifestPath)).toEqual([
      { laneId: "lane-a", status: "spawned", pid: 515151, delegated: true },
      { laneId: "lane-b", status: "delegated", pid: undefined, delegated: true }
    ]);
    expect(readFleetManifest(fixture.manifestPath).plan.laneCount).toBe(2);
  });

  it("keeps a concurrent batch's lanes when two program batches delegate at once", async () => {
    let fixture: ReturnType<typeof creationFixture>;
    let nested: Promise<unknown> | undefined;
    fixture = creationFixture(async () => {
      // fleet-program flushes delegation batches without awaiting each other: batch 2 reserves,
      // delegates and finalizes while batch 1 is still awaiting its flush.
      if (nested) return;
      nested = fixture.hooks.delegateLanes(laneBSeeds);
      await nested;
    });
    await fixture.hooks.delegateLanes(fixture.seeds);
    await nested;
    expect(fixture.delegate).toHaveBeenCalledTimes(2);
    expect(laneSummary(fixture.manifestPath)).toEqual([
      { laneId: "lane-a", status: "delegated", pid: undefined, delegated: true },
      { laneId: "lane-b", status: "delegated", pid: undefined, delegated: true }
    ]);
    expect(readFleetManifest(fixture.manifestPath).plan.laneCount).toBe(2);
  });

  it("rolls back untouched reserved lanes after a failed delegation, so the retry is not refused as a duplicate", async () => {
    const fixture = creationFixture();
    const before = readFleetManifest(fixture.manifestPath);
    fixture.delegate.mockImplementationOnce(() => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    });
    await expect(fixture.hooks.delegateLanes(fixture.seeds)).rejects.toThrow(/socket hang up/);
    const rolledBack = readFleetManifest(fixture.manifestPath);
    expect(rolledBack.lanes).toEqual([]);
    expect(rolledBack.plan.laneCount).toBe(before.plan.laneCount);
    const retried = await fixture.hooks.delegateLanes(fixture.seeds);
    expect(fixture.delegate).toHaveBeenCalledTimes(2);
    expect(retried.bindings[0]!.taskId).toBeTruthy();
    expect(laneSummary(fixture.manifestPath)).toEqual([
      { laneId: "lane-a", status: "delegated", pid: undefined, delegated: true }
    ]);
  });

  it.each(["qa", "quality", "reviewer", " Gate_Review "])("delegates read-only role %s with stable keys and the existing parent run", async (role) => {
    const dir = fixtureDir("serai-program-host-");
    const manifestPath = join(dir, "manifest.json");
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({
      workspaceId: group.workspaceId,
      projectId: group.projectId,
      actorId: group.actorId,
      surface: "codex",
      title: "existing fleet parent",
      idempotencyKey: "fleet-parent"
    }).run;
    const events: ConductorEvent[] = [];
    const captured: DelegateBatchInput[] = [];
    const delegateBatch = store.delegateBatch.bind(store);
    const storeWithSpy = Object.assign(store, {
      delegateBatch(input: DelegateBatchInput) {
        captured.push(input);
        return delegateBatch(input);
      },
      flush: async () => undefined
    });
    let manifest = {
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      createdAt: "2026-07-04T00:00:00.000Z",
      updatedAt: "2026-07-04T00:00:00.000Z",
      workspaceId: group.workspaceId,
      projectId: group.projectId,
      actorId: group.actorId,
      surface: "codex",
      profile: "manual",
      parentRunId: parent.id,
      fanOutGroupId: group.fanOutGroupId,
      resourceBudget: {
        profile: "manual",
        requestedLanes: 2,
        recommendedMaxConcurrent: 2,
        blocked: false,
        launchStaggerMs: 0,
        checkinTimeoutMinutes: 30,
        assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 0, profileMaxConcurrent: 2 },
        limits: { requested: 2, profile: 2, cpu: 2, memory: 2, existingProcesses: 2 },
        resources: {},
        warnings: []
      },
      plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-04T00:00:00.000Z", laneCount: 0, waves: [], warnings: [] },
      lanes: []
    } as unknown as FleetManifest;
    const state = createInitialConductorState({ ...group, parentRunId: parent.id });
    writeFleetManifest(manifestPath, manifest);
    const hooks = buildFleetProgramHooks({
      store: storeWithSpy,
      group: { ...group, parentRunId: parent.id },
      manifestPath,
      run: {
        programPath: "/tmp/program.mjs",
        baseCommit: "base-commit",
        repoRoot: dir,
        fleetDir: join(dir, "worktrees")
      },
      getManifest: () => manifest,
      setManifest: (next) => {
        manifest = next;
      },
      applyEvent: async (event) => { events.push(event); },
      getState: () => state,
      snapshot: () => store.snapshot(),
      journal: () => undefined,
      now: () => "2026-07-04T00:00:00.000Z",
      spawnLane: async () => undefined,
      waitForLaneTerminal: async () => undefined
    });
    const existingLane: FleetManifest["lanes"][number] = {
      index: 0,
      laneId: "lane-existing",
      baseCommit: "base-commit",
      worktreePath: join(dir, "worktrees", "lane-existing"),
      setupCommands: [],
      spawnCommand: "echo existing",
      prompt: "existing",
      providerAdapter: "codex/gpt-5.6-sol/high",
      model: "gpt-5.6-sol",
      tier: "high",
      staggerOffsetMs: 0,
      title: "existing",
      laneClaims: [],
      env: {},
      status: "delegated",
      respawnCount: 0
    };
    writeFleetManifest(manifestPath, {
      ...manifest,
      plan: { ...manifest.plan, laneCount: 1 },
      lanes: [existingLane]
    });
    const seeds: Array<{ callIndex: number; spec: NormalizedProgramLaneSpec }> = [
      { callIndex: 0, spec: { laneId: "lane-a", role: "executor", brief: "A", claims: ["a/**"], answers: [] } },
      {
        callIndex: 2,
        spec: {
          laneId: "lane-c",
          role: "executor",
          model: "gpt-5.6-sol",
          tier: "ultra",
          brief: "C",
          claims: ["c/**"],
          answers: []
        }
      },
      {
        callIndex: 3,
        spec: {
          laneId: "lane-claude",
          role,
          providerAdapter: "claude/sonnet/default",
          brief: "Claude QA",
          claims: [],
          answers: []
        }
      }
    ];

    await hooks.delegateLanes(seeds);

    expect(events).toContainEqual(expect.objectContaining({
      kind: "lanes-added",
      lanes: expect.arrayContaining([expect.objectContaining({ laneId: "lane-claude", readOnly: true })])
    }));
    expect(events).toContainEqual(expect.objectContaining({
      lanes: expect.arrayContaining([expect.objectContaining({ laneId: "lane-a", readOnly: false })])
    }));
    expect(captured).toHaveLength(1);
    expect(captured[0]?.runId).toBe(parent.id);
    expect(captured[0]?.items.map((item) => item.idempotencyKey)).toEqual(
      seeds.map((seed) => `fleet-program:${group.fanOutGroupId}:call-${seed.callIndex}:${hashProgramCallSpec(seed.spec)}`)
    );
    expect(captured[0]?.items.map((item) => item.providerAdapter)).toEqual([
      `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`,
      "codex/gpt-5.6-sol/ultra",
      "claude/sonnet/default"
    ]);
    expect(captured[0]?.items.map((item) => item.assignedSurface)).toEqual([
      "codex",
      "codex",
      "claude-code"
    ]);
    expect(manifest.parentRunId).toBe(parent.id);
    expect(manifest.lanes.map((lane) => lane.laneId)).toEqual(["lane-existing", "lane-a", "lane-c", "lane-claude"]);
    expect(readFleetManifest(manifestPath).lanes.map((lane) => lane.laneId)).toEqual([
      "lane-existing",
      "lane-a",
      "lane-c",
      "lane-claude"
    ]);
    expect(manifest.lanes.slice(1).map((lane) => ({ providerAdapter: lane.providerAdapter, model: lane.model, tier: lane.tier }))).toEqual([
      { providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`, model: DEFAULT_CODEX_FLEET_MODEL, tier: "high" },
      { providerAdapter: "codex/gpt-5.6-sol/ultra", model: "gpt-5.6-sol", tier: "ultra" },
      { providerAdapter: "claude/sonnet/default", model: "sonnet", tier: "default" }
    ]);
    expect(manifest.lanes.slice(1).map((lane) => lane.setupCommands[1])).toEqual([
      `if [ -f ${join(dir, "CLAUDE.md")} ]; then cp ${join(dir, "CLAUDE.md")} ${join(dir, "worktrees", "lane-a", "CLAUDE.md")}; fi`,
      `if [ -f ${join(dir, "CLAUDE.md")} ]; then cp ${join(dir, "CLAUDE.md")} ${join(dir, "worktrees", "lane-c", "CLAUDE.md")}; fi`,
      `if [ -f ${join(dir, "CLAUDE.md")} ]; then cp ${join(dir, "CLAUDE.md")} ${join(dir, "worktrees", "lane-claude", "CLAUDE.md")}; fi`
    ]);
    expect(manifest.lanes.at(-1)).toMatchObject({
      assignedSurface: "claude-code",
      env: {
        SERAI_SURFACE: "claude-code",
        SERAI_INVOKING_SURFACE: "claude-code",
        CLAUDE_ENABLE_STREAM_WATCHDOG: "1"
      }
    });
    expect(manifest.lanes.at(-1)?.spawnCommand).toMatch(/^claude -p /);
    expect(manifest.lanes.at(-1)?.spawnCommand).toContain("--model sonnet");
    expect(store.snapshot().runs.filter((run) => run.id === parent.id)).toHaveLength(1);
  });
});

describe("publishProgramReport", () => {
  it("refuses the final report commit when ownership changes during staging", async () => {
    const dir = fixtureDir("serai-program-report-ownership-");
    const manifestPath = join(dir, "manifest.json");
    const store = new InMemoryHubStore(createDemoDataset());
    const state = createInitialConductorState({ ...group });
    const labels: string[] = [];
    const hooks = buildFleetProgramHooks({
      store,
      group,
      manifestPath,
      run: {
        programPath: "/tmp/program.mjs",
        baseCommit: "base",
        repoRoot: dir,
        fleetDir: join(dir, "worktrees")
      },
      getManifest: () => ({ lanes: [] }) as unknown as FleetManifest,
      setManifest: () => undefined,
      applyEvent: async () => undefined,
      getState: () => state,
      snapshot: () => store.snapshot(),
      journal: () => undefined,
      now: () => "2026-07-04T00:00:00.000Z",
      assertOwnershipForEffect(label) {
        labels.push(label);
        if (label === "program-report-commit") {
          throw new Error("ownership changed during report staging");
        }
      },
      spawnLane: async () => undefined,
      waitForLaneTerminal: async () => undefined
    });

    await expect(hooks.publishReport({
      name: "ownership-digest",
      data: { status: "succeeded" }
    })).rejects.toThrow(/ownership changed/);

    expect(labels).toEqual(["program-report", "program-report-commit"]);
    expect(readdirSync(join(dir, "reports"))).toEqual([]);
  });

  it("rejects cyclic and million-character data before sanitizing or serializing it", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    await expect(
      publishProgramReport(manifestPath, { name: "cycle", data: cyclic })
    ).rejects.toThrow(/acyclic JSON tree/);
    await expect(
      publishProgramReport(manifestPath, {
        name: "huge",
        data: { body: "x".repeat(1_000_000) }
      })
    ).rejects.toThrow(/exceeds 262144 UTF-8 bytes/);
    expect(existsSync(join(dir, "reports"))).toBe(false);
  });

  it.each([
    ["BigInt", { value: 1n }, /unsupported bigint/],
    ["function", { value: () => "unsafe" }, /unsupported function/],
    ["deep nesting", (() => {
      const root: Record<string, unknown> = {};
      let cursor = root;
      for (let index = 0; index < 40; index += 1) {
        const next: Record<string, unknown> = {};
        cursor.next = next;
        cursor = next;
      }
      return root;
    })(), /exceeds depth 32/]
  ])("rejects non-JSON or unbounded %s report data", async (_label, data, expected) => {
    const dir = fixtureDir("serai-program-report-");
    await expect(
      publishProgramReport(join(dir, "manifest.json"), {
        name: "invalid",
        data: data as Record<string, unknown>
      })
    ).rejects.toThrow(expected);
  });

  it("stops report key traversal at the value ceiling before reaching a later getter", async () => {
    const dir = fixtureDir("serai-program-report-");
    const data: Record<string, unknown> = {};
    for (let index = 0; index < 9_000; index += 1) {
      data[`key_${String(index).padStart(5, "0")}`] = index;
    }
    let getterCalls = 0;
    Object.defineProperty(data, "late_getter", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("late getter executed");
      }
    });

    await expect(
      publishProgramReport(join(dir, "manifest.json"), { name: "too-many", data })
    ).rejects.toThrow(/exceeds 8192 values/);
    expect(getterCalls).toBe(0);
    expect(existsSync(join(dir, "reports"))).toBe(false);
  });

  it("rejects report proxies without invoking their reflective traps", async () => {
    const dir = fixtureDir("serai-program-report-");
    let trapCalls = 0;
    const data = new Proxy({}, {
      getPrototypeOf() {
        trapCalls += 1;
        throw new Error("getPrototypeOf trap executed");
      },
      ownKeys() {
        trapCalls += 1;
        throw new Error("ownKeys trap executed");
      }
    });

    await expect(
      publishProgramReport(join(dir, "manifest.json"), {
        name: "proxy",
        data: data as Record<string, unknown>
      })
    ).rejects.toThrow(/proxy/i);
    expect(trapCalls).toBe(0);
  });

  it("rejects report array accessors and custom enumerable properties without reading them", async () => {
    const dir = fixtureDir("serai-program-report-");
    let getterCalls = 0;
    const accessorArray: unknown[] = [];
    Object.defineProperty(accessorArray, "0", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("array getter executed");
      }
    });
    await expect(
      publishProgramReport(join(dir, "manifest.json"), {
        name: "array-accessor",
        data: { values: accessorArray }
      })
    ).rejects.toThrow(/accessor/);
    await expect(
      publishProgramReport(join(dir, "manifest.json"), {
        name: "array-custom",
        data: { values: Object.assign([1], { custom: 2 }) }
      })
    ).rejects.toThrow(/custom array property/);
    expect(getterCalls).toBe(0);
  });

  it("rejects an existing symlinked reports directory", async () => {
    const dir = fixtureDir("serai-program-report-");
    const target = fixtureDir("serai-program-report-target-");
    symlinkSync(target, join(dir, "reports"));

    await expect(
      publishProgramReport(join(dir, "manifest.json"), {
        name: "digest",
        data: { status: "succeeded" }
      })
    ).rejects.toThrow(/real directory, not a symlink/);
    expect(readdirSync(target)).toEqual([]);
  });

  it("publishes same-name reports once through an anchored mode-0600 file", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");
    const reports = await Promise.allSettled([
      publishProgramReport(manifestPath, {
        name: "digest",
        data: { sequence: 1, password: "FAKE_TEST_PASSWORD" }
      }),
      publishProgramReport(manifestPath, {
        name: "digest",
        data: { sequence: 2, authorization: "Bearer FAKE_TEST_AUTHORIZATION_xxx" }
      })
    ]);

    const fulfilled = reports.filter(
      (result): result is PromiseFulfilledResult<{ path: string }> => result.status === "fulfilled"
    );
    const rejected = reports.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(Error);
    expect((rejected[0]?.reason as Error).message).toMatch(/already exists/);
    const path = fulfilled[0]!.value.path;
    const body = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect([1, 2]).toContain(body.sequence);
    expect(JSON.stringify(body)).not.toMatch(/FAKE_TEST_PASSWORD|FAKE_TEST_AUTHORIZATION/);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "reports")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("treats an exact same-payload replay as idempotent", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");
    const spec = { name: "digest", data: { status: "succeeded", sequence: 1 } };

    const first = await publishProgramReport(manifestPath, spec);
    const replay = await publishProgramReport(manifestPath, spec);

    expect(replay).toEqual(first);
    expect(JSON.parse(readFileSync(first.path, "utf8"))).toMatchObject({
      status: "succeeded",
      sequence: 1
    });
    expect(readdirSync(join(dir, "reports"))).toEqual(["digest.json"]);
  });

  it("rejects a same-name replay with different content", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");
    await publishProgramReport(manifestPath, {
      name: "digest",
      data: { status: "succeeded", sequence: 1 }
    });

    await expect(
      publishProgramReport(manifestPath, {
        name: "digest",
        data: { status: "succeeded", sequence: 2 }
      })
    ).rejects.toThrow(/already exists with different content/);
    expect(JSON.parse(readFileSync(join(dir, "reports", "digest.json"), "utf8"))).toMatchObject({
      sequence: 1
    });
  });

  it("rejects replacement of the staged temp pathname before publication", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");

    await expect(
      publishProgramReport(
        manifestPath,
        { name: "digest", data: { body: "A".repeat(250_000) } },
        {
          afterTemporaryStage({ directory, temporaryName }) {
            const temporaryPath = join(directory, temporaryName);
            const stagedBytes = readFileSync(temporaryPath);
            unlinkSync(temporaryPath);
            writeFileSync(temporaryPath, Buffer.alloc(stagedBytes.byteLength, "E"), {
              flag: "wx",
              mode: 0o600
            });
          }
        }
      )
    ).rejects.toThrow(/published report is not the staged file inode/);

    expect(readdirSync(join(dir, "reports"))).toEqual([]);
  });

  it("rejects same-inode staged content mutation before publication", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");

    await expect(
      publishProgramReport(
        manifestPath,
        { name: "digest", data: { body: "A".repeat(250_000) } },
        {
          afterTemporaryStage({ directory, temporaryName }) {
            const temporaryPath = join(directory, temporaryName);
            const stagedBytes = readFileSync(temporaryPath);
            writeFileSync(temporaryPath, Buffer.alloc(stagedBytes.byteLength, "E"), {
              flag: "r+"
            });
          }
        }
      )
    ).rejects.toThrow(/published report content changed before commit/);

    expect(readdirSync(join(dir, "reports"))).toEqual([]);
  });

  it("fails closed when the reports path is swapped after the publisher is spawned", async () => {
    const dir = fixtureDir("serai-program-report-");
    const manifestPath = join(dir, "manifest.json");
    const displacedDirectory = join(dir, "reports-displaced");

    await expect(
      publishProgramReport(
        manifestPath,
        { name: "digest", data: { status: "succeeded", sequence: 1 } },
        {
          afterPublisherSpawn({ directory }) {
            renameSync(directory, displacedDirectory);
            mkdirSync(directory, { mode: 0o700 });
          }
        }
      )
    ).rejects.toThrow(/identity mismatch|changed during publication/);

    expect(readdirSync(join(dir, "reports"))).toEqual([]);
    expect(readdirSync(displacedDirectory)).toEqual(["digest.json"]);
  });

  it("allowlists report status before writing it into the run timeline", async () => {
    const dir = fixtureDir("serai-program-report-");
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({
      workspaceId: group.workspaceId,
      projectId: group.projectId,
      actorId: group.actorId,
      surface: "codex",
      title: "report parent",
      idempotencyKey: "report-parent"
    }).run;
    const state = createInitialConductorState({ ...group, parentRunId: parent.id });
    let manifest = { lanes: [] } as unknown as FleetManifest;
    const hooks = buildFleetProgramHooks({
      store,
      group: { ...group, parentRunId: parent.id },
      manifestPath: join(dir, "manifest.json"),
      run: {
        programPath: "/tmp/program.mjs",
        baseCommit: "base",
        repoRoot: dir,
        fleetDir: join(dir, "worktrees"),
        spawnTemplate: "echo {prompt}"
      },
      getManifest: () => manifest,
      setManifest: (next) => {
        manifest = next;
      },
      applyEvent: async () => undefined,
      getState: () => state,
      snapshot: () => store.snapshot(),
      journal: () => undefined,
      now: () => "2026-07-04T00:00:00.000Z",
      spawnLane: async () => undefined,
      waitForLaneTerminal: async () => undefined
    });

    await hooks.publishReport({
      name: "digest",
      data: { status: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\nInjected" }
    });

    const event = store.snapshot().runEvents.find(
      (item) => item.runId === parent.id && item.eventType === "DelegationProgressNoted"
    );
    expect(event?.title).toBe("Fleet program report digest: recorded");
    expect(event?.safePayload?.status).toBe("recorded");
    expect(JSON.stringify(event)).not.toMatch(/FAKE_TEST_TOKEN|Injected/);
  });
});

describe("defaultInspectLaneCommits", () => {
  it("pins one clean linear lane and rejects later uncommitted drift", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, "lane.txt"), "lane\n");
    git(dir, ["add", "lane.txt"]);
    git(dir, ["commit", "-m", "lane"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-a",
      worktreePath: dir,
      baseCommit,
      claims: ["lane.txt"]
    })).resolves.toEqual({ headSha, commits: [headSha] });

    writeFileSync(join(dir, "untracked.txt"), "not reviewed\n");
    await expect(defaultInspectLaneCommits({
      laneId: "lane-a",
      worktreePath: dir,
      baseCommit,
      claims: ["lane.txt"]
    })).rejects.toThrow(/worktree is not clean/);
  });

  it("writes nothing into the worktree it inspects", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, "lane.txt"), "lane\n");
    git(dir, ["add", "lane.txt"]);
    git(dir, ["commit", "-m", "lane"]);
    const before = worktreeTree(dir);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-readonly",
      worktreePath: dir,
      baseCommit,
      claims: ["lane.txt"]
    })).resolves.toMatchObject({ commits: [git(dir, ["rev-parse", "HEAD"])] });

    // Assert on the filesystem, never on `git status`: `.git/info/exclude` carries a
    // machine-local `.serai/lane-home/` rule in this repository (CD-23) that would hide
    // the very directory this inspection must not create.
    expect(existsSync(join(dir, ".serai"))).toBe(false);
    expect(worktreeTree(dir)).toEqual(before);
  });

  it("writes nothing into the worktree it inspects even when the pin is rejected", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, "untracked.txt"), "not reviewed\n");
    const before = worktreeTree(dir);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-readonly-dirty",
      worktreePath: dir,
      baseCommit,
      claims: []
    })).rejects.toThrow(/worktree is not clean/);

    expect(existsSync(join(dir, ".serai"))).toBe(false);
    expect(worktreeTree(dir)).toEqual(before);
  });

  // CD-21 end to end. Moving the inspection out of the worktree (above) removed ONE writer; the
  // lane SPAWN path still plants `<worktree>/.serai/lane-home/` via `ensureFleetLaneScopedHome`
  // long before any inspection runs. Unless a COMMITTED ignore rule covers that path, the
  // cleanliness check reports it as untracked and no lane can ever be pinned. On this machine the
  // symptom is masked by a local `.git/info/exclude` rule (CD-23) that a fresh fixture repository
  // does not have — which is exactly why the rule is asserted here, against the real
  // `.gitignore` bytes, rather than by reading `git check-ignore` in this checkout.
  it("stays pinnable after the lane spawn path has created its scoped home", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, ".gitignore"), readFileSync(join(repoRoot, ".gitignore"), "utf8"));
    git(dir, ["add", ".gitignore"]);
    git(dir, ["commit", "-m", "ignore rules"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    // A provisioned lane worktree carries `node_modules/.modules.yaml`, which is what makes
    // `ensureFleetLaneScopedHome` write an `.npmrc` into the scoped home. The file matters: git
    // never reports an EMPTY untracked directory, so the directory alone was invisible.
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", ".modules.yaml"),
      `storeDir: ${join(tmpdir(), "serai-fixture-pnpm-store")}\n`
    );
    buildFleetHostUtilityEnv({ PATH: process.env.PATH ?? "", HOME: fixtureHome }, dir);
    expect(
      existsSync(join(dir, ".serai", "lane-home", ".npmrc")),
      "the spawn path no longer writes the scoped home; this fixture is stale"
    ).toBe(true);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-spawned",
      worktreePath: dir,
      baseCommit,
      claims: [".gitignore"]
    })).resolves.toEqual({ headSha, commits: [headSha] });
  });

  // The inspection's out-of-tree scratch space is per worktree and deterministic, so without an
  // explicit cleanup a host that has inspected N worktrees keeps 3N empty 0700 directories in the
  // shared temp root forever. Both exits matter: the rejecting path leaves just as much behind.
  it.each([
    ["a pinned lane", true],
    ["a rejected lane", false]
  ])("removes its out-of-tree scratch space after %s", async (_label, clean) => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, "lane.txt"), "lane\n");
    git(dir, ["add", "lane.txt"]);
    git(dir, ["commit", "-m", "lane"]);
    if (!clean) writeFileSync(join(dir, "untracked.txt"), "not reviewed\n");
    const scratchRoot = fleetHostInspectionRoot(dir);

    const inspection = defaultInspectLaneCommits({
      laneId: "lane-scratch",
      worktreePath: dir,
      baseCommit,
      claims: ["lane.txt"]
    });
    if (clean) {
      await expect(inspection).resolves.toMatchObject({ commits: [git(dir, ["rev-parse", "HEAD"])] });
    } else {
      await expect(inspection).rejects.toThrow(/worktree is not clean/);
    }

    expect(existsSync(scratchRoot), `${scratchRoot} outlived the inspection`).toBe(false);
    expect(existsSync(join(dir, ".serai"))).toBe(false);
  });

  it("binds every committed path to an exact literal or recursive directory claim", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    mkdirSync(join(dir, "owned"), { recursive: true });
    writeFileSync(join(dir, "literal.txt"), "literal\n");
    writeFileSync(join(dir, "owned", "nested.txt"), "nested\n");
    git(dir, ["add", "literal.txt", "owned/nested.txt"]);
    git(dir, ["commit", "-m", "claimed paths"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-claimed",
      worktreePath: dir,
      baseCommit,
      claims: ["literal.txt", "owned/**"]
    })).resolves.toEqual({ headSha, commits: [headSha] });

    await expect(defaultInspectLaneCommits({
      laneId: "lane-literal-is-not-directory",
      worktreePath: dir,
      baseCommit,
      claims: ["literal.txt", "owned"]
    })).rejects.toThrow(/outside its claims.*owned\/nested\.txt/i);
  });

  it("rejects protected committed paths even when a lane claims them", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "release.yml"), "name: release\n");
    git(dir, ["add", ".github/workflows/release.yml"]);
    git(dir, ["commit", "-m", "protected workflow"]);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-protected",
      worktreePath: dir,
      baseCommit,
      claims: [".github/workflows/**"]
    })).rejects.toThrow(/protected path.*\.github\/workflows\/release\.yml/i);
  });

  it("checks deleted paths and both sides of a rename against lane claims", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    writeFileSync(join(dir, "delete-me.txt"), "delete\n");
    writeFileSync(join(dir, "rename-me.txt"), "rename\n");
    git(dir, ["add", "delete-me.txt", "rename-me.txt"]);
    git(dir, ["commit", "-m", "seed mutable paths"]);
    const mutationBase = git(dir, ["rev-parse", "HEAD"]);

    git(dir, ["rm", "delete-me.txt"]);
    git(dir, ["mv", "rename-me.txt", "renamed.txt"]);
    git(dir, ["commit", "-m", "delete and rename"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-delete-rename",
      worktreePath: dir,
      baseCommit: mutationBase,
      claims: ["delete-me.txt", "rename-me.txt", "renamed.txt"]
    })).resolves.toEqual({ headSha, commits: [headSha] });

    await expect(defaultInspectLaneCommits({
      laneId: "lane-delete-outside",
      worktreePath: dir,
      baseCommit: mutationBase,
      claims: ["rename-me.txt", "renamed.txt"]
    })).rejects.toThrow(/outside its claims.*delete-me\.txt/i);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-rename-destination-outside",
      worktreePath: dir,
      baseCommit: mutationBase,
      claims: ["delete-me.txt", "rename-me.txt"]
    })).rejects.toThrow(/outside its claims.*renamed\.txt/i);

    expect(baseCommit).not.toBe(mutationBase);
  });

  it("rejects merge history from the immutable lane pin", async () => {
    const { dir, baseCommit } = initializeGitFixture();
    git(dir, ["checkout", "-b", "side"]);
    writeFileSync(join(dir, "side.txt"), "side\n");
    git(dir, ["add", "side.txt"]);
    git(dir, ["commit", "-m", "side"]);
    git(dir, ["checkout", "main"]);
    writeFileSync(join(dir, "main.txt"), "main\n");
    git(dir, ["add", "main.txt"]);
    git(dir, ["commit", "-m", "main"]);
    git(dir, ["merge", "--no-ff", "side", "-m", "merge"]);

    await expect(defaultInspectLaneCommits({
      laneId: "lane-merge",
      worktreePath: dir,
      baseCommit,
      claims: ["main.txt", "side.txt"]
    })).rejects.toThrow(/linear with no merge commits/);
  });
});

describe("defaultProvisionLane", () => {
  const manifestWithLane = (worktreePath: string, setupCommands: string[]): FleetManifest =>
    ({
      lanes: [
        {
          laneId: "lane-p",
          worktreePath,
          setupCommands
        }
      ]
    }) as unknown as FleetManifest;

  it("runs every setup command when the worktree does not exist yet", async () => {
    const dir = fixtureDir("serai-provision-");
    const worktree = join(dir, "wt");
    const manifest = manifestWithLane(worktree, [
      `echo git worktree add marker > ${join(dir, "add-ran.txt")}`,
      `echo second > ${join(dir, "second-ran.txt")}`
    ]);

    const result = await defaultProvisionLane(manifest, "lane-p", dir, join(dir, "manifest.json"));

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "add-ran.txt"))).toBe(true);
    expect(existsSync(join(dir, "second-ran.txt"))).toBe(true);
  });

  it("skips the git worktree add command when the worktree already exists (crash-resume idempotency)", async () => {
    const dir = fixtureDir("serai-provision-");
    const worktree = join(dir, "wt");
    mkdirSync(worktree, { recursive: true });
    const manifest = manifestWithLane(worktree, [
      `echo git worktree add marker > ${join(dir, "add-ran.txt")}`,
      `echo second > ${join(dir, "second-ran.txt")}`
    ]);

    const result = await defaultProvisionLane(manifest, "lane-p", dir, join(dir, "manifest.json"));

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "add-ran.txt"))).toBe(false);
    expect(readFileSync(join(dir, "second-ran.txt"), "utf8").trim()).toBe("second");
  });

  it("surfaces a non-zero exit code from a failing setup command", async () => {
    const dir = fixtureDir("serai-provision-");
    const manifest = manifestWithLane(join(dir, "wt"), ["exit 7"]);

    const result = await defaultProvisionLane(manifest, "lane-p", dir, join(dir, "manifest.json"));

    expect(result.exitCode).toBe(7);
  });
});

describe("flushWithRetry", () => {
  it("retries a transient flush failure and succeeds", async () => {
    vi.useFakeTimers();
    try {
      let failures = 2;
      let flushes = 0;
      const store = {
        flush: async () => {
          flushes += 1;
          if (failures > 0) {
            failures -= 1;
            throw new Error("TimeoutError: The operation was aborted due to timeout");
          }
        }
      };
      const pending = flushWithRetry(store, "delegation");
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeUndefined();
      expect(flushes).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws the final error once the retry budget is exhausted", async () => {
    vi.useFakeTimers();
    try {
      const store = {
        flush: async () => {
          throw new Error("still down");
        }
      };
      const pending = flushWithRetry(store, "join");
      const guarded = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      const outcome = await guarded;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("still down");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks the effect fence before a retry can start another durable flush", async () => {
    vi.useFakeTimers();
    try {
      let owns = true;
      const flush = vi.fn().mockImplementation(async () => {
        owns = false;
        throw new Error("first flush lost ownership while failing");
      });
      const pending = flushWithRetry(
        { flush },
        "delegation",
        3,
        5_000,
        () => {
          if (!owns) throw new Error("ownership lost before retry");
        }
      );
      const guarded = pending.catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(5_000);
      const outcome = await guarded;

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("ownership lost before retry");
      expect(flush).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("program-mode daemon lifecycle reconcile", () => {
  it("finishes the fleet even when the runner's escalation write raced a daemon shutdown window", async () => {
    // Covered end-to-end by the daemon suite; here we pin the reducer side:
    // a program-escalated after program-finished never flips the outcome.
    const env = fakeHooks();
    await env.hooks.applyEvent({ kind: "program-declared", at: new Date().toISOString(), programPath: "/tmp/p.mjs" });
    await env.hooks.applyEvent({ kind: "lanes-registered", at: new Date().toISOString(), lanes: [] });
    await env.hooks.applyEvent({ kind: "program-finished", at: new Date().toISOString() });
    await env.hooks.applyEvent({ kind: "program-escalated", at: new Date().toISOString(), reason: "late" });

    expect(env.state().phase).toBe("finished");
    expect(env.state().outcome).toBe("completed");
  });
});

describe("fleet program templates", () => {
  it("are importable ESM modules", async () => {
    for (const name of ["fix-fleet.mjs", "review-fleet.mjs", "carve-fleet.mjs"]) {
      const mod = await import(pathToFileURL(join(process.cwd(), "..", "..", "fleets", "templates", name)).href);
      expect(mod.meta?.name).toBeTruthy();
      expect(typeof mod.default).toBe("function");
    }
  });
});
