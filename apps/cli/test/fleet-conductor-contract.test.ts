import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConductorEvent, ConductorJournalEntry } from "@serai/core";
import { createDemoDataset, InMemoryHubStore, parseConductorPolicy } from "@serai/core";
import {
  appendConductorJournalEntry,
  buildConductorDaemonArgv,
  conductorPathsForGroup,
  conductorPathsForManifest,
  readConductorAttentionSnapshot,
  readConductorControl,
  readConductorJournalLines,
  readConductorProgramRun,
  stampHaltConsumed,
  writeConductorControl,
  writeConductorProgramRun
} from "../src/fleet-conductor-contract.js";
import { rederiveFleetLaneDatasetFromTaskStatus } from "../src/fleet-conductor.js";

// Host contract between the conductor daemon and the fleet run/attend/halt
// verbs (conductor-v2 P0): file layout, control codec, journal fs, and the
// attention snapshot attend blocks on. All local fs — temp dirs per test.

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-conductor-contract-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("conductorPathsForGroup", () => {
  it("lays out every artifact beside the group manifest", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "fog-1" });
    expect(paths).toEqual({
      dir: join(root, "fleets", "fog-1"),
      manifestPath: join(root, "fleets", "fog-1", "manifest.json"),
      journalPath: join(root, "fleets", "fog-1", "conductor.journal.jsonl"),
      controlPath: join(root, "fleets", "fog-1", "conductor.control.json"),
      pidPath: join(root, "fleets", "fog-1", "conductor.pid"),
      cleanupPidPath: join(root, "fleets", "fog-1", "conductor.cleanup.pid"),
      programRunPath: join(root, "fleets", "fog-1", "conductor.program.json")
    });
  });

  it("rejects a blank group id", () => {
    expect(() => conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "  " })).toThrow(
      /require a fanOutGroupId/
    );
  });

  it("derives the same layout beside a custom manifest path", () => {
    const manifestPath = join(root, "custom", "spot", "manifest.json");
    const paths = conductorPathsForManifest(manifestPath);
    expect(paths).toEqual({
      dir: join(root, "custom", "spot"),
      manifestPath,
      journalPath: join(root, "custom", "spot", "conductor.journal.jsonl"),
      controlPath: join(root, "custom", "spot", "conductor.control.json"),
      pidPath: join(root, "custom", "spot", "conductor.pid"),
      cleanupPidPath: join(root, "custom", "spot", "conductor.cleanup.pid"),
      programRunPath: join(root, "custom", "spot", "conductor.program.json")
    });
  });
});

describe("control file codec", () => {
  it("normalizes an absent file and a v1 halt request to v2", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "fog-1" });
    expect(readConductorControl(paths.controlPath)).toEqual({ v: 2 });
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(
      paths.controlPath,
      JSON.stringify({ halt: { reason: "operator stop", requestedAt: "2026-07-04T10:00:00.000Z" } }),
      "utf8"
    );
    expect(readConductorControl(paths.controlPath)).toEqual({
      v: 2,
      halt: { reason: "operator stop", requestedAt: "2026-07-04T10:00:00.000Z" }
    });
  });

  it("preserves a complete v2 consumption tombstone", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "consumed" });
    writeConductorControl(paths.controlPath, {
      v: 2,
      halt: {
        reason: "operator stop",
        requestedAt: "2026-07-04T10:00:00.000Z",
        consumedAt: "2026-07-04T10:00:01.000Z",
        consumedBy: { pid: 42, startedAt: "2026-07-04T09:59:59.000Z", generation: 3 },
        disposition: "obeyed"
      }
    });

    expect(readConductorControl(paths.controlPath)).toEqual({
      v: 2,
      halt: {
        reason: "operator stop",
        requestedAt: "2026-07-04T10:00:00.000Z",
        consumedAt: "2026-07-04T10:00:01.000Z",
        consumedBy: { pid: 42, startedAt: "2026-07-04T09:59:59.000Z", generation: 3 },
        disposition: "obeyed"
      }
    });
  });

  it.each([["{"], ["null"], ["{}"], ['{"halt":{}}'], ['{"halt":{"reason":1}}']])(
    "degrades malformed control content %j to v2 empty instead of throwing",
    (content) => {
      const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "fog-1" });
      writeConductorControl(paths.controlPath, { v: 2 });
      writeFileSync(paths.controlPath, content, "utf8");
      expect(readConductorControl(paths.controlPath)).toEqual({ v: 2 });
    }
  );

  it("reads an unknown control version through the v1-compatible shape", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "future" });
    writeConductorControl(paths.controlPath, { halt: { reason: "stop", requestedAt: "2026-07-04T10:00:00.000Z" } });
    const future = JSON.parse(readFileSync(paths.controlPath, "utf8")) as Record<string, unknown>;
    future.v = 99;
    writeFileSync(paths.controlPath, JSON.stringify(future), "utf8");

    expect(readConductorControl(paths.controlPath)).toEqual({
      v: 2,
      halt: { reason: "stop", requestedAt: "2026-07-04T10:00:00.000Z" }
    });
  });

  it("stamps a halt exactly once using a durable mode-0600 write", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "stamp" });
    const requestedAt = "2026-07-04T10:00:00.000Z";
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt } });
    const stamp = {
      requestedAt,
      consumedAt: "2026-07-04T10:00:01.000Z",
      consumedBy: { pid: 42, startedAt: "2026-07-04T09:59:59.000Z", generation: 2 },
      disposition: "obeyed" as const
    };

    expect(stampHaltConsumed(paths.controlPath, stamp)).toBe("consumed");
    expect(stampHaltConsumed(paths.controlPath, { ...stamp, consumedAt: "2026-07-04T10:00:02.000Z" })).toBe("already-consumed");
    expect(readConductorControl(paths.controlPath).halt?.consumedAt).toBe(stamp.consumedAt);
    expect(statSync(paths.controlPath).mode & 0o777).toBe(0o600);
  });
});

describe("program run artifact", () => {
  it("persists only a canonical full base commit", () => {
    const path = join(root, "conductor.program.json");
    const baseCommit = "a".repeat(40);
    writeConductorProgramRun(path, {
      programPath: join(root, "program.mjs"),
      baseCommit,
      repoRoot: root
    });
    expect(readConductorProgramRun(path)?.baseCommit).toBe(baseCommit);
    expect(() => writeConductorProgramRun(path, {
      programPath: join(root, "program.mjs"),
      baseCommit: "abc123",
      repoRoot: root
    })).toThrow(/full commit SHA/);
  });

  it("fails closed when a stored program boundary is abbreviated", () => {
    const path = join(root, "conductor.program.json");
    writeFileSync(path, JSON.stringify({
      programPath: join(root, "program.mjs"),
      baseCommit: "abc123",
      repoRoot: root
    }), "utf8");
    expect(readConductorProgramRun(path)).toBeUndefined();
  });
});

describe("program run artifact loss semantics", () => {
  const run = () => ({ programPath: join(root, "program.mjs"), baseCommit: "b".repeat(40), repoRoot: root, argsJson: "{\"wave\":2}" });

  it.each([
    ["emptied (the name survived, the content did not)", ""],
    ["cut short", '{\n  "programPath": "/x/program.mjs",\n  "baseCom'],
    ["whole JSON of another shape", "[]"]
  ])("reads a record that is %s as no usable record, never as a partial one", (_label, torn) => {
    const path = join(root, "conductor.program.json");
    writeFileSync(path, torn, "utf8");
    expect(readConductorProgramRun(path)).toBeUndefined();
  });

  it("round-trips every recorded field and replaces a torn record whole", () => {
    const path = join(root, "conductor.program.json");
    writeFileSync(path, '{"programPath":', "utf8");
    writeConductorProgramRun(path, run());
    expect(readConductorProgramRun(path)).toEqual(run());
  });

  it("stages under a name no other writer of this process id can share, and leaves none behind", () => {
    const path = join(root, "conductor.program.json");
    // The name the record used to stage under: one per process id.
    const pidOnlyStaging = `${path}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another writer's staging bytes", "utf8");

    writeConductorProgramRun(path, run());

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
    expect(readConductorProgramRun(path)?.baseCommit).toBe("b".repeat(40));
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([`conductor.program.json.${process.pid}.tmp`]);
  });

  it("leaves an existing record untouched when the new one is refused", () => {
    const path = join(root, "conductor.program.json");
    writeConductorProgramRun(path, run());
    expect(() => writeConductorProgramRun(path, { ...run(), baseCommit: "abc123" })).toThrow(/full commit SHA/);
    expect(readConductorProgramRun(path)).toEqual(run());
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("journal fs + attention snapshot", () => {
  const policy = parseConductorPolicy({});
  const meta: ConductorJournalEntry = {
    v: 1,
    kind: "meta",
    at: "2026-07-04T10:00:00.000Z",
    group: {
      fanOutGroupId: "fog-1",
      workspaceId: "ws-1",
      actorId: "actor-1",
      surface: "claude-code"
    },
    policy,
    manifestPath: "/tmp/manifest.json"
  };
  const events: ConductorEvent[] = [
    { kind: "lanes-registered", at: "2026-07-04T10:00:01.000Z", lanes: [{ laneId: "lane-a", taskId: "task-a" }] },
    { kind: "question", at: "2026-07-04T10:01:00.000Z", taskId: "task-a", messageId: "msg-1", body: "which base?" },
    { kind: "question-resolved", at: "2026-07-04T10:02:00.000Z", messageId: "msg-1" },
    { kind: "completion", at: "2026-07-04T10:03:00.000Z", taskId: "task-a", runStatus: "failed" }
  ];

  function writeJournal(journalPath: string): void {
    appendConductorJournalEntry(journalPath, meta);
    for (const event of events) {
      appendConductorJournalEntry(journalPath, { v: 1, kind: "event", at: event.at, event });
    }
  }

  it("appends one JSON line per entry and reads them back", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "fog-1" });
    writeJournal(paths.journalPath);
    const lines = readConductorJournalLines(paths.journalPath).filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(1 + events.length);
    expect(JSON.parse(lines[0]!)).toMatchObject({ kind: "meta", v: 1 });
    expect(statSync(paths.journalPath).mode & 0o777).toBe(0o600);
  });

  it("starts a fresh JSON line when appending after a torn tail", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "torn-tail" });
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.journalPath, '{"v":1,"kind":"event"', "utf8");

    appendConductorJournalEntry(paths.journalPath, meta);

    const lines = readConductorJournalLines(paths.journalPath);
    expect(lines[0]).toBe('{"v":1,"kind":"event"');
    expect(JSON.parse(lines[1]!)).toMatchObject({ kind: "meta", v: 1 });
  });

  it("reads an absent journal as empty", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "missing" });
    expect(readConductorJournalLines(paths.journalPath)).toEqual([]);
    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    expect(snapshot).toMatchObject({ state: undefined, openAttention: [], eventCount: 0, finished: false });
  });

  it("folds the journal into open/resolved attention without needing the daemon", () => {
    const paths = conductorPathsForGroup({ cacheDir: root, fanOutGroupId: "fog-1" });
    writeJournal(paths.journalPath);
    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    expect(snapshot.eventCount).toBe(events.length);
    expect(snapshot.warnings).toEqual([]);
    // The failed lane finished the (single-lane) fleet: completed summary + lane-failed stay open.
    expect(snapshot.finished).toBe(true);
    expect(snapshot.openAttention.map((item) => item.kind).sort()).toEqual(["completed", "lane-failed"]);
    expect(snapshot.resolvedAttention).toEqual([
      expect.objectContaining({ kind: "question", messageId: "msg-1", resolvedAt: "2026-07-04T10:02:00.000Z" })
    ]);
    expect(snapshot.state!.lanes["lane-a"]!.runStatus).toBe("failed");
  });
});

describe("conductor policy parsing", () => {
  it("accepts maxConcurrentLanes and rejects widening typos", () => {
    expect(parseConductorPolicy({ maxConcurrentLanes: 3 }).maxConcurrentLanes).toBe(3);
    expect(parseConductorPolicy({}).maxConcurrentLanes).toBeUndefined();
    expect(() => parseConductorPolicy({ maxConcurrentLanes: 0 })).toThrow(/maxConcurrentLanes must be between 1 and 50/);
    expect(() => parseConductorPolicy({ maxConcurrentLanes: 51 })).toThrow(/maxConcurrentLanes must be between 1 and 50/);
  });
});

describe("buildConductorDaemonArgv", () => {
  it("builds the hidden daemon verb argv with optional flags", () => {
    expect(
      buildConductorDaemonArgv({
        manifestPath: "/m.json",
        policyPath: "/p.json",
        workspaceId: "ws-1",
        projectId: "proj-1",
        actorId: "actor-1",
        surface: "codex",
        resume: true
      })
    ).toEqual([
      "fleet",
      "conductor-daemon",
      "--manifest",
      "/m.json",
      "--workspace",
      "ws-1",
      "--policy",
      "/p.json",
      "--project",
      "proj-1",
      "--actor",
      "actor-1",
      "--surface",
      "codex",
      "--resume"
    ]);
    expect(buildConductorDaemonArgv({
      manifestPath: "/m.json",
      workspaceId: "ws-1",
      actorId: "actor-1",
      surface: "hermes"
    })).toEqual([
      "fleet",
      "conductor-daemon",
      "--manifest",
      "/m.json",
      "--workspace",
      "ws-1",
      "--actor",
      "actor-1",
      "--surface",
      "hermes"
    ]);
  });

  it("rejects missing actors and unknown surfaces instead of emitting an identity-less daemon argv", () => {
    expect(() => buildConductorDaemonArgv({
      manifestPath: "/m.json",
      workspaceId: "ws-1",
      actorId: "  ",
      surface: "codex"
    })).toThrow(/requires an authenticated actorId/);
    expect(() => buildConductorDaemonArgv({
      manifestPath: "/m.json",
      workspaceId: "ws-1",
      actorId: "actor-1",
      surface: "unknown-surface" as never
    })).toThrow(/Unknown surface/);
  });
});

describe("fleet conductor gap resync", () => {
  it("rebuilds lane task and pending-question rows through task-status point reads", async () => {
    class CountingStore extends InMemoryHubStore {
      pointReads = 0;

      override async readWorkflowTaskPoint(input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) {
        this.pointReads += 1;
        return await super.readWorkflowTaskPoint(input);
      }
    }

    const store = new CountingStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      instructions: "Reconcile the lane after a proven run-event gap.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-07-04T10:00:00.000Z"
    });
    const staleSnapshot = {
      ...store.snapshot(),
      delegationMessages: []
    };
    const asked = store.askDelegationQuestion({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Use task-status truth?",
      now: "2026-07-04T10:01:00.000Z"
    });
    store.completeWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      taskId: delegated.task.id,
      status: "succeeded",
      now: "2026-07-04T10:02:00.000Z"
    });

    const rebuilt = await rederiveFleetLaneDatasetFromTaskStatus({
      store,
      dataset: staleSnapshot,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      taskIds: [delegated.task.id]
    });

    expect(store.pointReads).toBe(1);
    expect(rebuilt.workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("succeeded");
    expect(rebuilt.delegationMessages.find((message) => message.id === asked.message.id)?.status).toBe("pending");
  });
});

it("raises current failure ahead of earlier questions without dropping suppressed attention", () => {
  const journalPath = join(root, "ranked.jsonl");
  appendConductorJournalEntry(journalPath, {
    v: 1, kind: "meta", at: "2026-10-03T10:00:00.000Z", manifestPath: "/tmp/fixture-manifest.json",
    group: { fanOutGroupId: "ranked", workspaceId: "ws_test", actorId: "actor_test", surface: "codex" }, policy: parseConductorPolicy({})
  });
  const events: ConductorEvent[] = [
    { kind: "lanes-registered", at: "2026-10-03T10:00:00.000Z", lanes: [{ laneId: "a", taskId: "a" }] },
    { kind: "question", at: "2026-10-03T10:01:00.000Z", taskId: "a", messageId: "old", body: "Which channel?" },
    { kind: "attention-raised", at: "2026-10-03T11:00:00.000Z", attentionKind: "gate-failed", subject: "failure", summary: "Gate failed" },
    { kind: "attention-raised", at: "2026-10-03T11:01:00.000Z", attentionKind: "lane-uncommitted-work-kill-suppressed", subject: "suppressed", summary: "Uncommitted work kept alive" }
  ];
  for (const event of events) appendConductorJournalEntry(journalPath, { v: 1, kind: "event", at: event.at, event });
  expect(readConductorAttentionSnapshot(journalPath).openAttention.map((item) => item.kind))
    .toEqual(["gate-failed", "question", "lane-uncommitted-work-kill-suppressed"]);
});
