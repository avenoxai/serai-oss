import { beforeEach, describe, expect, it } from "vitest";

import {
  createDemoDataset,
  delegationPointReadOutrunsSnapshot,
  InMemoryHubStore,
  listDelegationMessagesFromDataset,
  listDelegationMessagesFromStore,
  readDelegationMessageFromStore,
  type DelegationAuthoritativeReadStore,
  type HubDataset,
  type ListDelegationMessagesInput
} from "../src/index.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const OTHER_PROJECT = "00000000-0000-4000-8000-0000000000aa";

/**
 * SP-8 fixture: the topology the narrow read exists for. The authority holds the real rows
 * (what a keyed point read reaches); the SNAPSHOT is what an unhydrated — or narrowed — facet
 * diet leaves behind. A store shaped like this proves the keyed path answers without the
 * workspace execution window, because its snapshot has no delegation rows at all.
 */
function unhydratedSnapshotStore(authority: InMemoryHubStore): DelegationAuthoritativeReadStore & {
  pointReads: { tasks: number; messages: number };
} {
  const full = authority.snapshot();
  const narrowed: HubDataset = {
    ...full,
    workflowTasks: [],
    delegationRecords: [],
    delegationMessages: []
  };
  const pointReads = { tasks: 0, messages: 0 };
  return {
    pointReads,
    capabilities: { backendKind: "supabase" },
    snapshot: () => narrowed,
    readWorkflowTaskPoint: async (input) => {
      pointReads.tasks += 1;
      return authority.readWorkflowTaskPoint(input);
    },
    readDelegationMessagePoint: async (input) => {
      pointReads.messages += 1;
      return authority.readDelegationMessagePoint(input);
    }
  };
}

/**
 * Both read paths sort a thread by createdAt (then id). Stamping each question a second apart
 * makes the thread's ORDER a real invariant instead of a coin flip between same-millisecond
 * rows sorted by a random id — the ordering assertion below is only meaningful once time is.
 */
function seedThread(store: InMemoryHubStore, options: { questions: string[]; projectId?: string }) {
  const delegated = store.delegateTask({
    workspaceId: WORKSPACE,
    projectId: options.projectId ?? PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions: "SP-8 narrow read fixture",
    assignedActorId: ACTOR,
    assignedSurface: "codex"
  });
  const asked = options.questions.map((body, index) =>
    store.askDelegationQuestion({
      workspaceId: WORKSPACE,
      projectId: options.projectId ?? PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      body,
      proposedDefault: "proceed",
      now: new Date(Date.parse("2026-09-04T00:00:00.000Z") + index * 1_000).toISOString()
    })
  );
  return { taskId: delegated.task.id, messages: asked.map((entry) => entry.message) };
}

describe("delegationPointReadOutrunsSnapshot", () => {
  it.each([
    ["supabase", { capabilities: { backendKind: "supabase" } }, true],
    ["mirror wrapper declaring live point reads", { delegationPointReadsAuthoritative: true }, true],
    ["in-memory", { capabilities: { backendKind: "in-memory" } }, false],
    ["jsonl", { capabilities: { backendKind: "jsonl" } }, false],
    ["mirror", { capabilities: { backendKind: "mirror" } }, false],
    ["unknown topology", {}, false]
  ])("reports %s as %s", (_label, store, expected) => {
    expect(delegationPointReadOutrunsSnapshot(store)).toBe(expected);
  });

  it("treats an explicit authoritative declaration as decisive over a snapshot-backed kind", () => {
    expect(
      delegationPointReadOutrunsSnapshot({
        capabilities: { backendKind: "mirror" },
        delegationPointReadsAuthoritative: true
      })
    ).toBe(true);
  });
});

describe("listDelegationMessagesFromStore (keyed narrow read)", () => {
  let authority: InMemoryHubStore;

  beforeEach(() => {
    authority = new InMemoryHubStore(createDemoDataset());
  });

  it("returns exactly what the wide dataset path returns, without a hydrated snapshot", async () => {
    const seeded = seedThread(authority, { questions: ["first?", "second?", "third?"] });
    const input: ListDelegationMessagesInput = {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      taskId: seeded.taskId,
      limit: Number.MAX_SAFE_INTEGER
    };
    const wide = listDelegationMessagesFromDataset(authority.snapshot(), input);
    const store = unhydratedSnapshotStore(authority);

    const narrow = await listDelegationMessagesFromStore(store, input);

    expect(narrow.messages.map((message) => message.id)).toEqual(wide.messages.map((message) => message.id));
    expect(narrow.messages.map((message) => message.body)).toEqual(["first?", "second?", "third?"]);
    expect(narrow.task?.id).toBe(seeded.taskId);
    // One keyed task read served the whole thread: no workspace window was consulted.
    expect(store.pointReads.tasks).toBe(1);
    expect(store.snapshot().delegationMessages).toEqual([]);
  });

  it("keeps the wide path's scope filtering: a foreign project scope never yields the thread", async () => {
    const seeded = seedThread(authority, { questions: ["scoped?"] });
    const store = unhydratedSnapshotStore(authority);

    await expect(
      listDelegationMessagesFromStore(store, {
        workspaceId: WORKSPACE,
        projectId: OTHER_PROJECT,
        taskId: seeded.taskId,
        limit: Number.MAX_SAFE_INTEGER
      })
    ).rejects.toThrow(new RegExp(`Workflow task ${seeded.taskId} not found in scope\\.`));
  });

  it("returns an empty thread for a task that has no messages, and still names the task", async () => {
    const delegated = authority.delegateTask({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "SP-8 silent lane",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const store = unhydratedSnapshotStore(authority);

    const narrow = await listDelegationMessagesFromStore(store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      taskId: delegated.task.id,
      limit: Number.MAX_SAFE_INTEGER
    });

    // An empty list from the KEYED read is real evidence of silence — unlike the empty list a
    // degraded workspace hydration produces, which is the SP-8 ambiguity.
    expect(narrow.messages).toEqual([]);
    expect(narrow.task?.id).toBe(delegated.task.id);
  });

  it("raises the not-found error for an unknown task instead of an empty list", async () => {
    const store = unhydratedSnapshotStore(authority);
    const missing = "00000000-0000-4000-8000-00000000dead";

    await expect(
      listDelegationMessagesFromStore(store, {
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        taskId: missing,
        limit: Number.MAX_SAFE_INTEGER
      })
    ).rejects.toThrow(new RegExp(`Workflow task ${missing} not found in scope\\.`));
  });

  it("narrows a single question to one keyed message read that matches the wide projection", async () => {
    const seeded = seedThread(authority, { questions: ["only?"] });
    const store = unhydratedSnapshotStore(authority);
    const target = seeded.messages[0]!;

    const narrow = await readDelegationMessageFromStore(store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      messageId: target.id
    });

    expect(narrow?.id).toBe(target.id);
    expect(narrow?.status).toBe("pending");
    expect(store.pointReads.messages).toBe(1);
  });
});
