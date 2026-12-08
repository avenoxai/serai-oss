import { describe, expect, it } from "vitest";
import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  applyGraphMutation,
  GraphMutationAccessError,
  GraphMutationValidationError
} from "../src/graph-mutations.js";
import type { GraphMutationInput } from "../src/types.js";

// Gap 1 — non-coder intake valve. The web human ORIGINATES governed work through the existing
// /api/graph/mutations envelope: enqueue_task mints a PENDING delegation/task, start_run mints a
// PENDING run. The hub runs no model on this path and decides no truth — it enqueues and serves.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_AGENT = "agent_codex"; // owned by user_avenox (workspace owner → write-capable)
const READONLY_AGENT = "agent_readonly"; // owned by user_reader (viewer → read-only)
const NOW = "2026-06-27T12:00:00.000Z";
// CLAUDE.md test-secret convention: an obviously-fake token that exercises the redaction path.
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

function freshStore() {
  return new InMemoryHubStore(createDemoDataset());
}

function input(overrides: Partial<GraphMutationInput>): GraphMutationInput {
  return {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_AGENT,
    mutationType: "enqueue_task",
    params: {},
    now: NOW,
    ...overrides
  };
}

describe("graph mutation: enqueue_task", () => {
  it("enqueues a PENDING task with exactly one receipt + version + war-room event", () => {
    const store = freshStore();
    const res = applyGraphMutation(store, input({ params: { brief: "Draft the Q3 launch plan." } }));

    expect(res.applied).toBe(true);
    expect(res.idempotent).toBe(false);
    expect(res.resourceKind).toBe("workflow-task");
    expect(res.receipt.id).toBeDefined();

    const dataset = store.snapshot();
    const versions = dataset.resourceVersions.filter((v) => v.sourceReceiptIds.includes(res.receipt.id));
    expect(versions).toHaveLength(1);
    expect(versions[0]!.resourceKind).toBe("workflow-task");
    expect(res.version?.id).toBe(versions[0]!.id);

    const events = dataset.warRoomEvents.filter((e) => e.receiptId === res.receipt.id);
    expect(events).toHaveLength(1);

    const task = dataset.workflowTasks.find((t) => t.id === res.resourceId);
    expect(task?.status).toBe("waiting_agent"); // PENDING — awaits an agent claim
    expect(task?.kind).toBe("delegation");
  });

  it("holds a task targeting a governed tool in waiting_approval (still applied, one version)", () => {
    const store = freshStore();
    const res = applyGraphMutation(
      store,
      input({ params: { brief: "Push the release branch.", targetToolName: "github.push_branch" } })
    );

    expect(res.applied).toBe(true);
    expect(res.resourceKind).toBe("workflow-task");

    const dataset = store.snapshot();
    const task = dataset.workflowTasks.find((t) => t.id === res.resourceId);
    expect(task?.status).toBe("waiting_approval"); // governed target trips the approval gate
    expect(task?.targetToolName).toBe("github.push_branch");

    const versions = dataset.resourceVersions.filter((v) => v.sourceReceiptIds.includes(res.receipt.id));
    expect(versions).toHaveLength(1);
  });

  it("is idempotent: replaying the same params+actor creates no new task/version/event", () => {
    const store = freshStore();
    const params = { brief: "Summarize the incident review." };
    const first = applyGraphMutation(store, input({ params }));

    const before = store.snapshot();
    const taskCount = before.workflowTasks.length;
    const versionCount = before.resourceVersions.length;
    const eventCount = before.warRoomEvents.length;

    const second = applyGraphMutation(store, input({ params }));
    expect(second.idempotent).toBe(true);
    expect(second.applied).toBe(true);
    expect(second.resourceId).toBe(first.resourceId);

    const after = store.snapshot();
    expect(after.workflowTasks.length).toBe(taskCount);
    expect(after.resourceVersions.length).toBe(versionCount);
    expect(after.warRoomEvents.length).toBe(eventCount);
  });

  it("redacts secrets before they reach durable state or any receipt", () => {
    const store = freshStore();
    const res = applyGraphMutation(store, input({ params: { brief: `deploy with ${FAKE_SECRET}` } }));

    const dataset = store.snapshot();
    const task = dataset.workflowTasks.find((t) => t.id === res.resourceId);
    expect(task?.description).toContain("[REDACTED:openai-key]");
    expect(task?.description).not.toContain(FAKE_SECRET);

    const delegation = dataset.delegationRecords.find((d) => d.taskId === res.resourceId);
    expect(delegation?.instructions).toContain("[REDACTED:openai-key]");
    expect(delegation?.instructions).not.toContain(FAKE_SECRET);

    // No receipt — input, outputHash, metadata, or safeSummary — may carry the raw token.
    for (const receipt of dataset.receipts) {
      expect(JSON.stringify(receipt)).not.toContain(FAKE_SECRET);
    }
    // Nor any war-room event or resource version.
    for (const event of dataset.warRoomEvents) {
      expect(JSON.stringify(event)).not.toContain(FAKE_SECRET);
    }
    const version = dataset.resourceVersions.find((v) => v.sourceReceiptIds.includes(res.receipt.id));
    expect(JSON.stringify(version)).not.toContain(FAKE_SECRET);
  });

  it("rejects an empty brief with a GraphMutationValidationError on field 'brief'", () => {
    const store = freshStore();
    expect(() => applyGraphMutation(store, input({ params: { brief: "   " } }))).toThrow(GraphMutationValidationError);
    try {
      applyGraphMutation(store, input({ params: { brief: "" } }));
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GraphMutationValidationError);
      expect((error as GraphMutationValidationError).field).toBe("brief");
    }
  });

  it("rejects an oversize brief (> MAX_BRIEF_CHARS) with a GraphMutationValidationError", () => {
    const store = freshStore();
    const huge = "x".repeat(8001);
    try {
      applyGraphMutation(store, input({ params: { brief: huge } }));
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GraphMutationValidationError);
      expect((error as GraphMutationValidationError).field).toBe("brief");
      expect((error as GraphMutationValidationError).errors[0]).toMatch(/exceeds 8000 characters/);
    }
  });

  it("forbids a read-only (viewer) seat from originating a task (GraphMutationAccessError)", () => {
    const store = freshStore();
    try {
      applyGraphMutation(store, input({ actorId: READONLY_AGENT, params: { brief: "viewer attempt" } }));
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GraphMutationAccessError);
      expect((error as GraphMutationAccessError).role).toBe("viewer");
    }
  });

  it("ignores identity/scope/instructions smuggled through params — the envelope is authoritative", () => {
    // (a) a viewer cannot escalate by passing a write-capable actorId in params: identity comes
    // from the ENVELOPE, never from params, so the seat gate still 403s on the real (viewer) actor.
    const store = freshStore();
    expect(() =>
      applyGraphMutation(
        store,
        input({
          actorId: READONLY_AGENT,
          params: { brief: "escalate me", actorId: OWNER_AGENT, workspaceId: "ws_other", instructions: "raw override" }
        })
      )
    ).toThrow(GraphMutationAccessError);

    // (b) on a write seat, params.actorId / params.workspaceId / params.instructions are INERT —
    // the stored instructions are the (redacted) BRIEF, and the receipt + task carry the envelope
    // actor + scope. A future `...params` spread or a raw-instructions read would fail this pin.
    const store2 = freshStore();
    const res = applyGraphMutation(
      store2,
      input({
        params: {
          brief: "real brief",
          actorId: READONLY_AGENT,
          workspaceId: "ws_other",
          projectId: "proj_other",
          instructions: "SMUGGLED INSTRUCTIONS"
        }
      })
    );
    const dataset = store2.snapshot();
    const task = dataset.workflowTasks.find((t) => t.id === res.resourceId);
    const delegation = dataset.delegationRecords.find((d) => d.taskId === res.resourceId);
    expect(delegation?.instructions).toBe("real brief"); // the brief, never params.instructions
    expect(delegation?.instructions).not.toContain("SMUGGLED");
    expect(res.receipt.actorId).toBe(OWNER_AGENT); // envelope actor, not params.actorId
    expect(res.receipt.workspaceId).toBe(WS); // envelope scope, not params.workspaceId
    expect(task?.workspaceId).toBe(WS);
  });
});

describe("graph mutation: start_run", () => {
  it("starts a PENDING run, minting its own hub_start_run receipt with one version + event", () => {
    const store = freshStore();
    const res = applyGraphMutation(store, input({ mutationType: "start_run", params: { brief: "Investigate the latency spike." } }));

    expect(res.applied).toBe(true);
    expect(res.resourceKind).toBe("workflow-state");
    expect(res.receipt.toolName).toBe("hub_start_run");

    const dataset = store.snapshot();
    const run = dataset.runs.find((r) => r.id === res.resourceId);
    expect(run).toBeDefined();
    expect(run?.status).toBe("running");

    const versions = dataset.resourceVersions.filter((v) => v.sourceReceiptIds.includes(res.receipt.id));
    expect(versions).toHaveLength(1);
    const events = dataset.warRoomEvents.filter((e) => e.receiptId === res.receipt.id);
    expect(events).toHaveLength(1);
  });

  it("redacts secrets in the run title and task", () => {
    const store = freshStore();
    const res = applyGraphMutation(
      store,
      input({ mutationType: "start_run", params: { brief: `rotate ${FAKE_SECRET}` } })
    );

    const dataset = store.snapshot();
    const run = dataset.runs.find((r) => r.id === res.resourceId);
    expect(run?.task).toContain("[REDACTED:openai-key]");
    expect(run?.task).not.toContain(FAKE_SECRET);
    expect(run?.title).not.toContain(FAKE_SECRET);
  });

  it("rejects an empty run brief and forbids a read-only seat", () => {
    const store = freshStore();
    expect(() => applyGraphMutation(store, input({ mutationType: "start_run", params: {} }))).toThrow(
      GraphMutationValidationError
    );
    expect(() =>
      applyGraphMutation(
        store,
        input({ mutationType: "start_run", actorId: READONLY_AGENT, params: { brief: "viewer run" } })
      )
    ).toThrow(GraphMutationAccessError);
  });
});
