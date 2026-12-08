import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  createEmptyDataset,
  InMemoryHubStore,
  isStoreTemporarilyUnavailableError,
  JsonlHubStore,
  persistMirrorSnapshot,
  StoreTemporarilyUnavailableError
} from "@serai/core";
import {
  defaultTaskAskIdempotencyKey,
  handleDelegationCommand,
  isDelegationTransientRetryError,
  withDelegationTransientRetry
} from "../src/handlers/delegation.js";
import { resolveStoreForCommand, runtimeStore } from "../src/runtime-store.js";
import {
  beginIdempotencyKeyCapture,
  consumeDeclaredIdempotencyKey,
  executeWithHonestWrites
} from "../src/dispatch/honest-writes.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const tempDirs: string[] = [];

function tempMirrorDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-delegation-handler-mirror-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  resolveStoreForCommand({ command: "not-a-command", liveStore: new InMemoryHubStore(createEmptyDataset()) });
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function handlerInput(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown>,
  argv: string[] = ["node", "hub", command]
) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv,
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  };
}

function contractedLaneFlags(content: string) {
  return {
    content,
    surface: "codex",
    assignedActor: ACTOR,
    assignedSurface: "codex",
    laneRole: "executor",
    laneClaims: "apps/cli/src/handlers/delegation.ts,apps/cli/test/delegation-handler.test.ts"
  };
}

function successfulExecutorResult() {
  return JSON.stringify({
    summary: "done",
    commands: ["pnpm --filter @serai/cli test -- delegation-handler.test.ts"],
    touchedFiles: ["apps/cli/src/handlers/delegation.ts"],
    diagnostics: [
      {
        command: "pnpm --filter @serai/cli test -- delegation-handler.test.ts",
        scope: "apps/cli/src/handlers/delegation.ts",
        status: "passed",
        evidenceRef: "apps/cli/test/delegation-handler.test.ts"
      }
    ],
    evidenceRefs: ["apps/cli/test/delegation-handler.test.ts"],
    verificationStatus: "passed"
  });
}

describe("handleDelegationCommand", () => {
  describe("strict stored-envelope preflight", () => {
    const refusal = /^Strict mode refuses values that exceed the stored task string size cap\.$/;
    const overCap = "x".repeat(801);

    it("refuses delegate and delegate-batch before any store write", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const beforeDelegate = JSON.stringify(store.snapshot());
      await expect(handleDelegationCommand(handlerInput(store, "delegate", {
        ...contractedLaneFlags(overCap), strict: true
      }))).rejects.toThrow(refusal);
      expect(JSON.stringify(store.snapshot())).toBe(beforeDelegate);

      const lanesPath = join(tempMirrorDir(), "lanes.json");
      writeFileSync(lanesPath, JSON.stringify([{ content: "ok" }, { content: overCap }]));
      const beforeBatch = JSON.stringify(store.snapshot());
      await expect(handleDelegationCommand(handlerInput(store, "delegate-batch", {
        file: lanesPath, surface: "codex", strict: true
      }))).rejects.toThrow(refusal);
      expect(JSON.stringify(store.snapshot())).toBe(beforeBatch);
    });

    it("refuses task-complete and lane done before their terminal store writes", async () => {
      for (const command of ["task-complete", "lane:done"] as const) {
        const store = new InMemoryHubStore(createDemoDataset());
        const seeded = await handleDelegationCommand(handlerInput(store, "delegate", contractedLaneFlags("strict completion"))) as { task: { id: string } };
        const taskId = seeded.task.id;
        const before = JSON.stringify(store.snapshot());
        await expect(handleDelegationCommand(handlerInput(store, command, {
          taskId, surface: "codex", strict: true, input: JSON.stringify({ summary: overCap })
        }))).rejects.toThrow(refusal);
        expect(JSON.stringify(store.snapshot())).toBe(before);
      }
    });

    it("accepts empty and boundary-length strings and leaves malformed JSON validation unchanged", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        ...contractedLaneFlags("x".repeat(800)), strict: true, input: JSON.stringify({ empty: "" })
      })) as { task: { id: string } };
      expect(delegated.task.id).toBeTruthy();
      await expect(handleDelegationCommand(handlerInput(store, "delegate", {
        ...contractedLaneFlags("ok"), strict: true, input: "{"
      }))).rejects.toThrow(/^--input must be a JSON object\.$/);
    });
  });

  it("persists validated delegation dependencies and rejects unknown task ids", async () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const run = store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", title: "deps" }).run;
    const producer = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Produce input", surface: "codex", runId: run.id, idempotencyKey: "dependency-producer"
    })) as { task: { id: string } };
    const consumer = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Consume input", surface: "codex", runId: run.id, dependsOn: producer.task.id
    })) as { task: { metadata?: Record<string, unknown> } };

    expect(consumer.task.metadata?.dependsOn).toEqual([producer.task.id]);
    await expect(handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Bad dependency", surface: "codex", runId: run.id, dependsOn: "missing-task"
    }))).rejects.toThrow(/Invalid delegation dependsOn: unknown dependency 'missing-task'/);
    await expect(handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Produce input", surface: "codex", runId: run.id,
      idempotencyKey: "dependency-producer", dependsOn: producer.task.id
    }))).rejects.toThrow(/Invalid delegation dependsOn: dependency cycle/);
  });

  it("renders task-status timeouts as typed retryable failures, never not-found", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.readWorkflowTaskPoint = async () => ({
      state: "unavailable",
      committed: false,
      retryable: true,
      failure: "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists."
    });

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: "12345678-1234-4234-8234-123456789abc",
      json: true,
      surface: "codex"
    }));

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(result).not.toMatchObject({ state: "absent" });
    expect((result as { failure?: string }).failure).not.toMatch(/not found/i);
    expect(process.exitCode).toBe(1);
  });

  it("gives truncated task ids full-uuid guidance only after an authoritative absence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.readWorkflowTaskPoint = async () => ({ state: "absent" });

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: "12345678",
      json: true,
      surface: "codex"
    })) as { state: string; failure?: string };

    expect(result.state).toBe("absent");
    expect(result.failure).toMatch(/full 36-character task UUID/i);
    expect(process.exitCode).toBe(1);
  });

  it("renders messages and a brief from authoritative point data when the selected snapshot is fresh-but-stale", async () => {
    const mirrorDir = tempMirrorDir();
    const store = new JsonlHubStore(createDemoDataset(), join(mirrorDir, "authoritative.jsonl"));
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Render the fresh task through the authoritative seam.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Can the handler see this fresh message?"
    });
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
    let pointReads = 0;
    const readPoint = store.readWorkflowTaskPoint.bind(store);
    store.readWorkflowTaskPoint = async (input) => {
      pointReads += 1;
      return readPoint(input);
    };
    const resolution = resolveStoreForCommand({
      command: "task:messages",
      workspaceId: WS,
      projectId: PROJECT,
      mirrorDir,
      liveStore: store
    });

    expect(resolution.servedFromMirror).toBe(true);

    const messages = await handleDelegationCommand(handlerInput(runtimeStore as InMemoryHubStore, "task:messages", {
      taskId: delegated.task.id,
      surface: "codex"
    })) as { messages: Array<{ id: string }> };
    const brief = await handleDelegationCommand(handlerInput(runtimeStore as InMemoryHubStore, "task:brief", {
      taskId: delegated.task.id,
      surface: "codex"
    })) as { taskId: string; brief: string };

    expect(messages.messages.map((message) => message.id)).toEqual([asked.message.id]);
    expect(brief.taskId).toBe(delegated.task.id);
    expect(brief.brief).toContain("Render the fresh task through the authoritative seam.");
    expect(pointReads).toBe(2);
  });

  it("refreshes a non-empty mirror message list through the routed authoritative point read", async () => {
    const mirrorDir = tempMirrorDir();
    const dataset = createDemoDataset();
    dataset.actors.push({
      ...dataset.actors.find((actor) => actor.id === "agent_claude_code")!,
      id: "agent_editor",
      ownerId: "user_ayse",
      label: "Editor",
      displayName: "Editor"
    });
    const store = new JsonlHubStore(dataset, join(mirrorDir, "authoritative-nonempty.jsonl"));
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Keep task messages fresh after the mirror has a non-empty result.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const first = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This question is already mirrored.",
      now: "2026-08-20T01:00:00.000Z"
    });
    persistMirrorSnapshot(mirrorDir, store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    store.answerDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_editor",
      surface: "claude-code",
      messageId: first.message.id,
      answer: "Use the live answer, not the mirrored pending state.",
      now: "2026-08-20T01:00:00.500Z"
    });
    const second = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This question landed after the mirror snapshot.",
      now: "2026-08-20T01:00:01.000Z"
    });
    const guidance = store.issueDelegationGuidance({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This guidance also landed after the mirror snapshot.",
      now: "2026-08-20T01:00:02.000Z"
    });
    let pointReads = 0;
    const readPoint = store.readWorkflowTaskPoint.bind(store);
    store.readWorkflowTaskPoint = async (input) => {
      pointReads += 1;
      return readPoint(input);
    };
    const resolution = resolveStoreForCommand({
      command: "task:messages",
      workspaceId: WS,
      projectId: PROJECT,
      mirrorDir,
      liveStore: store
    });

    expect(resolution.servedFromMirror).toBe(true);

    const result = await handleDelegationCommand(handlerInput(runtimeStore as InMemoryHubStore, "task:messages", {
      taskId: delegated.task.id,
      status: "pending,answered",
      surface: "codex"
    })) as { messages: Array<{ id: string; kind: string; status: string }> };

    expect(result.messages).toEqual([
      expect.objectContaining({ id: first.message.id, kind: "question", status: "answered" }),
      expect.objectContaining({ id: second.message.id, kind: "question", status: "pending" }),
      expect.objectContaining({ id: guidance.message.id, kind: "guidance", status: "pending" })
    ]);
    expect(pointReads).toBe(1);
  });

  it("keeps a mirror miss retryable when no recognized system-of-record backend exists", async () => {
    const mirrorDir = tempMirrorDir();
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
    const emptyFallback = new InMemoryHubStore(createEmptyDataset());
    const pointRead = vi.spyOn(emptyFallback, "readWorkflowTaskPoint");
    const missingTaskId = "00000000-0000-4000-8000-00000000dead";
    const resolution = resolveStoreForCommand({
      command: "task:messages",
      workspaceId: WS,
      projectId: PROJECT,
      mirrorDir,
      liveStore: emptyFallback
    });

    expect(resolution.servedFromMirror).toBe(true);
    let thrown: unknown;
    try {
      await handleDelegationCommand(handlerInput(runtimeStore as InMemoryHubStore, "task:messages", {
        taskId: missingTaskId,
        surface: "codex"
      }));
    } catch (error) {
      thrown = error;
    }

    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).toMatch(/no recognized system-of-record backend/i);
    expect((thrown as Error).message).not.toMatch(/not found in scope/i);
    expect(pointRead).not.toHaveBeenCalled();
  });

  it("keeps AUTH_LIVE_METHODS routed to the live store on a mirror-served command", async () => {
    const mirrorDir = tempMirrorDir();
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
    const liveStore = new InMemoryHubStore(createEmptyDataset());
    const listEnrollments = vi.spyOn(liveStore, "listAgentEnrollments");
    const resolution = resolveStoreForCommand({
      command: "tasks-list",
      workspaceId: WS,
      projectId: PROJECT,
      mirrorDir,
      liveStore
    });

    expect(resolution.servedFromMirror).toBe(true);
    await expect(runtimeStore.listAgentEnrollments({ workspaceId: WS })).resolves.toEqual([]);
    expect(listEnrollments).toHaveBeenCalledOnce();
  });

  it("delegates a task and lists it through the assigned actor queue", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Review the CLI delegation carve.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string; status: string }; delegation: { taskId: string } };

    expect(delegated.task.status).toBe("waiting_agent");
    expect(delegated.delegation.taskId).toBe(delegated.task.id);

    const listed = await handleDelegationCommand(handlerInput(store, "tasks:list", {
      surface: "codex"
    })) as { tasks: Array<{ id: string }> };

    expect(listed.tasks.map((task) => task.id)).toContain(delegated.task.id);
  });

  // G227: the inbox answered only "what is waiting for ME", and silently swallowed a
  // --status the caller typed. Both made "what tasks are open?" unanswerable.
  describe("tasks-list scope and status honesty (G227)", () => {
    async function seedTwoInboxes() {
      const store = new InMemoryHubStore(createDemoDataset());
      const mine = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Task for the authenticated actor.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as { task: { id: string } };
      const theirs = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Task for a different actor.",
        surface: "codex",
        assignedActor: "agent_hermes",
        assignedSurface: "hermes"
      })) as { task: { id: string } };
      return { store, mineId: mine.task.id, theirsId: theirs.task.id };
    }

    it("rejects an explicitly-typed unrecognized --status and names the valid set", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "in_progress" },
        ["node", "hub", "tasks-list", "--status", "in_progress"]
      ))).rejects.toThrow(/unrecognized workflow task status: in_progress[\s\S]*Valid values:[\s\S]*waiting_agent/);
    });

    it("rejects the unrecognized member of a mixed --status list", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "waiting_agent,executed" },
        ["node", "hub", "tasks-list", "--status=waiting_agent,executed"]
      ))).rejects.toThrow(/unrecognized workflow task status: executed/);
    });

    it("still applies the waiting_agent default when --status was never typed", async () => {
      const { store, mineId } = await seedTwoInboxes();

      // flags.status carries the shared RECEIPT default ("executed"); an untyped flag
      // must keep falling through rather than erroring.
      const listed = await handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "executed" },
        ["node", "hub", "tasks-list"]
      )) as { tasks: Array<{ id: string }> };

      expect(listed.tasks.map((task) => task.id)).toContain(mineId);
    });

    it("lists every actor's non-terminal tasks under --allActors for an owner seat", async () => {
      const { store, mineId, theirsId } = await seedTwoInboxes();

      const scoped = await handleDelegationCommand(handlerInput(store, "tasks-list", {
        surface: "codex"
      })) as { tasks: Array<{ id: string }> };
      expect(scoped.tasks.map((task) => task.id)).not.toContain(theirsId);

      const all = await handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", allActors: true, status: "waiting_agent,running" },
        ["node", "hub", "tasks-list", "--allActors", "--status", "waiting_agent,running"]
      )) as { tasks: Array<{ id: string }> };

      const ids = all.tasks.map((task) => task.id);
      expect(ids).toContain(mineId);
      expect(ids).toContain(theirsId);
    });

    it("refuses --allActors for a non owner/admin seat", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand({
        ...handlerInput(store, "tasks-list", { surface: "cli", allActors: true }, ["node", "hub", "tasks-list", "--allActors"]),
        actorId: "agent_readonly"
      })).rejects.toThrow(/--allActors requires an owner\/admin seat/);
    });
  });
  describe("delegate launch disclosure (G127)", () => {
    it("says work has NOT started and names the exact follow-on commands", async () => {
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Review the launch disclosure.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as {
        task: { id: string; status: string };
        launchRequired: boolean;
        spawned: boolean;
        nextAction: string;
      };

      expect(delegated.task.status).toBe("waiting_agent");
      expect(delegated.launchRequired).toBe(true);
      expect(delegated.spawned).toBe(false);
      expect(delegated.nextAction).toContain("No agent process was started");
      expect(delegated.nextAction).not.toContain("hub fleet launch");
      expect(delegated.nextAction).toContain(`hub task-claim --taskId ${delegated.task.id} --surface codex --json`);
    });

    it("reports the assigned surface, not the caller surface, in the claim command", async () => {
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Cross-surface delegation.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "claude-code"
      })) as { nextAction: string };

      expect(delegated.nextAction).toContain("--surface claude-code");
    });

    it("executes exact mixed-surface claim actions without creating replacement tasks", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const lanesFile = join(tempMirrorDir(), "lanes.json");
      writeFileSync(lanesFile, JSON.stringify([
        { content: "lane one", assignedActor: ACTOR, assignedSurface: "codex" },
        { content: "lane two", assignedActor: ACTOR, assignedSurface: "claude-code" }
      ]), "utf8");

      const batch = await handleDelegationCommand(handlerInput(store, "delegate-batch", {
        file: lanesFile,
        surface: "codex"
      })) as {
        items: Array<{ task: { id: string; status: string } }>;
        launchRequired: boolean;
        spawned: boolean;
        nextAction: string;
      };

      expect(batch.items).toHaveLength(2);
      expect(batch.launchRequired).toBe(true);
      expect(batch.spawned).toBe(false);
      expect(batch.nextAction).toContain("2 task(s) are durable in waiting_agent");
      expect(batch.nextAction).not.toContain("<taskId>");
      expect(batch.nextAction).not.toContain("hub fleet launch");

      const advertised = [...batch.nextAction.matchAll(
        /`hub task-claim --taskId ([^ ]+) --surface ([^ ]+) --json`/g
      )].map((match) => ({ taskId: match[1]!, surface: match[2]! }));
      expect(advertised).toEqual([
        { taskId: batch.items[0]!.task.id, surface: "codex" },
        { taskId: batch.items[1]!.task.id, surface: "claude-code" }
      ]);

      const taskCountBefore = store.snapshot().workflowTasks.length;
      for (const command of advertised) {
        await handleDelegationCommand(handlerInput(store, "task-claim", {
          taskId: command.taskId,
          surface: command.surface
        }));
      }
      const after = store.snapshot().workflowTasks;
      expect(after).toHaveLength(taskCountBefore);
      expect(after.filter((task) => advertised.some((command) => command.taskId === task.id)))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ id: advertised[0]!.taskId, status: "running" }),
          expect.objectContaining({ id: advertised[1]!.taskId, status: "running" })
        ]));
    });

    it("does not claim a launch is required when the created task needs approval first", async () => {
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Gated delegation.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex",
        targetToolName: "github.push_branch",
        reason: "ship it"
      })) as { task: { status: string }; launchRequired: boolean; spawned: boolean; nextAction?: string };

      if (delegated.task.status === "waiting_agent") {
        expect(delegated.launchRequired).toBe(true);
      } else {
        expect(delegated.launchRequired).toBe(false);
        expect(delegated.spawned).toBe(false);
        expect(delegated.nextAction).toBeUndefined();
      }
    });
  });

  // G227: the inbox answered only "what is waiting for ME", and silently swallowed a
  // --status the caller typed. Both made "what tasks are open?" unanswerable.
  describe("tasks-list scope and status honesty (G227)", () => {
    async function seedTwoInboxes() {
      const store = new InMemoryHubStore(createDemoDataset());
      const mine = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Task for the authenticated actor.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as { task: { id: string } };
      const theirs = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Task for a different actor.",
        surface: "codex",
        assignedActor: "agent_hermes",
        assignedSurface: "hermes"
      })) as { task: { id: string } };
      return { store, mineId: mine.task.id, theirsId: theirs.task.id };
    }

    it("rejects an explicitly-typed unrecognized --status and names the valid set", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "in_progress" },
        ["node", "hub", "tasks-list", "--status", "in_progress"]
      ))).rejects.toThrow(/unrecognized workflow task status: in_progress[\s\S]*Valid values:[\s\S]*waiting_agent/);
    });

    it("rejects the unrecognized member of a mixed --status list", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "waiting_agent,executed" },
        ["node", "hub", "tasks-list", "--status=waiting_agent,executed"]
      ))).rejects.toThrow(/unrecognized workflow task status: executed/);
    });

    it("still applies the waiting_agent default when --status was never typed", async () => {
      const { store, mineId } = await seedTwoInboxes();

      // flags.status carries the shared RECEIPT default ("executed"); an untyped flag
      // must keep falling through rather than erroring.
      const listed = await handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", status: "executed" },
        ["node", "hub", "tasks-list"]
      )) as { tasks: Array<{ id: string }> };

      expect(listed.tasks.map((task) => task.id)).toContain(mineId);
    });

    it("lists every actor's non-terminal tasks under --allActors for an owner seat", async () => {
      const { store, mineId, theirsId } = await seedTwoInboxes();

      const scoped = await handleDelegationCommand(handlerInput(store, "tasks-list", {
        surface: "codex"
      })) as { tasks: Array<{ id: string }> };
      expect(scoped.tasks.map((task) => task.id)).not.toContain(theirsId);

      const all = await handleDelegationCommand(handlerInput(
        store,
        "tasks-list",
        { surface: "codex", allActors: true, status: "waiting_agent,running" },
        ["node", "hub", "tasks-list", "--allActors", "--status", "waiting_agent,running"]
      )) as { tasks: Array<{ id: string }> };

      const ids = all.tasks.map((task) => task.id);
      expect(ids).toContain(mineId);
      expect(ids).toContain(theirsId);
    });

    it("refuses --allActors for a non owner/admin seat", async () => {
      const { store } = await seedTwoInboxes();

      await expect(handleDelegationCommand({
        ...handlerInput(store, "tasks-list", { surface: "cli", allActors: true }, ["node", "hub", "tasks-list", "--allActors"]),
        actorId: "agent_readonly"
      })).rejects.toThrow(/--allActors requires an owner\/admin seat/);
    });
  });

  it("widens a live task's lane claims through task:claims-widen with a receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Implement the guarded lane.",
      surface: "codex",
      assignedActor: "agent_worker_widen",
      assignedSurface: "codex",
      laneRole: "executor",
      laneClaims: "packages/core/src/fleet-lanes.ts"
    })) as { task: { id: string } };

    const widened = await handleDelegationCommand(handlerInput(store, "task:claims-widen", {
      taskId: delegated.task.id,
      add: "packages/core/test/fleet-lanes.test.ts,docs/notes/fleet.md",
      surface: "codex"
    })) as { task: { id: string; laneClaims: string[] }; receipt: { toolName: string; status: string } };

    expect(widened.task.laneClaims).toEqual([
      "docs/notes/fleet.md",
      "packages/core/src/fleet-lanes.ts",
      "packages/core/test/fleet-lanes.test.ts"
    ]);
    expect(widened.receipt).toMatchObject({ toolName: "hub_widen_workflow_task_lane_claims", status: "executed" });
    expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id })?.laneClaims)
      .toEqual(widened.task.laneClaims);
  });

  it("returns a structured --json error envelope for a path-escape widen", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Implement the guarded lane.",
      surface: "codex",
      assignedActor: "agent_worker_widen",
      assignedSurface: "codex",
      laneRole: "executor",
      laneClaims: "packages/core/src/fleet-lanes.ts"
    })) as { task: { id: string } };

    const result = await handleDelegationCommand(handlerInput(store, "task:claims-widen", {
      taskId: delegated.task.id,
      add: "../outside/escape.ts",
      surface: "codex",
      json: true
    })) as { error?: { code: string; message: string } };

    expect(result.error?.code).toBe("command_error");
    expect(result.error?.message).toMatch(/escapes the repository root/);
    expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id })?.laneClaims)
      .toEqual(["packages/core/src/fleet-lanes.ts"]);
  });

  it("requires --taskId and --add for task:claims-widen", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Real oclif argv for `hub task claims-widen` is ["task", "claims-widen", ...]; without a
    // positional taskId at argv[2] the handler must ask for --taskId explicitly.
    await expect(
      handleDelegationCommand(handlerInput(store, "task:claims-widen", { surface: "codex" }, ["task", "claims-widen"]))
    ).rejects.toThrow(/task claims-widen requires --taskId/);
    await expect(
      handleDelegationCommand(handlerInput(store, "task:claims-widen", { taskId: "task_x", surface: "codex" }, ["task", "claims-widen"]))
    ).rejects.toThrow(/task claims-widen requires --add/);
  });

  it("records delegation progress notes for an existing task", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Capture progress.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    const noted = await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: delegated.task.id,
      note: "handler test checkpoint",
      surface: "codex"
    })) as { runEvent: { eventType: string; metadata?: { note?: string } } };

    expect(noted.runEvent.eventType).toBe("DelegationProgressNoted");
    expect(noted.runEvent.metadata?.note).toBe("handler test checkpoint");
  });

  it("filters a lexically relevant skill that is incompatible with the assigned CLI lane", async () => {
    const dataset = createDemoDataset();
    const baseSkill = dataset.skills[0]!;
    dataset.skills = [{
      ...baseSkill,
      id: "skill_cli_incompatible_browser_queue",
      workspaceId: WS,
      projectId: PROJECT,
      name: "Browser Queue Retry",
      description: "Repair browser queue retry automation.",
      triggerReason: "browser queue retry automation",
      status: "active",
      metadata: {
        providers: ["claude"],
        surfaces: ["web"],
        taskKinds: ["reviewer"]
      },
      evidence: {},
      draftManifest: {}
    }];
    const store = new InMemoryHubStore(dataset);
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Repair browser queue retry automation in the assigned lane.",
      assignedActorId: ACTOR,
      assignedSurface: "codex",
      providerAdapter: "codex/gpt-5.6-sol/xhigh",
      laneRole: "executor",
      laneClaims: ["apps/cli/src/handlers/delegation.ts"]
    });

    const result = await handleDelegationCommand(handlerInput(store, "task:brief", {
      taskId: delegated.task.id,
      surface: "codex"
    })) as { brief: string };

    expect(result.brief).not.toContain("Browser Queue Retry");
  });

  describe("task brief timeout bounds", () => {
    const POSITIVE = /^task brief --briefTimeoutMs must be a positive number of milliseconds\.$/;
    const CEILING = /^task brief --briefTimeoutMs must be at most 600000 milliseconds\.$/;
    const ENV_POSITIVE = /^task brief SERAI_TASK_BRIEF_TIMEOUT_MS must be a positive number of milliseconds\.$/;
    const ENV_CEILING = /^task brief SERAI_TASK_BRIEF_TIMEOUT_MS must be at most 600000 milliseconds\.$/;

    async function briefWith(flags: Record<string, unknown>, taskId?: string) {
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Render a bounded brief.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as { task: { id: string } };
      return await handleDelegationCommand(handlerInput(store, "task:brief", {
        taskId: taskId ?? delegated.task.id,
        surface: "codex",
        ...flags
      })) as { taskId: string; brief: string; error?: unknown };
    }

    it.each([
      ["the smallest positive value", 1],
      ["the default", 60_000],
      ["one below the ceiling", 599_999],
      ["the ceiling itself", 600_000],
      ["a numeric string at the ceiling", "600000"]
    ])("renders the brief with %s", async (_label, briefTimeoutMs) => {
      const result = await briefWith({ briefTimeoutMs });
      expect(result.brief).toContain("Render a bounded brief.");
      expect(result.error).toBeUndefined();
    });

    it.each([
      ["zero", 0],
      ["a negative value", -1],
      ["NaN", Number.NaN],
      ["a non-numeric string", "soon"],
      ["an empty string", ""],
      ["positive infinity", Number.POSITIVE_INFINITY]
    ])("refuses %s as not a positive duration", async (_label, briefTimeoutMs) => {
      await expect(briefWith({ briefTimeoutMs })).rejects.toThrow(POSITIVE);
    });

    it.each([
      ["one past the ceiling", 600_001],
      ["a day", 86_400_000],
      // Past the timer range a delay wraps to 1 ms: the wait would end at once, not last longer.
      ["one past the largest timer delay", 2_147_483_648],
      ["the largest safe integer", Number.MAX_SAFE_INTEGER]
    ])("refuses %s as over the ceiling", async (_label, briefTimeoutMs) => {
      await expect(briefWith({ briefTimeoutMs })).rejects.toThrow(CEILING);
    });

    it.each([
      ["over the ceiling", "600001", ENV_CEILING],
      ["zero", "0", ENV_POSITIVE],
      ["negative", "-5", ENV_POSITIVE],
      ["not a number", "soon", ENV_POSITIVE],
      ["empty", "", ENV_POSITIVE]
    ])("names the environment variable when its value is %s", async (_label, value, sentence) => {
      vi.stubEnv("SERAI_TASK_BRIEF_TIMEOUT_MS", value);
      await expect(briefWith({})).rejects.toThrow(sentence);
    });

    it("reads the environment variable at the ceiling and lets a typed flag win over a bad one", async () => {
      vi.stubEnv("SERAI_TASK_BRIEF_TIMEOUT_MS", "600000");
      expect((await briefWith({})).brief).toContain("Render a bounded brief.");
      vi.stubEnv("SERAI_TASK_BRIEF_TIMEOUT_MS", "86400000");
      expect((await briefWith({ briefTimeoutMs: 1_000 })).brief).toContain("Render a bounded brief.");
    });

    it("refuses a bad duration before it looks the task up", async () => {
      await expect(briefWith({ briefTimeoutMs: 600_001 }, "task_that_does_not_exist")).rejects.toThrow(CEILING);
    });
  });

  it("accepts --content as the uniform body alias for task dialogue verbs", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise task body aliases.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    const pointKinds: string[] = [];
    Object.assign(store, {
      loadDelegationDialoguePoint: async (input: { kind: string }) => {
        pointKinds.push(input.kind);
        return { state: "found", value: {} };
      }
    });

    const noted = await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: delegated.task.id,
      content: "content checkpoint",
      surface: "codex"
    })) as { runEvent: { metadata?: { note?: string } } };
    expect(noted.runEvent.metadata?.note).toBe("content checkpoint");

    const asked = await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      content: "content question?",
      options: "yes,no",
      defaultAnswer: "yes",
      surface: "codex"
    })) as { message: { id: string; body: string } };
    expect(asked.message.body).toBe("content question?");

    const answered = await handleDelegationCommand(handlerInput(store, "task:answer", {
      messageId: asked.message.id,
      content: "yes",
      ownerOverride: true,
      surface: "codex"
    })) as { message: { answer?: string } };
    expect(answered.message.answer).toBe("yes");

    const advised = await handleDelegationCommand(handlerInput(store, "task:advise", {
      taskId: delegated.task.id,
      content: "content guidance",
      surface: "codex"
    })) as { message: { id: string; body: string } };
    expect(advised.message.body).toBe("content guidance");

    const acked = await handleDelegationCommand(handlerInput(store, "task:ack", {
      messageId: advised.message.id,
      content: "content ack",
      surface: "codex"
    })) as { message: { metadata?: { ackNote?: string } } };
    expect(acked.message.metadata?.ackNote).toBe("content ack");
    expect(pointKinds).toEqual(["ask", "answer", "advise", "ack"]);
  });

  // G195: re-running the same `hub task ask` (the normal move after a TTL lapse or a killed
  // lane) used to mint a fresh UUID key and append a SECOND pending question.
  describe("task ask idempotency-key derivation (G195)", () => {
    async function delegateFor(store: InMemoryHubStore, content: string) {
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content,
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as { task: { id: string } };
      return delegated.task.id;
    }

    it("derives a stable key from the complete canonical decision semantics", () => {
      const base = {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        taskId: "task_1",
        body: "merge strategy?",
        options: ["squash", "merge"],
        proposedDefault: "squash",
        blocking: true,
        ttlMinutes: 30
      };
      expect(defaultTaskAskIdempotencyKey(base)).toBe(defaultTaskAskIdempotencyKey({ ...base }));
      // Cosmetic re-wrapping still converges; a different question does not.
      expect(defaultTaskAskIdempotencyKey({ ...base, body: "  merge   strategy?  " })).toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, options: [" squash ", "merge"] })).toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, body: "squash strategy?" })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, options: ["merge", "squash"] })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, proposedDefault: "merge" })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, blocking: false })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, ttlMinutes: 60 })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, taskId: "task_2" })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, actorId: "agent_hermes" })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey({ ...base, workspaceId: "ws_other" })).not.toBe(defaultTaskAskIdempotencyKey(base));
      expect(defaultTaskAskIdempotencyKey(base)).toMatch(/^task-ask:[0-9a-f]{32}$/);
    });

    it("converges a re-run on the SAME pending question instead of appending a duplicate", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Exercise ask convergence.");
      const askFlags = {
        taskId,
        question: "Which lockfile do we honor?",
        defaultAnswer: "pnpm-lock.yaml",
        ttlMinutes: 30,
        surface: "codex"
      };

      const first = await handleDelegationCommand(handlerInput(store, "task:ask", { ...askFlags })) as {
        message: { id: string; expiresAt?: string };
      };
      const second = await handleDelegationCommand(handlerInput(store, "task:ask", {
        ...askFlags,
        question: "  Which   lockfile do we honor?  "
      })) as {
        message: { id: string; expiresAt?: string };
        existing?: boolean;
      };

      expect(second.message.id).toBe(first.message.id);
      expect(second.existing).toBe(true);
      // The original TTL is preserved — a re-run must not silently reset the clock.
      expect(second.message.expiresAt).toBe(first.message.expiresAt);

      const pending = store.snapshot().delegationMessages!.filter(
        (message) => message.taskId === taskId && message.kind === "question"
      );
      expect(pending).toHaveLength(1);
    });

    it("resumes --wait on a committed question through the keyed preload when the snapshot misses it", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Exercise committed ask recovery.");
      const flags = { taskId, question: "Which recovery path?", surface: "codex" };
      const first = await handleDelegationCommand(handlerInput(store, "task:ask", flags)) as {
        message: { id: string };
      };
      store.answerDelegationQuestion({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
        messageId: first.message.id, answer: "resume", ownerOverride: true
      });
      const committed = store.snapshot().delegationMessages.find((message) => message.id === first.message.id);
      expect(committed).toBeDefined();
      store.snapshot().delegationMessages = [];
      let pointReads = 0;
      Object.assign(store, {
        loadDelegationDialoguePoint: async () => {
          pointReads += 1;
          store.snapshot().delegationMessages.push(committed!);
          return { state: "found", value: {} };
        }
      });

      const resumed = await handleDelegationCommand(handlerInput(store, "task:ask", { ...flags, wait: true })) as {
        message: { id: string; status: string }; resolution: string;
      };

      expect(pointReads).toBe(1);
      expect(resumed).toMatchObject({ resolution: "answered", message: { id: first.message.id, status: "answered" } });
      expect(store.snapshot().delegationMessages.filter((message) => message.taskId === taskId && message.kind === "question"))
        .toHaveLength(1);
    });

    it("bounds ask priming to the outer three attempts", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Bound point preload retries.");
      let pointReads = 0;
      Object.assign(store, {
        loadDelegationDialoguePoint: async () => {
          pointReads += 1;
          return { state: "unavailable", retryable: true, failure: "point read timed out" };
        }
      });
      const priorBackoff = process.env.SERAI_TASK_POINT_RETRY_BACKOFF_MS;
      process.env.SERAI_TASK_POINT_RETRY_BACKOFF_MS = "0";
      try {
        await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
          taskId, question: "Which recovery?", surface: "codex"
        }))).rejects.toMatchObject({ name: "StoreTemporarilyUnavailableError" });
      } finally {
        if (priorBackoff === undefined) delete process.env.SERAI_TASK_POINT_RETRY_BACKOFF_MS;
        else process.env.SERAI_TASK_POINT_RETRY_BACKOFF_MS = priorBackoff;
      }
      expect(pointReads).toBe(3);
      expect(store.snapshot().delegationMessages.filter((message) => message.taskId === taskId)).toHaveLength(0);
    });

    it("does not replay a terminal point failure", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Honor terminal point failures.");
      let pointReads = 0;
      Object.assign(store, {
        loadDelegationDialoguePoint: async () => {
          pointReads += 1;
          return { state: "unavailable", retryable: false, failure: "TimeoutError: point budget exhausted" };
        }
      });
      await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId, question: "Which recovery?", surface: "codex"
      }))).rejects.toThrow(/point budget exhausted/);
      expect(pointReads).toBe(1);
    });

    it("names --defaultAnswer before any write when a TTL has no proposed default", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Name the CLI flag for a missing TTL default.");
      await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId, question: "Proceed?", ttlMinutes: 30, surface: "codex"
      }))).rejects.toThrow(/--ttlMinutes requires --defaultAnswer \(alias --proposedDefault\)/);
      // A malformed TTL keeps core's own ttlMinutes refusal rather than the default hint.
      await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId, question: "Proceed?", ttlMinutes: -1, surface: "codex"
      }))).rejects.toThrow(/ttlMinutes must be a positive number of minutes/);
      expect(store.snapshot().delegationMessages.filter((message) => message.taskId === taskId)).toHaveLength(0);
    });

    it("still mints a distinct question for a genuinely different body", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Exercise ask divergence.");
      const askFlags = { taskId, defaultAnswer: "yes", ttlMinutes: 30, surface: "codex" };

      const a = await handleDelegationCommand(handlerInput(store, "task:ask", { ...askFlags, question: "Ship behind a flag?" })) as { message: { id: string } };
      const b = await handleDelegationCommand(handlerInput(store, "task:ask", { ...askFlags, question: "Ship to production now?" })) as { message: { id: string } };

      expect(b.message.id).not.toBe(a.message.id);
      expect(store.snapshot().delegationMessages!.filter((m) => m.taskId === taskId && m.kind === "question")).toHaveLength(2);
    });

    it("mints a distinct question when the wording is unchanged but decision semantics change", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Exercise ask semantic divergence.");
      const common = {
        taskId,
        question: "Which rollout mode should this lane use?",
        surface: "codex"
      };

      const first = await handleDelegationCommand(handlerInput(store, "task:ask", {
        ...common,
        options: "flag,hard-cut",
        defaultAnswer: "flag",
        blocking: true,
        ttlMinutes: 30
      })) as { message: { id: string } };
      const changed = await handleDelegationCommand(handlerInput(store, "task:ask", {
        ...common,
        options: "canary,hard-cut",
        defaultAnswer: "canary",
        ttlMinutes: 60
      })) as { message: { id: string } };

      expect(changed.message.id).not.toBe(first.message.id);
      expect(store.snapshot().delegationMessages!.filter((message) =>
        message.taskId === taskId && message.kind === "question"
      )).toHaveLength(2);
    });

    it("honors an explicit --idempotencyKey as the escape hatch for a deliberate re-ask", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegateFor(store, "Exercise explicit ask key.");
      const askFlags = { taskId, question: "Same wording, new decision?", defaultAnswer: "no", ttlMinutes: 30, surface: "codex" };

      const a = await handleDelegationCommand(handlerInput(store, "task:ask", { ...askFlags })) as { message: { id: string } };
      const b = await handleDelegationCommand(handlerInput(store, "task:ask", { ...askFlags, idempotencyKey: "round-two" })) as { message: { id: string } };

      expect(b.message.id).not.toBe(a.message.id);
    });
  });

  it("validates typed --blocking and keeps the solo-operator ownerOverride answer path viable", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise blocking question separation of duties.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "Reject string truthiness.",
      blocking: "yes",
      defaultAnswer: "wait",
      ttlMinutes: 5,
      surface: "codex"
    }))).rejects.toThrow(/blocking must be a boolean/i);

    const asked = await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "Who may release this completion gate?",
      options: "wait,proceed",
      defaultAnswer: "wait",
      blocking: true,
      ttlMinutes: 30,
      surface: "codex"
    })) as { message: { id: string; blocking?: boolean } };
    expect(asked.message.blocking).toBe(true);

    // Solo-operator reality: orchestrator and delegate share one actor id, so the assigned
    // actor answering its own lane's question with ownerOverride is the DESIGNED path (the
    // fleet conductor depends on it). The override is receipted, not refused.
    const answered = await handleDelegationCommand(handlerInput(store, "task:answer", {
      messageId: asked.message.id,
      answer: "proceed",
      ownerOverride: true,
      surface: "codex"
    })) as { message: { status: string }; separationOfDuties?: { selfAnswer?: boolean; overridden?: boolean } };
    expect(answered.message.status).toBe("answered");
    expect(answered.separationOfDuties).toMatchObject({ selfAnswer: true, overridden: true });
  });

  // Regression (2026-08-14, hub tool issue 5e10b119): a failed `task ask` reported
  // safeToRetry=false because the auto-generated replay key never reached the durable-write
  // boundary. The key is exactly what makes the retry safe, so the handler must declare it.
  it("declares the auto-generated ask idempotency key to the durable-write boundary", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise the declared ask key.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    beginIdempotencyKeyCapture();
    const asked = await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "which option?",
      surface: "codex"
    })) as { message: { metadata?: { idempotencyKey?: string } } };

    const declared = consumeDeclaredIdempotencyKey();
    expect(declared).toBeTruthy();
    // The declared key must be the SAME key the durable append deduped on, or a retry would
    // be reported safe against a key nothing was written under.
    expect(declared).toBe(asked.message.metadata?.idempotencyKey);
  });

  it("declares a caller-supplied ask idempotency key unchanged", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise the supplied ask key.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    beginIdempotencyKeyCapture();
    await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "which option?",
      idempotencyKey: "caller-supplied-ask-key",
      surface: "codex"
    }));

    expect(consumeDeclaredIdempotencyKey()).toBe("caller-supplied-ask-key");
  });

  it("ends ask delivery at one deadline across repeated prerequisite timeouts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise ask delivery deadline.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    let lookups = 0;
    Object.assign(store, {
      loadDelegationDialoguePoint: async () => {
        lookups += 1;
        await new Promise((resolve) => setTimeout(resolve, 12));
        throw new StoreTemporarilyUnavailableError("tool_call_receipts idempotency lookup timed out");
      }
    });
    vi.stubEnv("SERAI_TASK_ASK_DELIVERY_DEADLINE_MS", "20");
    vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "0");
    vi.useFakeTimers();
    const pending = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "Proceed?",
      surface: "codex"
    }));
    const rejection = expect(pending).rejects.toThrow(/delivery exceeded .*durable write outcome is unconfirmed/i);
    await vi.advanceTimersByTimeAsync(20);
    await rejection;
    expect(lookups).toBeGreaterThanOrEqual(1);
    expect(lookups).toBeLessThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(10);
    expect(store.snapshot().delegationMessages.filter((message) => message.taskId === delegated.task.id))
      .toHaveLength(0);
  });

  it("returns an unknown write envelope when ask delivery times out in the flush", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise a stuck ask flush.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    vi.stubEnv("SERAI_TASK_ASK_DELIVERY_DEADLINE_MS", "20");
    vi.useFakeTimers();
    const flush = vi.fn(async () => await new Promise<never>(() => {}));
    const input = handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "Proceed?",
      surface: "codex"
    });
    const pending = executeWithHonestWrites({
      dispatch: () => handleDelegationCommand({ ...input, flushRuntimeStore: flush }),
      flushUnlessFinalized: flush
    });
    await vi.advanceTimersByTimeAsync(20);
    const result = await pending;
    expect(result.status).toBe("failure");
    expect(result.durableWrite?.durableWrite).toBe("unknown");
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("preserves the posted question handle when task ask --wait loses its read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise post-commit ask recovery.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    const execution = await executeWithHonestWrites({
      dispatch: () => handleDelegationCommand({
        ...handlerInput(store, "task:ask", {
          taskId: delegated.task.id,
          question: "Which recovery path?",
          options: "resume,retry",
          defaultAnswer: "resume",
          wait: true,
          noRetry: true,
          pollSeconds: "0.001",
          surface: "codex"
        }),
        refreshRuntimeStoreForPoll: async () => {
          throw new Error("TimeoutError: staged answer read failed after the question flush");
        }
      }),
      flushUnlessFinalized: async () => {},
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey,
      defaultKind: "task:ask"
    });

    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite).toMatchObject({ durableWrite: "unknown", committed: [] });
    const error = execution.error as Error & { messageId?: string; resumeCommand?: string };
    const posted = store.snapshot().delegationMessages.find((message) => message.body === "Which recovery path?");
    expect(posted?.id).toBeTruthy();
    expect(error.messageId).toBe(posted?.id);
    expect(error.resumeCommand).toBe(
      `hub task messages --taskId ${delegated.task.id} --workspace ${WS} --project ${PROJECT} --surface codex --messageKind question --status pending,answered,expired --json`
    );
    // A recoverable handle is evidence for reconciliation, not proof that an independently
    // tracked write batch committed.
    expect(execution.durableWrite.durableWrite).not.toBe("committed");
  });

  it("enforces the ask TTL while an authoritative message point read is delayed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-10-04T12:00:00.000Z");
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise a delayed authoritative read at the ask deadline.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    const pointRead = vi.fn(async () => await new Promise<never>(() => {}));
    Object.assign(store, {
      capabilities: { ...store.capabilities, backendKind: "supabase" },
      readDelegationMessagePoint: pointRead
    });

    const pending = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: delegated.task.id,
      question: "Proceed when the read is slow?",
      defaultAnswer: "proceed",
      ttlMinutes: 0.001,
      wait: true,
      pollSeconds: 1,
      surface: "codex"
    })) as Promise<{ resolution: string; message: { answer?: string; status: string } }>;

    await vi.waitFor(() => expect(pointRead).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(60);
    await expect(pending).resolves.toMatchObject({
      resolution: "expired-with-default",
      message: { answer: "proceed", status: "expired" }
    });
    expect(pointRead).toHaveBeenCalledTimes(1);
  });

  describe("task ask --wait deadline race against the authoritative point read", () => {
    type AskResult = { resolution: string; message: { id: string; answer?: string; status: string } };
    async function delegatedTask(store: InMemoryHubStore): Promise<string> {
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
        content: "Exercise the ask deadline race.",
        surface: "codex",
        assignedActor: ACTOR,
        assignedSurface: "codex"
      })) as { task: { id: string } };
      return delegated.task.id;
    }
    function keyedStore(store: InMemoryHubStore, pointRead: (...args: unknown[]) => Promise<unknown>): void {
      Object.assign(store, {
        capabilities: { ...store.capabilities, backendKind: "supabase" },
        readDelegationMessagePoint: pointRead
      });
    }
    function postedQuestion(store: InMemoryHubStore, body: string) {
      const posted = store.snapshot().delegationMessages.find((message) => message.body === body);
      if (!posted) throw new Error(`question ${body} was not posted`);
      return posted;
    }

    it("still delivers an answer under a TTL longer than one timer can span", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTask(store);
      const body = "Proceed under a forty day TTL?";
      const pointRead = vi.fn(async () => {
        await new Promise<void>((resolveRead) => setTimeout(resolveRead, 100));
        return {
          state: "found",
          value: { ...postedQuestion(store, body), status: "answered", answer: "peer says go" }
        };
      });
      keyedStore(store, pointRead);

      let settled: AskResult | undefined;
      const pending = (handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId,
        question: body,
        defaultAnswer: "proceed",
        // 40 days: 3_456_000_000 ms, above the 2_147_483_647 ms a timer honours.
        ttlMinutes: 40 * 24 * 60,
        wait: true,
        pollSeconds: 1,
        surface: "codex"
      })) as Promise<AskResult>).then((result) => { settled = result; return result; });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toMatchObject({ resolution: "answered", message: { status: "answered", answer: "peer says go" } });
      expect(pointRead).toHaveBeenCalledTimes(1);
      await pending;
      // The question was never expired locally: the read's answer was used, not the default.
      expect(postedQuestion(store, body).status).toBe("pending");
    });

    it("does not overflow the snapshot-refresh race timer under a TTL longer than one timer can span", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTask(store);
      const body = "Wait for the snapshot refresh under a forty day TTL?";
      let finishRefresh: (() => void) | undefined;
      const refreshRuntimeStoreForPoll = vi.fn(async () => await new Promise<void>((resolveRefresh) => {
        finishRefresh = resolveRefresh;
      }));

      const pending = handleDelegationCommand({
        ...handlerInput(store, "task:ask", {
          taskId,
          question: body,
          defaultAnswer: "proceed",
          ttlMinutes: 40 * 24 * 60,
          wait: true,
          pollSeconds: 1,
          surface: "codex"
        }),
        refreshRuntimeStoreForPoll
      }) as Promise<AskResult>;

      await vi.advanceTimersByTimeAsync(30_000);
      expect(refreshRuntimeStoreForPoll).toHaveBeenCalledTimes(1);

      const question = postedQuestion(store, body);
      store.answerDelegationQuestion({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        messageId: question.id,
        answer: "peer says go",
        ownerOverride: true
      });
      finishRefresh?.();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toMatchObject({
        resolution: "answered",
        message: { status: "answered", answer: "peer says go" }
      });
    });

    it("uses the read's answer when it completes before the deadline", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTask(store);
      const body = "Proceed when the read is quick?";
      const pointRead = vi.fn(async () => {
        await new Promise<void>((resolveRead) => setTimeout(resolveRead, 40));
        return {
          state: "found",
          value: { ...postedQuestion(store, body), status: "answered", answer: "peer says go" }
        };
      });
      keyedStore(store, pointRead);

      const pending = handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId,
        question: body,
        defaultAnswer: "proceed",
        ttlMinutes: 0.001,
        wait: true,
        pollSeconds: 1,
        surface: "codex"
      })) as Promise<AskResult>;

      await vi.advanceTimersByTimeAsync(40);
      await expect(pending).resolves.toMatchObject({
        resolution: "answered",
        message: { status: "answered", answer: "peer says go" }
      });
      expect(postedQuestion(store, body).status).toBe("pending");
    });

    it("lets an answer already in the local store win at the deadline while the read hangs", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTask(store);
      const body = "Proceed when the answer is already local?";
      const pointRead = vi.fn(async () => await new Promise<never>(() => {}));
      keyedStore(store, pointRead);

      const pending = handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId,
        question: body,
        defaultAnswer: "proceed",
        ttlMinutes: 0.001,
        wait: true,
        pollSeconds: 1,
        surface: "codex"
      })) as Promise<AskResult>;

      await vi.waitFor(() => expect(pointRead).toHaveBeenCalledTimes(1));
      const posted = postedQuestion(store, body);
      store.appendDelegationMessage({ ...posted, status: "answered", answer: "peer says go", resolution: "answered" });
      await vi.advanceTimersByTimeAsync(60);
      const result = await pending;
      expect(result).toMatchObject({ resolution: "answered", message: { status: "answered", answer: "peer says go" } });
      expect(result).not.toHaveProperty("resolutionLegacy");
      expect(postedQuestion(store, body).status).toBe("answered");
    });

    it("observes a read that rejects after the deadline instead of leaking an unhandled rejection", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        const store = new InMemoryHubStore(createDemoDataset());
        const taskId = await delegatedTask(store);
        const pointRead = vi.fn(async () => {
          await new Promise<void>((resolveRead) => setTimeout(resolveRead, 500));
          throw new Error("late point read failure");
        });
        keyedStore(store, pointRead);

        const pending = handleDelegationCommand(handlerInput(store, "task:ask", {
          taskId,
          question: "Proceed when the read fails late?",
          defaultAnswer: "proceed",
          ttlMinutes: 0.001,
          wait: true,
          noRetry: true,
          pollSeconds: 1,
          surface: "codex"
        })) as Promise<AskResult>;

        await vi.advanceTimersByTimeAsync(60);
        await expect(pending).resolves.toMatchObject({
          resolution: "expired-with-default",
          message: { answer: "proceed", status: "expired" }
        });
        await vi.advanceTimersByTimeAsync(1_000);
        vi.useRealTimers();
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
        expect(pointRead).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    it("still fails the wait when the read rejects before the deadline", async () => {
      vi.useFakeTimers();
      vi.setSystemTime("2026-10-04T12:00:00.000Z");
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTask(store);
      const body = "Proceed when the read fails early?";
      keyedStore(store, vi.fn(async () => { throw new Error("point read refused: not a transient fault"); }));

      await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
        taskId,
        question: body,
        defaultAnswer: "proceed",
        ttlMinutes: 0.001,
        wait: true,
        noRetry: true,
        pollSeconds: 1,
        surface: "codex"
      }))).rejects.toThrow(/point read refused: not a transient fault/);
      // The deadline must not swallow a read failure into a silent default.
      expect(postedQuestion(store, body).status).toBe("pending");
    });
  });

  it("declares the progress-note idempotency key too", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Exercise the declared note key.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    beginIdempotencyKeyCapture();
    await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: delegated.task.id,
      note: "declared note key",
      surface: "codex"
    }));

    expect(consumeDeclaredIdempotencyKey()).toBeTruthy();
  });

  it("throws the extracted delegate validation error when instructions are missing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleDelegationCommand(handlerInput(store, "delegate", {
      surface: "codex"
    }))).rejects.toThrow(/delegate requires --content, --task, or --summary\./);
  });

  it("enforces contracted fleet completion fields for task-complete", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", contractedLaneFlags(
      "Complete a contracted executor lane."
    ))) as { task: { id: string } };

    await expect(handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: delegated.task.id,
      input: JSON.stringify({ summary: "done" })
    }))).rejects.toThrow(/successful completion requires result fields: commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus/);

    const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: delegated.task.id,
      input: successfulExecutorResult()
    })) as { task: { status: string; safeResult?: { verificationStatus?: string } } };

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.safeResult?.verificationStatus).toBe("passed");
  });

  it("enforces contracted fleet completion fields for lane:done", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", contractedLaneFlags(
      "Complete through the lane alias."
    ))) as { task: { id: string } };

    await expect(handleDelegationCommand(handlerInput(store, "lane:done", {
      taskId: delegated.task.id,
      summary: "done"
    }))).rejects.toThrow(/successful completion requires result fields: commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus/);
  });

  // GPFW2-FU-L3 (3): positionalAfterVerb reads only the slot right after the verb, so a leading
  // boolean flag (`hub lane done --json "shipped X"`) hid the summary and the lane recorded
  // "completed" instead of what it said.
  it.each([
    ["--json before the text", ["lane", "done", "--json", "shipped X"], { json: true }],
    ["--json=true before the text", ["lane", "done", "--json=true", "shipped X"], { json: true }],
    ["a value flag, then --json, then the text", ["lane", "done", "--surface", "codex", "--json", "shipped X"], { json: true, surface: "codex" }],
    ["the text right after the verb", ["lane", "done", "shipped X", "--json"], { json: true }]
  ])("lane done with positional text records the text (%s)", async (_label, argv, extra) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Complete through lane done.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    await handleDelegationCommand(handlerInput(store, "lane:done", { taskId: delegated.task.id, ...extra }, argv));

    const task = store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id });
    expect(task?.status).toBe("succeeded");
    expect(task?.safeResult?.summary).toBe("shipped X");
  });

  it.each([
    ["no positional at all", ["lane", "done", "--json"]],
    ["only a value flag and its value", ["lane", "done", "--surface", "codex", "--json"]]
  ])("lane done without positional text still records 'completed' (%s)", async (_label, argv) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Complete through lane done without text.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };
    const flags: Record<string, unknown> = { taskId: delegated.task.id, json: true };
    if (argv.includes("--surface")) flags.surface = "codex";

    await handleDelegationCommand(handlerInput(store, "lane:done", flags, argv));

    const task = store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id });
    expect(task?.safeResult?.summary).toBe("completed");
  });

  it("allows uncontracted tasks to complete with a summary-only result", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Complete an ordinary task.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: delegated.task.id,
      input: JSON.stringify({ summary: "done" })
    })) as { task: { status: string; safeResult?: { summary?: string } } };

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.safeResult?.summary).toBe("done");
  });

  it("accepts --result as the task-complete result alias", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(handlerInput(store, "delegate", {
      content: "Complete with result aliases.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex"
    })) as { task: { id: string } };

    const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: delegated.task.id,
      result: JSON.stringify({ summary: "done via result" })
    })) as { task: { status: string; safeResult?: { summary?: string } } };

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.safeResult?.summary).toBe("done via result");
  });

  it("keeps task expire-question asker-only for the standalone path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Ask from another delegate.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-10T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Proceed?",
      proposedDefault: "yes",
      ttlMinutes: 1,
      now: "2026-06-10T12:00:00.000Z"
    });

    await expect(handleDelegationCommand(handlerInput(store, "task:expire-question", {
      messageId: asked.message.id,
      surface: "codex"
    }))).rejects.toThrow(/can only be expired by its asker/);
  });

  it("sweeps expired delegate questions through task expire-question --sweep", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Ask from another delegate.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-10T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Proceed?",
      proposedDefault: "yes",
      ttlMinutes: 1,
      now: "2026-06-10T12:00:00.000Z"
    });

    const swept = await handleDelegationCommand(handlerInput(store, "task:expire-question", {
      sweep: true,
      surface: "codex"
    })) as { swept: Array<{ message: { id: string; status: string; resolution?: string; answer?: string } }> };

    expect(swept.swept).toHaveLength(1);
    expect(swept.swept[0]!.message).toMatchObject({
      id: asked.message.id,
      status: "expired",
      resolution: "expired-with-default",
      answer: "yes"
    });
  });

  it.each([
    "store_hydration_failed: execution read timed out",
    "workspace resolve failed: TimeoutError: operation timed out",
    "TimeoutError"
  ])("classifies retryable delegation transients: %s", (message) => {
    expect(isDelegationTransientRetryError(new Error(message))).toBe(true);
  });

  it("does not retry non-transient policy failures", async () => {
    let calls = 0;
    await expect(withDelegationTransientRetry(
      async () => {
        calls++;
        throw new Error("policy denied: missing write permission");
      },
      { attempts: 3, backoffMs: 0 }
    )).rejects.toThrow(/policy denied/);
    expect(calls).toBe(1);
  });

  it("retries task watch initial hydration and then returns the pending question", async () => {
    const previousBackoff = process.env.SERAI_DELEGATION_RETRY_BACKOFF_MS;
    process.env.SERAI_DELEGATION_RETRY_BACKOFF_MS = "0";
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Watch a question after transient hydration.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-10T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Proceed?",
      now: "2026-06-10T12:00:00.000Z"
    });
    let refreshCalls = 0;
    try {
      const watched = await handleDelegationCommand({
        ...handlerInput(store, "task:watch", {
          surface: "codex"
        }),
        refreshRuntimeStoreForPoll: async () => {
          refreshCalls++;
          if (refreshCalls === 1) throw new Error("store_hydration_failed: TimeoutError");
        }
      }) as { reason: string; pendingQuestions: Array<{ id: string }> };

      expect(refreshCalls).toBe(2);
      expect(watched.reason).toBe("question");
      expect(watched.pendingQuestions.map((question) => question.id)).toEqual([asked.message.id]);
    } finally {
      if (previousBackoff === undefined) delete process.env.SERAI_DELEGATION_RETRY_BACKOFF_MS;
      else process.env.SERAI_DELEGATION_RETRY_BACKOFF_MS = previousBackoff;
    }
  });

  it("surfaces run-window resync metadata, re-reads task state, and emits one explicit notice", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Watch a bounded run-event suffix without skipping attention.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-10T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Rebuild from durable status?",
      now: "2026-06-10T12:01:00.000Z"
    });
    const snapshot = store.snapshot();
    const durableLastSequence = snapshot.runs.find((run) => run.id === delegated.run.id)?.lastSequence ?? 0;
    snapshot.runEvents = snapshot.runEvents.filter(
      (event) => event.runId !== delegated.run.id || event.sequence === durableLastSequence
    );
    let refreshCalls = 0;
    const pointRead = vi.spyOn(store, "readWorkflowTaskPoint");
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const watched = await handleDelegationCommand({
        ...handlerInput(store, "task:watch", {
          surface: "codex",
          json: true,
          runId: delegated.run.id,
          sinceSequence: 0
        }),
        refreshRuntimeStoreForPoll: async () => {
          refreshCalls += 1;
        }
      }) as {
        reason: string;
        pendingQuestions: Array<{ id: string }>;
        earliestAvailableSequence: number | null;
        latestSequence: number;
        truncated: boolean;
        resyncRequired: boolean;
        resyncCount: number;
        sinceSequence: number;
      };

      expect(refreshCalls).toBe(2);
      expect(pointRead).toHaveBeenCalledWith({
        workspaceId: WS,
        projectId: PROJECT,
        taskId: delegated.task.id
      });
      expect(watched).toMatchObject({
        reason: "question",
        earliestAvailableSequence: durableLastSequence,
        latestSequence: durableLastSequence,
        truncated: true,
        resyncRequired: true,
        resyncCount: 1,
        sinceSequence: durableLastSequence
      });
      expect(watched.pendingQuestions.map((question) => question.id)).toEqual([asked.message.id]);
      const notices = stderrWrite.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes(`[resync] run ${delegated.run.id}:`));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(/fell out of the hydration window; rebuild state from task\/question status/);
    } finally {
      pointRead.mockRestore();
      stderrWrite.mockRestore();
    }
  });

  it("reports an interior run-event gap as a valid missing-sequence witness", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Report the exact interior run-event gap during recovery.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-10T13:00:00.000Z"
    });
    store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Which sequence is missing?",
      now: "2026-06-10T13:01:00.000Z"
    });
    while ((store.snapshot().runs.find((run) => run.id === delegated.run.id)?.lastSequence ?? 0) < 5) {
      store.recordRunEvent({
        workspaceId: WS,
        projectId: PROJECT,
        runId: delegated.run.id,
        actorId: "agent_claude_code",
        surface: "claude-code",
        eventType: "CheckpointWritten"
      });
    }
    const snapshot = store.snapshot();
    snapshot.runEvents = snapshot.runEvents.filter(
      (event) => event.runId !== delegated.run.id || [1, 3, 5].includes(event.sequence)
    );
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const watched = await handleDelegationCommand(handlerInput(store, "task:watch", {
        surface: "codex",
        json: true,
        runId: delegated.run.id,
        sinceSequence: 0
      })) as { resyncRequired: boolean };

      expect(watched.resyncRequired).toBe(true);
      const notices = stderrWrite.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes(`[resync] run ${delegated.run.id}:`));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("events 4..4 fell out of the hydration window");
      expect(notices[0]).not.toContain("events 6..5");
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("threads the watched cursor into refresh and clears a proven gap after scoped hydration", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "Hydrate the watched run from its caller cursor.",
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-11T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId: delegated.task.id,
      body: "Did the run-scoped refresh restore continuity?",
      now: "2026-06-11T12:01:00.000Z"
    });
    const authoritativeEvents = [...store.snapshot().runEvents];
    const durableLastSequence = store.snapshot().runs.find((run) => run.id === delegated.run.id)?.lastSequence ?? 0;
    store.snapshot().runEvents = authoritativeEvents.filter(
      (event) => event.runId !== delegated.run.id || event.sequence === durableLastSequence
    );
    const refreshInputs: Array<{ runId?: string; sinceSequence?: number }> = [];

    const watched = await handleDelegationCommand({
      ...handlerInput(store, "task:watch", {
        surface: "codex",
        json: true,
        runId: delegated.run.id,
        sinceSequence: 0
      }),
      refreshRuntimeStoreForPoll: async (refreshInput) => {
        refreshInputs.push(refreshInput);
        if (refreshInputs.length === 2) store.snapshot().runEvents = [...authoritativeEvents];
      }
    }) as {
      reason: string;
      pendingQuestions: Array<{ id: string }>;
      truncated: boolean;
      resyncRequired: boolean;
    };

    expect(refreshInputs).toEqual([
      expect.objectContaining({ runId: delegated.run.id, sinceSequence: 0 }),
      expect.objectContaining({ runId: delegated.run.id, sinceSequence: 0 })
    ]);
    expect(watched).toMatchObject({ reason: "question", truncated: false, resyncRequired: false });
    expect(watched.pendingQuestions.map((question) => question.id)).toEqual([asked.message.id]);
  });

  it("surfaces per-run bounds for every run in an all-tasks watch tick", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = ["first", "second"].map((label) => store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: `Watch ${label} run in all-tasks mode.`,
      assignedActorId: "agent_claude_code",
      assignedSurface: "claude-code",
      now: "2026-06-12T12:00:00.000Z"
    }));
    delegated.forEach((item, index) => {
      store.askDelegationQuestion({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_claude_code",
        surface: "claude-code",
        taskId: item.task.id,
        body: `Question ${index + 1}`,
        now: `2026-06-12T12:0${index + 1}:00.000Z`
      });
    });

    const watched = await handleDelegationCommand(handlerInput(store, "task:watch", {
      surface: "codex",
      json: true,
      sinceTime: "2026-06-12T12:00:30.000Z"
    })) as {
      reason: string;
      runBounds: Record<string, { truncated: boolean; resyncRequired: boolean }>;
    };

    expect(watched.reason).toBe("question");
    expect(Object.keys(watched.runBounds).sort()).toEqual(delegated.map((item) => item.run.id).sort());
    expect(Object.values(watched.runBounds)).toEqual([
      expect.objectContaining({ truncated: false, resyncRequired: false }),
      expect.objectContaining({ truncated: false, resyncRequired: false })
    ]);
  });
});

it("task messages carries exact packs over readable original messages", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-03T12:00:00.000Z"));
  const store = new InMemoryHubStore(createDemoDataset());
  const { task } = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
    assignedActorId: ACTOR, instructions: "Pack fixture", now: new Date().toISOString() });
  store.snapshot().workflowTasks.find((row) => row.id === task.id)!.version = 1;
  const decisionRoot = { workspaceId: WS, projectId: PROJECT, kind: "workflow-task", id: task.id, version: 1 };
  const ids = ["a", "b"].map((key) => store.askDelegationQuestion({ workspaceId: WS, projectId: PROJECT,
    actorId: ACTOR, surface: "codex", taskId: task.id, body: "Choose channel", options: ["stable", "beta"],
    proposedDefault: "stable", metadata: { decisionRoot }, idempotencyKey: key, now: new Date().toISOString() }).message.id).sort();
  const result = await handleDelegationCommand(handlerInput(store, "task:messages", { taskId: task.id })) as any;
  expect(result.messages.map((message: any) => message.id).sort()).toEqual(ids);
  expect(result.questionPacks).toMatchObject([{ messageIds: ids, unresolvedMessageIds: ids, coverage: { messages: "unknown", dependencies: "unknown" } }]);
});

it("derives a fresh question replay identity when the explicit root version changes", () => {
  const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: "fixture_task", body: "Choose channel" };
  const decisionRoot = { workspaceId: WS, projectId: PROJECT, kind: "workflow-task" as const, id: "fixture_task", version: 1 };
  expect(defaultTaskAskIdempotencyKey({ ...input, decisionRoot })).not.toBe(defaultTaskAskIdempotencyKey({ ...input, decisionRoot: { ...decisionRoot, version: 2 } }));
  expect(defaultTaskAskIdempotencyKey(input)).toBe(defaultTaskAskIdempotencyKey({ ...input, decisionRoot: undefined }));
});

// N1-FU1: core records which stored strings the size cap cut (`truncatedFields`); these verbs
// write those envelopes, so they are the ones that have to say it.
describe("stored envelope truncation report (N1-FU1)", () => {
  const CAP = 800;
  // A marker the notice must never repeat: the report carries paths and lengths, never content.
  const CONTENT_MARKER = "QZX-CUT-CONTENT";
  const longText = (length: number) => CONTENT_MARKER.repeat(Math.ceil(length / CONTENT_MARKER.length)).slice(0, length);
  const delegateFlags = (extra: Record<string, unknown> = {}) => ({
    content: "Summarize the attached report.",
    surface: "codex",
    assignedActor: ACTOR,
    assignedSurface: "codex",
    ...extra
  });

  function captureStderr(): { lines: () => string[] } {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return { lines: () => spy.mock.calls.map((call) => String(call[0])) };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("delegate", () => {
    it("names the cut context path with both lengths under --json and writes no note", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({
        json: true,
        input: JSON.stringify({ report: longText(4_000), ticket: "short" })
      }))) as { task: { safeInput: { context: { report: string } } }; truncation?: unknown };

      expect(delegated.truncation).toEqual({
        safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }]
      });
      expect(delegated.task.safeInput.context.report.length).toBeLessThan(4_000);
      expect(JSON.stringify(delegated.truncation)).not.toContain(CONTENT_MARKER);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    });

    it("writes one stderr note in human mode, leaves the payload shape alone and never prints content", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({
        input: JSON.stringify({ report: longText(4_120), appendix: longText(900) })
      }))) as Record<string, unknown>;

      expect("truncation" in delegated).toBe(false);
      const notes = stderr.lines().filter((line) => line.startsWith("note:"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toBe(
        "note: 2 field(s) in the stored task input were shortened by the size cap "
        + "(context.report: 4,120 -> 800, context.appendix: 900 -> 800); "
        + "the delegate still receives the full instructions; source and context values exist only in this stored copy.\n"
      );
      expect(notes[0]).not.toContain(CONTENT_MARKER);
      expect(process.exitCode).toBeUndefined();
    });

    it("reports over-cap instructions while the delegate copy stays whole", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const instructions = longText(2_000);

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({
        json: true,
        content: instructions
      }))) as { task: { description?: string }; delegation: { instructions: string }; truncation?: { safeInput?: Array<{ path: string }> } };

      expect(delegated.truncation?.safeInput).toEqual([{ path: "instructions", originalLength: 2_000, keptLength: CAP }]);
      // The notice says the delegate still gets the full instructions: hold it to that.
      expect(delegated.delegation.instructions).toBe(instructions);
      expect(delegated.task.description).toBe(instructions);
    });

    it.each([
      ["--json", { json: true }],
      ["human", {}]
    ])("adds nothing when no string is over the cap (%s)", async (_label, mode) => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());

      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({
        ...mode,
        input: JSON.stringify({ report: longText(CAP) })
      }))) as Record<string, unknown>;

      // The base shape: the core delegate result plus the launch disclosure, nothing else.
      expect(Object.keys(delegated).sort()).toEqual([
        "approval", "approvalReceipt", "delegation", "delegationReceipt", "launchRequired", "nextAction",
        "receipt", "run", "spawned", "task"
      ]);
      expect((delegated.task as { safeInput: Record<string, unknown> }).safeInput).not.toHaveProperty("truncatedFields");
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });

    it("returns the same report when the same delegate is replayed", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const flags = delegateFlags({
        json: true,
        idempotencyKey: "n1-fu1-replay",
        input: JSON.stringify({ report: longText(4_000) })
      });

      const first = await handleDelegationCommand(handlerInput(store, "delegate", flags)) as { task: { id: string }; truncation?: unknown };
      const replay = await handleDelegationCommand(handlerInput(store, "delegate", flags)) as { task: { id: string }; truncation?: unknown };

      expect(replay.task.id).toBe(first.task.id);
      expect(first.truncation).toEqual({ safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }] });
      expect(replay.truncation).toEqual(first.truncation);
    });

    it("caps the note at five named fields and one line, whatever the keys contain", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const context: Record<string, string> = { "line\nbreak\u001b[31m": longText(CAP + 1) };
      for (let index = 0; index < 7; index += 1) context[`part${index}`] = longText(CAP + 1);

      const human = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({
        input: JSON.stringify(context)
      }))) as { task: { safeInput: { truncatedFields: unknown[] } } };

      const notes = stderr.lines().filter((line) => line.startsWith("note:"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("note: 8 field(s) in the stored task input");
      expect(notes[0]).toContain("(context.line?break?[31m: 801 -> 800, context.part0: 801 -> 800");
      expect(notes[0]).toContain(", and 3 more; --json lists all)");
      expect(notes[0]?.slice(0, -1)).not.toMatch(/[^\x20-\x7e]/);
      // The stored marker (what --json reports) is not re-bounded by the note's display limit.
      expect(human.task.safeInput.truncatedFields).toHaveLength(8);
    });
  });

  describe("delegate-batch", () => {
    function lanesFile(items: unknown[]): string {
      const dir = mkdtempSync(join(tmpdir(), "serai-delegation-handler-batch-"));
      tempDirs.push(dir);
      const file = join(dir, "lanes.json");
      writeFileSync(file, JSON.stringify(items));
      return file;
    }
    const lanes = () => lanesFile([
      { content: "Lane zero.", assignedActor: ACTOR, assignedSurface: "codex", context: { report: longText(4_000) } },
      { content: "Lane one.", assignedActor: ACTOR, assignedSurface: "codex", context: { report: "short" } },
      { content: "Lane two.", assignedActor: ACTOR, assignedSurface: "codex", context: { notes: longText(1_000), log: longText(900) } }
    ]);

    it("persists the explicit all-plus-verification declaration from CLI flags", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const batch = await handleDelegationCommand(handlerInput(store, "delegate-batch", {
        surface: "codex", file: lanesFile([{ content: "Verified batch declaration" }]),
        joinPolicy: "all", requireFleetVerification: true
      })) as { fanOutGroupId: string; parentRun: { safeSummary: Record<string, unknown> } };
      expect(batch.parentRun.safeSummary).toMatchObject({
        fanOutJoinPolicies: { [batch.fanOutGroupId]: "all" },
        fanOutVerificationRequired: { [batch.fanOutGroupId]: true }
      });
    });

    it("aggregates the cut fields per child index under --json", async () => {
      const store = new InMemoryHubStore(createDemoDataset());

      const batch = await handleDelegationCommand(handlerInput(store, "delegate-batch", {
        json: true,
        surface: "codex",
        file: lanes()
      })) as { items: Array<{ task: { id: string } }>; truncation?: unknown };

      expect(batch.items).toHaveLength(3);
      expect(batch.items.every((item) => typeof item.task.id === "string" && item.task.id.length > 0)).toBe(true);
      expect(batch.truncation).toEqual({
        items: [
          { index: 0, taskId: batch.items[0]?.task.id, safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }] },
          {
            index: 2,
            taskId: batch.items[2]?.task.id,
            safeInput: [
              { path: "context.notes", originalLength: 1_000, keptLength: CAP },
              { path: "context.log", originalLength: 900, keptLength: CAP }
            ]
          }
        ]
      });
    });

    it("writes one stderr note naming the child index in human mode", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());

      const batch = await handleDelegationCommand(handlerInput(store, "delegate-batch", {
        surface: "codex",
        file: lanes()
      })) as Record<string, unknown>;

      expect("truncation" in batch).toBe(false);
      const notes = stderr.lines().filter((line) => line.startsWith("note:"));
      expect(notes).toEqual([
        "note: 3 field(s) in the stored task input of 2 child task(s) were shortened by the size cap "
        + "(item 0 context.report: 4,000 -> 800, item 2 context.notes: 1,000 -> 800, item 2 context.log: 900 -> 800); "
        + "the delegate still receives the full instructions; source and context values exist only in this stored copy.\n"
      ]);
      expect(notes[0]).not.toContain(CONTENT_MARKER);
    });

    it("adds nothing when no child was cut", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());

      const batch = await handleDelegationCommand(handlerInput(store, "delegate-batch", {
        json: true,
        surface: "codex",
        file: lanesFile([{ content: "Only lane.", assignedActor: ACTOR, assignedSurface: "codex", context: { report: "short" } }])
      })) as Record<string, unknown>;

      expect("truncation" in batch).toBe(false);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });
  });

  describe("task-complete", () => {
    async function delegatedTaskId(store: InMemoryHubStore): Promise<string> {
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({ json: true }))) as { task: { id: string } };
      return delegated.task.id;
    }

    it("names the cut result path on the --json point envelope", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: "done", findings: [{ detail: longText(3_000) }] })
      })) as { state: string; value: { task: { status: string } }; truncation?: unknown };

      expect(completed.state).toBe("found");
      expect(completed.value.task.status).toBe("succeeded");
      expect(completed.truncation).toEqual({
        safeResult: [{ path: "findings[0].detail", originalLength: 3_000, keptLength: CAP }]
      });
      expect(JSON.stringify(completed.truncation)).not.toContain(CONTENT_MARKER);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    });

    it("says in human mode that the stored result is the only copy, without the content", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
        taskId,
        input: JSON.stringify({ summary: longText(1_500) })
      })) as Record<string, unknown>;

      expect(Object.keys(completed).sort()).not.toContain("truncation");
      expect((completed.task as { status: string }).status).toBe("succeeded");
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([
        "note: 1 field(s) in the stored task result were shortened by the size cap (summary: 1,500 -> 800); "
        + "the stored result is the only copy, so the cut text is not recoverable from the hub.\n"
      ]);
      expect(stderr.lines().join("")).not.toContain(CONTENT_MARKER);
      expect(process.exitCode).toBeUndefined();
    });

    it("is not suppressed by a caller-supplied empty marker", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: longText(1_500), truncatedFields: [] })
      })) as { truncation?: unknown };

      expect(completed.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
    });

    it("does not report a forged marker when nothing was cut", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "task-complete", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: "done", truncatedFields: [{ path: "forged", originalLength: 9_000, keptLength: CAP }] })
      })) as Record<string, unknown>;

      expect(Object.keys(completed).sort()).toEqual(["committed", "idempotencyKey", "state", "value"]);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });
  });

  // N1-FU1d: fleet lanes close with `hub lane done`, which writes the same result envelope through
  // the direct (non-point) completion, so its result is `{ task, receipt, ... }` with no point wrapper.
  describe("lane:done", () => {
    async function delegatedTaskId(store: InMemoryHubStore): Promise<string> {
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", delegateFlags({ json: true }))) as { task: { id: string } };
      return delegated.task.id;
    }

    async function underCapKeys(json: boolean): Promise<string[]> {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);
      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        ...(json ? { json: true } : {}),
        input: JSON.stringify({ summary: "done" })
      })) as Record<string, unknown>;
      return Object.keys(completed).sort();
    }

    it("names the cut result path at the top level under --json and writes no note", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: longText(1_500) })
      })) as { task: { status: string; safeResult: { summary: string } }; truncation?: { safeResult?: unknown[] } };

      expect(completed.task.status).toBe("succeeded");
      expect(completed.truncation?.safeResult?.[0]).toEqual({ path: "summary", originalLength: 1_500, keptLength: CAP });
      expect(completed.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
      expect(JSON.stringify(completed.truncation)).not.toContain(CONTENT_MARKER);
      expect(Object.keys(completed).sort()).toEqual([...await underCapKeys(true), "truncation"].sort());
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    });

    it.each(["bogus", "cancelled", "running", "waiting_approval", "timeout", ""])("refuses the non-terminal --runStatus %s and leaves the lane open", async (runStatus) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const before = structuredClone(store.snapshot());
      await expect(handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        runStatus,
        input: JSON.stringify({ summary: "done" })
      }))).rejects.toMatchObject({
        name: "CliInputError",
        transient: false,
        message: `Unknown run status "${runStatus}". Expected one of: succeeded, failed, blocked`
      });

      expect(store.snapshot()).toEqual(before);
    });

    // The report follows the stored envelope, not the outcome: a lane that closes failed or blocked
    // with an over-cap result loses the same text and has to be told the same way.
    it.each([
      ["failed", "--json", true],
      ["failed", "human", false],
      ["blocked", "--json", true],
      ["blocked", "human", false]
    ] as const)("reports an over-cap result on a %s completion (%s)", async (runStatus, _mode, json) => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        runStatus,
        reason: "The lane could not finish.",
        ...(json ? { json: true } : {}),
        input: JSON.stringify({ summary: longText(1_500), detail: "short" })
      })) as { task: { status: string; safeResult: { summary: string; detail: string } }; truncation?: unknown };

      expect(completed.task.status).toBe(runStatus);
      expect(completed.task.safeResult.summary.length).toBeLessThan(1_500);
      expect(completed.task.safeResult.detail).toBe("short");
      const notes = stderr.lines().filter((line) => line.startsWith("note:"));
      if (json) {
        expect(completed.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
        expect(JSON.stringify(completed.truncation)).not.toContain(CONTENT_MARKER);
        expect(notes).toEqual([]);
      } else {
        expect("truncation" in completed).toBe(false);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("(summary: 1,500 -> 800)");
        expect(notes[0]).not.toContain(CONTENT_MARKER);
      }
      expect(process.exitCode).toBeUndefined();
    });

    it.each(["failed", "blocked"] as const)("adds nothing to a %s completion whose result is under the cap", async (runStatus) => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        runStatus,
        json: true,
        input: JSON.stringify({ summary: longText(CAP) })
      })) as Record<string, unknown>;

      expect((completed.task as { status: string }).status).toBe(runStatus);
      expect("truncation" in completed).toBe(false);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });

    it("writes one stderr note in human mode and returns the under-cap key set", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        input: JSON.stringify({ summary: longText(1_500) })
      })) as { task: { status: string } };

      expect(Object.keys(completed).sort()).toEqual(await underCapKeys(false));
      expect(completed.task.status).toBe("succeeded");
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([
        "note: 1 field(s) in the stored task result were shortened by the size cap (summary: 1,500 -> 800); "
        + "the stored result is the only copy, so the cut text is not recoverable from the hub.\n"
      ]);
      expect(stderr.lines().join("")).not.toContain(CONTENT_MARKER);
      expect(process.exitCode).toBeUndefined();
    });

    it.each([
      ["--summary", (text: string) => ({ flags: { summary: text }, argv: ["lane", "done", "--summary", text, "--json"] })],
      ["positional text", (text: string) => ({ flags: {}, argv: ["lane", "done", text, "--json"] })],
      ["positional text after --json", (text: string) => ({ flags: {}, argv: ["lane", "done", "--json", text] })]
    ])("reports an over-cap summary given as %s", async (_label, build) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);
      const { flags, argv } = build(longText(1_500));

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", { taskId, json: true, ...flags }, argv)) as {
        task: { safeResult: { summary: string } };
        truncation?: unknown;
      };

      expect(completed.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
      expect(completed.task.safeResult.summary.startsWith(longText(700))).toBe(true);
    });

    it("adds no key and no note when nothing is over the cap", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: longText(CAP) })
      })) as Record<string, unknown>;

      expect("truncation" in completed).toBe(false);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });

    it("is not suppressed by a caller-supplied empty marker", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: longText(1_500), truncatedFields: [] })
      })) as { truncation?: unknown };

      expect(completed.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
    });

    it("does not report a forged marker when nothing was cut", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const taskId = await delegatedTaskId(store);

      const completed = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId,
        json: true,
        input: JSON.stringify({ summary: "done", truncatedFields: [{ path: "forged", originalLength: 9_000, keptLength: CAP }] })
      })) as Record<string, unknown>;

      expect(Object.keys(completed).sort()).toEqual(await underCapKeys(true));
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
    });

    it("leaves a --json error envelope untouched when the completion is refused", async () => {
      const stderr = captureStderr();
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = await handleDelegationCommand(handlerInput(store, "delegate", contractedLaneFlags(
        "Refuse an over-cap summary-only completion."
      ))) as { task: { id: string } };

      const refused = await handleDelegationCommand(handlerInput(store, "lane:done", {
        taskId: delegated.task.id,
        json: true,
        summary: longText(1_500)
      })) as Record<string, unknown>;

      expect(Object.keys(refused)).toEqual(["error"]);
      expect(stderr.lines().filter((line) => line.startsWith("note:"))).toEqual([]);
      expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id })?.safeResult).toBeUndefined();
    });
  });
});

describe("task watch exact caller cursor", () => {
  function watchedFixture() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:01:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
      assignedActorId: "agent_claude_code", assignedSurface: "claude-code",
      instructions: "Watch exact offset cursor evidence.", now: "2026-06-10T12:00:00.000Z"
    });
    store.askDelegationQuestion({
      workspaceId: WS, projectId: PROJECT, actorId: "agent_claude_code", surface: "claude-code",
      taskId: delegated.task.id, body: "Keep this live question visible to wake one watch tick.",
      now: "2026-06-10T12:00:00.000Z"
    });
    return { store, delegated };
  }

  it("preserves offset cursor nanoseconds through the real task-watch handler", async () => {
    const { store, delegated } = watchedFixture();
    const times = ["2026-06-10T12:00:00.000000400Z", "2026-06-10T12:00:00.000000600Z"];
    times.forEach((now, index) => store.noteDelegationProgress({
      workspaceId: WS, projectId: PROJECT, actorId: "agent_claude_code", surface: "claude-code",
      taskId: delegated.task.id, note: `Cursor-side progress ${index}`, now
    }));
    const result = await handleDelegationCommand(handlerInput(store, "task:watch", {
      surface: "codex", json: true, sinceTime: "2026-06-10T15:00:00.000000500+03:00"
    })) as { reason: string; newProgress: { occurredAt: string }[]; sinceTime: string };
    expect(result.reason).toBe("question");
    expect(result.newProgress.map((event) => event.occurredAt)).toEqual([times[1]]);
    expect(result.sinceTime).toBe(times[1]);
  });

  it.each(["", " ", "2026-02-30T12:00:00Z", "2026-06-10T12:00:00"])(
    "refuses an explicit invalid cursor before any refresh (%j)", async (sinceTime) => {
      const { store } = watchedFixture();
      let refreshes = 0;
      const before = JSON.stringify(store.snapshot());
      await expect(handleDelegationCommand({
        ...handlerInput(store, "task:watch", { surface: "codex", json: true, sinceTime }),
        refreshRuntimeStoreForPoll: async () => { refreshes += 1; }
      })).rejects.toThrow(/--sinceTime must be a strict ISO-8601 UTC timestamp/);
      expect(refreshes).toBe(0);
      expect(JSON.stringify(store.snapshot())).toBe(before);
    }
  );
});
