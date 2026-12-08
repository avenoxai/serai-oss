import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalInput } from "../src/approvals.js";
import { validateApprovalForTool } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

// An idempotency key on an approval request is an authority surface: whatever the replay looks
// like, the caller must end up holding either the ORIGINAL approval with its original request
// receipt, or an error. It must never hold a second approval for the same key, a decision that
// was made about a different payload, or another scope's approval.

const KEY = "approval-replay-key";
const SESSION = "session_approval_replay";
const CONFLICT = /^Approval idempotency key "approval-replay-key" is already held by receipt \S+ for a different tool, risk or input \(approval \S+\); retry with a fresh idempotency key\.$/;

function request(overrides: Partial<ApprovalInput> = {}): ApprovalInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: SESSION,
    toolName: "github.push_branch",
    reason: "ship the reviewed commit",
    riskLevel: "write",
    input: { repo: "avenox/serai", branch: "main" },
    idempotencyKey: KEY,
    ...overrides
  };
}

type Store = InMemoryHubStore | JsonlHubStore | SqliteHubStore;
const tempDirs: string[] = [];
const opened: SqliteHubStore[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-approval-replay-")));
  tempDirs.push(dir);
  return dir;
}

const STORES: Array<[string, () => Store]> = [
  ["in-memory", () => new InMemoryHubStore(createDemoDataset())],
  ["jsonl", () => new JsonlHubStore(createDemoDataset(), join(tempDir(), "events.jsonl"))],
  ["sqlite", () => {
    const store = new SqliteHubStore(createDemoDataset(), join(tempDir(), "store.sqlite"));
    opened.push(store);
    return store;
  }]
];

function counts(store: Store) {
  const snapshot = store.snapshot();
  return { approvals: snapshot.approvals.length, receipts: snapshot.receipts.length };
}

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.each(STORES)("requestApproval idempotent replay (%s)", (_name, open) => {
  it("returns the original pair for an exact replay and mints nothing", () => {
    const store = open();
    const first = store.requestApproval(request());
    const before = counts(store);

    const replay = store.requestApproval(request());

    expect(replay).toEqual(first);
    expect(replay.approval.requestReceiptId).toBe(replay.receipt.id);
    expect(replay.receipt.approvalId).toBe(replay.approval.id);
    expect(counts(store)).toEqual(before);
  });

  it("returns the original decision, linked to the original request receipt, after a human decided", () => {
    const store = open();
    const first = store.requestApproval(request());
    const decided = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "Reviewed.",
      ownerOverride: true
    });
    const before = counts(store);

    const replay = store.requestApproval(request({ reason: "asking again with other words" }));

    expect(replay.approval.id).toBe(first.approval.id);
    expect(replay.approval).toMatchObject({
      status: "approved",
      decisionReceiptId: decided.receipt.id,
      requestReceiptId: first.receipt.id,
      reason: "ship the reviewed commit"
    });
    expect(replay.receipt).toMatchObject({ id: first.receipt.id, approvalId: first.approval.id, status: "blocked" });
    expect(counts(store)).toEqual(before);
    // The replay did not turn the decision into a second pending request.
    expect(store.snapshot().approvals.filter((item) => item.metadata?.idempotencyKey === KEY)).toHaveLength(1);
  });

  it.each([
    ["a different input", { input: { repo: "avenox/serai", branch: "release" } }],
    ["a different tool", { toolName: "github.merge_pull_request" }],
    ["a different risk level", { riskLevel: "destructive" as const }],
    ["a precomputed hash of another input", { input: undefined, inputHash: "0".repeat(64) }]
  ])("refuses %s under the same key, also once the original is approved", (_label, overrides) => {
    const store = open();
    const first = store.requestApproval(request());
    const before = counts(store);

    expect(() => store.requestApproval(request(overrides))).toThrow(CONFLICT);
    expect(counts(store)).toEqual(before);

    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    const afterDecision = counts(store);

    // The approved original must not be handed to a request for another payload.
    expect(() => store.requestApproval(request(overrides))).toThrow(CONFLICT);
    expect(counts(store)).toEqual(afterDecision);
    expect(store.snapshot().approvals.find((item) => item.id === first.approval.id)).toMatchObject({
      status: "approved",
      toolName: "github.push_branch",
      inputHash: first.approval.inputHash
    });
  });

  it.each([
    ["another actor", { actorId: "agent_claude_code" }],
    ["another session", { sessionId: "session_other_caller" }],
    ["another project", { projectId: "proj_avenoxos" }]
  ])("never answers %s with the original approval", (_label, overrides) => {
    const store = open();
    const first = store.requestApproval(request());
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });

    const other = store.requestApproval(request(overrides));

    expect(other.approval.id).not.toBe(first.approval.id);
    expect(other.receipt.id).not.toBe(first.receipt.id);
    expect(other.approval).toMatchObject({ status: "pending", ...overrides });
    expect(other.approval.requestReceiptId).toBe(other.receipt.id);
    expect(other.receipt.approvalId).toBe(other.approval.id);
    // And that caller replays onto its own pair.
    expect(store.requestApproval(request(overrides))).toEqual(other);
  });

  it("fails closed when the key is held by a receipt that is not an approval request", () => {
    const store = open();
    const held = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: SESSION,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: KEY,
      input: { repo: "avenox/serai", branch: "main" }
    }));
    const before = counts(store);

    expect(() => store.requestApproval(request())).toThrow(
      `Approval idempotency key "${KEY}" is already held by receipt ${held.id} which is not an approval request; retry with a fresh idempotency key.`
    );
    expect(counts(store)).toEqual(before);
  });

  it("fails closed when the held receipt points at an approval from another scope", () => {
    const store = open();
    const foreign = store.requestApproval(request({ actorId: "agent_claude_code", idempotencyKey: "foreign-key" }));
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      approvalId: foreign.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    // A request receipt under this caller's key that names the other actor's approved request.
    const held = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: SESSION,
      toolName: "hub_request_approval",
      riskLevel: "write",
      status: "blocked",
      approvalId: foreign.approval.id,
      idempotencyKey: KEY,
      input: {}
    }));
    const before = counts(store);

    expect(() => store.requestApproval(request())).toThrow(
      `Approval idempotency key "${KEY}" is already held by receipt ${held.id} whose approval is not available in this scope; retry with a fresh idempotency key.`
    );
    expect(counts(store)).toEqual(before);
  });

  it("leaves an approved original unusable for the conflicting payload at the gate", () => {
    const store = open();
    const first = store.requestApproval(request());
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    const dataset = store.snapshot();
    const tool = dataset.tools.find((item) => item.name === "github.push_branch");
    expect(tool).toBeDefined();
    const conflicting = store.requestApproval(request({ idempotencyKey: "other-key", input: { repo: "avenox/serai", branch: "release" } }));

    const validation = validateApprovalForTool({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: SESSION,
      approvalId: first.approval.id,
      tool: { ...tool!, riskLevel: "write" },
      inputHash: conflicting.approval.inputHash
    });

    expect(validation).toMatchObject({ valid: false, reason: "Approval input hash does not match this invocation." });
  });
});

describe("requestApproval idempotent replay across journal reopen", () => {
  it("replays onto the journaled pair from a second writer and after a restart", () => {
    const filePath = join(tempDir(), "events.jsonl");
    const writer = new JsonlHubStore(createDemoDataset(), filePath);
    // Opened before the first request: a stale projection that has never seen the key.
    const stale = new JsonlHubStore(createDemoDataset(), filePath);
    const first = writer.requestApproval(request());

    expect(stale.requestApproval(request())).toEqual(first);
    expect(() => stale.requestApproval(request({ input: { repo: "avenox/serai", branch: "release" } }))).toThrow(CONFLICT);

    const reopened = new JsonlHubStore(createDemoDataset(), filePath);
    expect(reopened.requestApproval(request({ reason: "after restart" }))).toEqual(first);
    const snapshot = new JsonlHubStore(createDemoDataset(), filePath).snapshot();
    expect(snapshot.approvals.filter((item) => item.metadata?.idempotencyKey === KEY).map((item) => item.id)).toEqual([first.approval.id]);
    expect(snapshot.receipts.filter((item) => item.idempotencyKey === KEY).map((item) => [item.id, item.approvalId]))
      .toEqual([[first.receipt.id, first.approval.id]]);
  });
});
