import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { normalizeRuntimeFlags } from "../src/dispatch/helpers.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

// GPFW2-TASKID-OVERRIDE: inside a fleet lane SERAI_TASK_ID is always set, and normalizeRuntimeFlags
// folds it into flags.taskId. A task verb that read `flags.taskId ? ... : <explicit target>` then
// let the AMBIENT lane id beat an explicit positional or --resourceId, so a lane that noted on (or
// completed) ANOTHER task silently wrote to its own. These tests drive the handler exactly the way
// the dispatcher does: raw oclif argv plus normalizeRuntimeFlags-normalized flags.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

interface Seeded {
  store: InMemoryHubStore;
  laneTaskId: string;
  otherTaskId: string;
}

function seed(): Seeded {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegate = (instructions: string, claim: string) => store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions,
    assignedActorId: ACTOR,
    assignedSurface: "codex",
    laneClaims: [claim]
  }).task.id;
  const laneTaskId = delegate("The lane's own task (the ambient SERAI_TASK_ID).", "apps/cli/src/lane-own.ts");
  const otherTaskId = delegate("Another task the lane targets explicitly.", "apps/cli/src/other-task.ts");
  // The dispatcher reads SERAI_TASK_ID from process.env; stub it the way a lane spawn does.
  vi.stubEnv("SERAI_TASK_ID", laneTaskId);
  return { store, laneTaskId, otherTaskId };
}

async function run(
  store: InMemoryHubStore,
  command: string,
  argv: string[],
  rawFlags: Record<string, unknown>
): Promise<unknown> {
  // Only SERAI_TASK_ID matters for the ambient fold; keep the rest of the host env out of it.
  const flags = normalizeRuntimeFlags({ surface: "codex", ...rawFlags }, { SERAI_TASK_ID: process.env.SERAI_TASK_ID });
  return handleDelegationCommand({
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv,
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  });
}

function taskStatus(store: InMemoryHubStore, taskId: string): string | undefined {
  return store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId })?.status;
}

function laneClaims(store: InMemoryHubStore, taskId: string): string[] | undefined {
  return store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId })?.laneClaims;
}

function progressNotes(store: InMemoryHubStore, taskId: string): string[] {
  const task = store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId });
  return store.snapshot().runEvents
    .filter((event) => event.runId === task?.runId && event.eventType === "DelegationProgressNoted")
    .map((event) => String((event.metadata as { note?: unknown } | undefined)?.note ?? ""));
}

/**
 * One row per task verb that accepts an explicit target. `explicit` builds the argv/flags that
 * name `target` the way an operator types it; `ambient` builds the same verb with NO explicit id;
 * `landedOn` reports which task the call actually acted on (from the result or the store).
 */
interface VerbCase {
  command: string;
  spelling: string;
  explicit: (target: string) => { argv: string[]; flags: Record<string, unknown> };
  ambient: () => { argv: string[]; flags: Record<string, unknown> };
  landedOn: (seeded: Seeded, result: unknown) => string | undefined;
}

function whichTask(seeded: Seeded, predicate: (taskId: string) => boolean): string | undefined {
  const hits = [seeded.laneTaskId, seeded.otherTaskId].filter(predicate);
  return hits.length === 1 ? hits[0] : hits.length === 0 ? undefined : "both";
}

const VERBS: VerbCase[] = [
  {
    command: "task:note",
    spelling: "hub task note <taskId> --content x",
    explicit: (target) => ({ argv: ["task", "note", target, "--content", "explicit note"], flags: { content: "explicit note" } }),
    ambient: () => ({ argv: ["task", "note", "--content", "explicit note"], flags: { content: "explicit note" } }),
    landedOn: (seeded) => whichTask(seeded, (taskId) => progressNotes(seeded.store, taskId).includes("explicit note"))
  },
  {
    command: "task:ask",
    spelling: "hub task ask <taskId> --question q",
    explicit: (target) => ({
      argv: ["task", "ask", target, "--question", "Which lane owns this?", "--defaultAnswer", "mine"],
      flags: { question: "Which lane owns this?", defaultAnswer: "mine" }
    }),
    ambient: () => ({
      argv: ["task", "ask", "--question", "Which lane owns this?", "--defaultAnswer", "mine"],
      flags: { question: "Which lane owns this?", defaultAnswer: "mine" }
    }),
    landedOn: (_seeded, result) => (result as { message?: { taskId?: string } }).message?.taskId
  },
  {
    command: "task:advise",
    spelling: "hub task advise <taskId> --guidance g",
    explicit: (target) => ({ argv: ["task", "advise", target, "--guidance", "use the keyed read"], flags: { guidance: "use the keyed read" } }),
    ambient: () => ({ argv: ["task", "advise", "--guidance", "use the keyed read"], flags: { guidance: "use the keyed read" } }),
    landedOn: (_seeded, result) => (result as { message?: { taskId?: string } }).message?.taskId
  },
  {
    command: "task:brief",
    spelling: "hub task brief <taskId>",
    explicit: (target) => ({ argv: ["task", "brief", target], flags: {} }),
    ambient: () => ({ argv: ["task", "brief"], flags: {} }),
    landedOn: (_seeded, result) => (result as { taskId?: string }).taskId
  },
  {
    command: "task:claims-widen",
    spelling: "hub task claims-widen <taskId> --add p",
    explicit: (target) => ({ argv: ["task", "claims-widen", target, "--add", "apps/cli/src/widened.ts"], flags: { add: "apps/cli/src/widened.ts" } }),
    ambient: () => ({ argv: ["task", "claims-widen", "--add", "apps/cli/src/widened.ts"], flags: { add: "apps/cli/src/widened.ts" } }),
    landedOn: (seeded) => whichTask(seeded, (taskId) => laneClaims(seeded.store, taskId)?.includes("apps/cli/src/widened.ts") === true)
  },
  {
    command: "task-status",
    spelling: "hub task-status --resourceId <taskId>",
    explicit: (target) => ({ argv: ["task-status", "--resourceId", target], flags: { resourceId: target } }),
    ambient: () => ({ argv: ["task-status"], flags: {} }),
    landedOn: (_seeded, result) => (result as { task?: { id?: string } }).task?.id
  },
  {
    command: "task-claim",
    spelling: "hub task-claim --resourceId <taskId>",
    explicit: (target) => ({ argv: ["task-claim", "--resourceId", target], flags: { resourceId: target } }),
    ambient: () => ({ argv: ["task-claim"], flags: {} }),
    landedOn: (seeded) => whichTask(seeded, (taskId) => taskStatus(seeded.store, taskId) === "running")
  },
  {
    command: "task-complete",
    spelling: "hub task-complete --resourceId <taskId>",
    explicit: (target) => ({ argv: ["task-complete", "--resourceId", target, "--result", "done"], flags: { resourceId: target, result: "done" } }),
    ambient: () => ({ argv: ["task-complete", "--result", "done"], flags: { result: "done" } }),
    landedOn: (seeded) => whichTask(seeded, (taskId) => taskStatus(seeded.store, taskId) === "succeeded")
  },
  {
    command: "task-cancel",
    spelling: "hub task-cancel --resourceId <taskId>",
    explicit: (target) => ({ argv: ["task-cancel", "--resourceId", target, "--reason", "superseded"], flags: { resourceId: target, reason: "superseded" } }),
    ambient: () => ({ argv: ["task-cancel", "--reason", "superseded"], flags: { reason: "superseded" } }),
    landedOn: (seeded) => whichTask(seeded, (taskId) => taskStatus(seeded.store, taskId) === "cancelled")
  }
];

describe("explicit task targets beat the ambient SERAI_TASK_ID", () => {
  it.each(VERBS.map((verb) => [verb.spelling, verb] as const))("%s acts on the named task, not the lane's own", async (_label, verb) => {
    const seeded = seed();
    const { argv, flags } = verb.explicit(seeded.otherTaskId);
    const result = await run(seeded.store, verb.command, argv, flags);
    expect(verb.landedOn(seeded, result)).toBe(seeded.otherTaskId);
  });

  it.each(VERBS.map((verb) => [verb.command, verb] as const))("%s with no explicit id still falls back to SERAI_TASK_ID", async (_label, verb) => {
    const seeded = seed();
    const { argv, flags } = verb.ambient();
    const result = await run(seeded.store, verb.command, argv, flags);
    expect(verb.landedOn(seeded, result)).toBe(seeded.laneTaskId);
  });

  it("an explicit --taskId still wins over the ambient id (pinned: it already did)", async () => {
    const seeded = seed();
    await run(seeded.store, "task:note", ["task", "note", "--taskId", seeded.otherTaskId, "--content", "flagged"], {
      taskId: seeded.otherTaskId,
      content: "flagged"
    });
    expect(progressNotes(seeded.store, seeded.otherTaskId)).toContain("flagged");
    expect(progressNotes(seeded.store, seeded.laneTaskId)).not.toContain("flagged");
  });

  it("the --taskId=<id> spelling counts as explicit too", async () => {
    const seeded = seed();
    await run(seeded.store, "task-complete", ["task-complete", `--taskId=${seeded.otherTaskId}`], { taskId: seeded.otherTaskId });
    expect(taskStatus(seeded.store, seeded.otherTaskId)).toBe("succeeded");
    expect(taskStatus(seeded.store, seeded.laneTaskId)).not.toBe("succeeded");
  });

  it("an explicit --taskId keeps precedence over --resourceId (pinned: unchanged)", async () => {
    const seeded = seed();
    await run(seeded.store, "task-complete", ["task-complete", "--taskId", seeded.laneTaskId, "--resourceId", seeded.otherTaskId], {
      taskId: seeded.laneTaskId,
      resourceId: seeded.otherTaskId
    });
    expect(taskStatus(seeded.store, seeded.laneTaskId)).toBe("succeeded");
    expect(taskStatus(seeded.store, seeded.otherTaskId)).not.toBe("succeeded");
  });

  it("an explicit --taskId keeps precedence over a positional (pinned: unchanged)", async () => {
    const seeded = seed();
    await run(seeded.store, "task:note", ["task", "note", seeded.laneTaskId, "--taskId", seeded.otherTaskId, "--content", "both named"], {
      taskId: seeded.otherTaskId,
      content: "both named"
    });
    expect(progressNotes(seeded.store, seeded.otherTaskId)).toContain("both named");
    expect(progressNotes(seeded.store, seeded.laneTaskId)).not.toContain("both named");
  });

  it("an empty --taskId value is not an explicit target", async () => {
    const seeded = seed();
    await run(seeded.store, "task-complete", ["task-complete", "--taskId", "", "--resourceId", seeded.otherTaskId], {
      taskId: "",
      resourceId: seeded.otherTaskId
    });
    expect(taskStatus(seeded.store, seeded.otherTaskId)).toBe("succeeded");
    expect(taskStatus(seeded.store, seeded.laneTaskId)).not.toBe("succeeded");
  });

  it("without SERAI_TASK_ID and without an explicit id the verbs still refuse", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.stubEnv("SERAI_TASK_ID", "");
    await expect(run(store, "task-complete", ["task-complete"], {})).rejects.toThrow(/task-complete requires --taskId or --resourceId/);
    await expect(run(store, "task:note", ["task", "note", "--content", "x"], { content: "x" })).rejects.toThrow(/task note requires --taskId/);
  });
});

describe("the retarget note", () => {
  it("prints one stderr line in human mode when the explicit target differs from SERAI_TASK_ID", async () => {
    const seeded = seed();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await run(seeded.store, "task:note", ["task", "note", seeded.otherTaskId, "--content", "human"], { content: "human" });
    const lines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((chunk) => chunk.includes("SERAI_TASK_ID"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(seeded.otherTaskId);
    expect(lines[0]).toContain(seeded.laneTaskId);
    expect(lines[0]!.endsWith("\n")).toBe(true);
  });

  it("stays silent in --json mode (the JSON contract is unchanged)", async () => {
    const seeded = seed();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await run(seeded.store, "task-complete", ["task-complete", "--resourceId", seeded.otherTaskId, "--json"], {
      resourceId: seeded.otherTaskId,
      json: true
    });
    expect(taskStatus(seeded.store, seeded.otherTaskId)).toBe("succeeded");
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).filter((chunk) => chunk.includes("SERAI_TASK_ID"))).toEqual([]);
  });

  it("stays silent when the explicit target IS the lane's own task", async () => {
    const seeded = seed();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await run(seeded.store, "task:note", ["task", "note", seeded.laneTaskId, "--content", "own"], { content: "own" });
    expect(progressNotes(seeded.store, seeded.laneTaskId)).toContain("own");
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).filter((chunk) => chunk.includes("SERAI_TASK_ID"))).toEqual([]);
  });

  it("stays silent when the call falls back to the ambient id", async () => {
    const seeded = seed();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await run(seeded.store, "task:note", ["task", "note", "--content", "ambient"], { content: "ambient" });
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).filter((chunk) => chunk.includes("SERAI_TASK_ID"))).toEqual([]);
  });
});
