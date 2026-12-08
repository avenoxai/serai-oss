import { describe, expect, it, vi } from "vitest";

import {
  listDelegationMessagesFromStore,
  readDelegationMessageFromStore,
  readDelegationTaskFromStore,
  type DelegationAuthoritativeReadStore
} from "../src/delegation-watch.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { isStoreTemporarilyUnavailableError } from "../src/store/transient-retry.js";
import type { StoreBackendCapabilities } from "../src/contracts/backend-capabilities.js";
import type { HubDataset } from "../src/types.js";

const NOW = "2026-07-20T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";
const MISSING_TASK = "00000000-0000-4000-8000-00000000dead";
const MISSING_MESSAGE = "00000000-0000-4000-8000-0000000000aa";
const SCOPE = { workspaceId: WS, projectId: PROJECT };

function authoritativeTask() {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Exercise the fresh delegation read seam.",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    now: NOW
  });
  return { store, delegated };
}

/** Stamp the LAST hydration of this store's dataset as an execution-family degrade. */
function stampDegraded(store: InMemoryHubStore) {
  setDatasetHydrationDiagnostics(store.snapshot(), {
    source: "supabase",
    generatedAt: NOW,
    degraded: true,
    degradedFacets: ["executionControl"],
    tables: []
  });
}

function splitAuthority(
  snapshotStore: InMemoryHubStore,
  authoritativeStore: InMemoryHubStore,
  options: { backendKind?: string; pointReadsAuthoritative?: boolean } = {}
) {
  const readWorkflowTaskPoint = vi.fn((input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) =>
    authoritativeStore.readWorkflowTaskPoint(input)
  );
  const readDelegationMessagePoint = vi.fn((input: Parameters<InMemoryHubStore["readDelegationMessagePoint"]>[0]) =>
    authoritativeStore.readDelegationMessagePoint(input)
  );
  const store: DelegationAuthoritativeReadStore = {
    capabilities: { backendKind: options.backendKind ?? "mirror" },
    delegationPointReadsAuthoritative: options.pointReadsAuthoritative,
    snapshot: () => snapshotStore.snapshot(),
    readWorkflowTaskPoint,
    readDelegationMessagePoint
  };
  return { store, readWorkflowTaskPoint, readDelegationMessagePoint };
}


/**
 * The shape `SupabaseHubStore` actually has: `implements HubStore`, a CACHED dataset returned by
 * `snapshot()`, and point reads that leave the process for the durable ledger
 * (supabase-store.ts routes readWorkflowTaskPoint to the remote repository impl). No test seam —
 * the staleness and the second authority are both real properties of this topology.
 */
class SupabaseShapedStore {
  readonly capabilities = { backendKind: "supabase" } as StoreBackendCapabilities;
  pointReads = 0;

  constructor(private readonly cached: HubDataset, private readonly durable: InMemoryHubStore) {}

  snapshot(): HubDataset {
    return this.cached;
  }

  async readWorkflowTaskPoint(input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) {
    this.pointReads += 1;
    return this.durable.readWorkflowTaskPoint(input);
  }

  async readDelegationMessagePoint(input: Parameters<InMemoryHubStore["readDelegationMessagePoint"]>[0]) {
    this.pointReads += 1;
    return this.durable.readDelegationMessagePoint(input);
  }
}

/**
 * The shape `MirrorSnapshotStore` actually has: `extends InMemoryHubStore` with mirror
 * capabilities and NO point-read override, so `readWorkflowTaskPoint` scans the very dataset
 * `snapshot()` returns (in-memory.ts). There is no second authority to arbitrate against.
 */
class MirrorShapedStore extends InMemoryHubStore {
  override readonly capabilities: StoreBackendCapabilities = {
    backendKind: "mirror",
    approvalReservationAtomicity: "process-local",
    workflowClaimAtomicity: "process-local",
    triggerDispatchAtomicity: "process-local"
  };
}

describe("fresh-task delegation read arbitration", () => {
  it("reads task brief data and messages when only the authoritative store has the task", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const asked = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Which scoped read should win?",
      now: NOW
    });
    const stale = new InMemoryHubStore(createDemoDataset());
    const split = splitAuthority(stale, authoritative);

    const taskValue = await readDelegationTaskFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id
    });
    const listed = await listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: NOW
    });

    expect(taskValue.task.id).toBe(delegated.task.id);
    expect(taskValue.delegation?.taskId).toBe(delegated.task.id);
    expect(listed.task?.id).toBe(delegated.task.id);
    expect(listed.messages.map((message) => message.id)).toEqual([asked.message.id]);
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(2);
  });

  it("authoritatively refreshes a keyed empty message list instead of returning stale empty", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const stale = new InMemoryHubStore(authoritative.snapshot());
    const asked = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Did the new question reach the point read?",
      now: NOW
    });
    const split = splitAuthority(stale, authoritative);

    const listed = await listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: NOW
    });

    expect(listed.messages.map((message) => message.id)).toEqual([asked.message.id]);
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(1);
  });

  it("reconciles a stale non-empty snapshot with a newer committed message", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const first = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This question is already in the mirror.",
      now: NOW
    });
    const stale = new InMemoryHubStore(authoritative.snapshot());
    const second = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This newer committed question must not disappear.",
      now: "2026-07-20T12:00:01.000Z"
    });
    const split = splitAuthority(stale, authoritative, { backendKind: "supabase" });

    const listed = await listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: "2026-07-20T12:00:02.000Z"
    });

    expect(listed.messages.map((message) => message.id)).toEqual([
      first.message.id,
      second.message.id
    ]);
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(1);
  });

  it("reconciles a mirror snapshot when its wrapper routes point reads to a newer authority", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const first = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This question is already in the mirror.",
      now: NOW
    });
    const stale = new InMemoryHubStore(authoritative.snapshot());
    const second = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This live question must win over the non-empty mirror snapshot.",
      now: "2026-07-20T12:00:01.000Z"
    });
    const split = splitAuthority(stale, authoritative, { pointReadsAuthoritative: true });

    const listed = await listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: "2026-07-20T12:00:02.000Z"
    });

    expect(listed.messages.map((message) => message.id)).toEqual([
      first.message.id,
      second.message.id
    ]);
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(1);
  });

  // BLOCKING-1 regression (review rev-q1-q4.md). The first version of this fix gated arbitration on
  // `backendKind === "mirror" && mirrorSyncedAt !== undefined` and was a proven production no-op:
  // MirrorSnapshotStore inherits InMemoryHubStore's point read, so the "authoritative" read
  // re-scanned the same stale dataset, while Supabase — the one backend with a genuinely remote
  // point read — was excluded by the guard outright. These two cases pin the discriminator to the
  // real topology, through the production inheritance shapes rather than a split-store seam.
  it("arbitrates a stale non-empty supabase snapshot against the durable point read", async () => {
    const { store: durable, delegated } = authoritativeTask();
    const first = durable.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This question is already in the cached dataset.",
      now: NOW
    });
    // The cached dataset is a snapshot of the ledger taken BEFORE the second commit landed.
    const cached = new InMemoryHubStore(durable.snapshot()).snapshot();
    const second = durable.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "This newer durably-committed question must not disappear.",
      now: "2026-07-20T12:00:01.000Z"
    });
    const store = new SupabaseShapedStore(cached, durable);

    const listed = await listDelegationMessagesFromStore(store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: "2026-07-20T12:00:02.000Z"
    });

    expect(listed.messages.map((message) => message.id)).toEqual([first.message.id, second.message.id]);
    expect(listed.messages.map((message) => message.id)).toContain(second.message.id);
    expect(store.pointReads).toBe(1);
  });

  it("does not put a mirror-shaped store on the arbitration path, because its point read is the same dataset", async () => {
    const { store: durable, delegated } = authoritativeTask();
    const first = durable.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "The mirror snapshot carries only this one.",
      now: NOW
    });
    const mirror = new MirrorShapedStore(durable.snapshot());
    durable.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Committed after the mirror snapshot was written.",
      now: "2026-07-20T12:00:01.000Z"
    });
    const point = vi.spyOn(mirror, "readWorkflowTaskPoint");

    const listed = await listDelegationMessagesFromStore(mirror, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: "2026-07-20T12:00:02.000Z"
    });

    // The mirror still lags — that staleness is closed by the sync drain that rewrites the
    // snapshot, NOT by a read. Spending a point read here would only substitute the stale
    // dataset for itself, which is exactly the no-op this regression exists to prevent.
    expect(listed.messages.map((message) => message.id)).toEqual([first.message.id]);
    expect(point).not.toHaveBeenCalled();
  });

  it("preserves the exact not-found error only after authoritative task absence", async () => {
    const stale = new InMemoryHubStore(createDemoDataset());
    const authoritative = new InMemoryHubStore(createDemoDataset());
    const split = splitAuthority(stale, authoritative);

    await expect(readDelegationTaskFromStore(split.store, { ...SCOPE, taskId: MISSING_TASK }))
      .rejects.toThrow(new RegExp(`^Workflow task ${MISSING_TASK} not found in scope\\.$`));
    await expect(listDelegationMessagesFromStore(split.store, { ...SCOPE, taskId: MISSING_TASK }))
      .rejects.toThrow(new RegExp(`^Workflow task ${MISSING_TASK} not found in scope\\.$`));
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(2);
  });

  it("never reports not-found under degradation once the point read cannot confirm the miss", async () => {
    const stale = new InMemoryHubStore(createDemoDataset());
    stampDegraded(stale);
    const authoritative = new InMemoryHubStore(createDemoDataset());
    const split = splitAuthority(stale, authoritative);

    let thrown: unknown;
    try {
      await readDelegationTaskFromStore(split.store, { ...SCOPE, taskId: MISSING_TASK });
    } catch (error) {
      thrown = error;
    }

    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).not.toMatch(/not found in scope/i);
    // The keyed read is consulted FIRST; degradation is a verdict only after it failed to answer.
    expect(split.readWorkflowTaskPoint).toHaveBeenCalledTimes(1);
  });

  it("keeps a degraded miss retryable for the message read instead of a false undefined", async () => {
    const stale = new InMemoryHubStore(createDemoDataset());
    stampDegraded(stale);
    const authoritative = new InMemoryHubStore(createDemoDataset());
    const split = splitAuthority(stale, authoritative);

    let thrown: unknown;
    try {
      await readDelegationMessageFromStore(split.store, { ...SCOPE, messageId: MISSING_MESSAGE, now: NOW });
    } catch (error) {
      thrown = error;
    }

    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect(split.readDelegationMessagePoint).toHaveBeenCalledTimes(1);
  });

  it("still answers a degraded-facet read the point op can serve", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const asked = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Does an unrelated degraded facet still kill this read?",
      now: NOW
    });
    const stale = new InMemoryHubStore(createDemoDataset());
    stampDegraded(stale);
    const split = splitAuthority(stale, authoritative);

    const taskValue = await readDelegationTaskFromStore(split.store, { ...SCOPE, taskId: delegated.task.id });
    const listed = await listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: NOW
    });
    const message = await readDelegationMessageFromStore(split.store, {
      ...SCOPE,
      messageId: asked.message.id,
      now: NOW
    });

    expect(taskValue.task.id).toBe(delegated.task.id);
    expect(listed.task?.id).toBe(delegated.task.id);
    expect(listed.messages.map((item) => item.id)).toEqual([asked.message.id]);
    expect(message?.id).toBe(asked.message.id);
  });

  it("keeps in-memory datasets converting a degraded miss without any point read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    stampDegraded(store);
    const point = vi.spyOn(store, "readWorkflowTaskPoint");

    let thrown: unknown;
    try {
      await readDelegationTaskFromStore(store, { ...SCOPE, taskId: MISSING_TASK });
    } catch (error) {
      thrown = error;
    }

    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).not.toMatch(/not found in scope/i);
    expect(point).not.toHaveBeenCalled();
  });

  it("surfaces a retryable unavailable error when authority cannot confirm the miss", async () => {
    const stale = new InMemoryHubStore(createDemoDataset());
    const store: DelegationAuthoritativeReadStore = {
      capabilities: { backendKind: "mirror" },
      snapshot: () => stale.snapshot(),
      readWorkflowTaskPoint: vi.fn(async () => ({
        state: "unavailable" as const,
        committed: false,
        retryable: true,
        failure: "workflow task point read timed out"
      })),
      readDelegationMessagePoint: vi.fn(async () => ({ state: "absent" as const }))
    };

    let thrown: unknown;
    try {
      await readDelegationTaskFromStore(store, { ...SCOPE, taskId: MISSING_TASK });
    } catch (error) {
      thrown = error;
    }

    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as { retryable?: boolean }).retryable).toBe(true);
    expect((thrown as Error).message).not.toMatch(/not found in scope/i);
  });

  it("confirms a message miss authoritatively before returning undefined", async () => {
    const stale = new InMemoryHubStore(createDemoDataset());
    const authoritative = new InMemoryHubStore(createDemoDataset());
    const split = splitAuthority(stale, authoritative);

    await expect(readDelegationMessageFromStore(split.store, {
      ...SCOPE,
      messageId: MISSING_MESSAGE,
      now: NOW
    })).resolves.toBeUndefined();
    expect(split.readDelegationMessagePoint).toHaveBeenCalledTimes(1);
  });

  it("performs zero point reads when the hydrated dataset already has the rows", async () => {
    const { store: authoritative, delegated } = authoritativeTask();
    const asked = authoritative.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Does the happy path remain local?",
      now: NOW
    });
    const hydrated = new InMemoryHubStore(authoritative.snapshot());
    const split = splitAuthority(hydrated, authoritative);

    await expect(readDelegationTaskFromStore(split.store, { ...SCOPE, taskId: delegated.task.id }))
      .resolves.toMatchObject({ task: { id: delegated.task.id } });
    await expect(listDelegationMessagesFromStore(split.store, {
      ...SCOPE,
      taskId: delegated.task.id,
      status: ["pending"],
      now: NOW
    })).resolves.toMatchObject({ messages: [{ id: asked.message.id }] });
    await expect(readDelegationMessageFromStore(split.store, {
      ...SCOPE,
      messageId: asked.message.id,
      now: NOW
    })).resolves.toMatchObject({ id: asked.message.id });

    expect(split.readWorkflowTaskPoint).not.toHaveBeenCalled();
    expect(split.readDelegationMessagePoint).not.toHaveBeenCalled();
  });

  it("keeps in-memory datasets authoritative without invoking their point fallback", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const point = vi.spyOn(store, "readWorkflowTaskPoint");

    await expect(readDelegationTaskFromStore(store, { ...SCOPE, taskId: MISSING_TASK }))
      .rejects.toThrow(/not found in scope/);
    expect(point).not.toHaveBeenCalled();
  });
});
