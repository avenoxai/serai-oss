import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalLifetimeState,
  expiredApprovalCandidatesFromDataset,
  gateApprovalRequestLifetime,
  validateApprovalForTool
} from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { planApprovalDecision, type DecideApprovalStoreInput } from "../src/store/contract.js";
import type { ApprovalRequest, HubDataset, ToolCatalogEntry } from "../src/types.js";

const NOW = "2026-05-19T10:00:00.000Z";
const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
const approvalId = "approval_current_principal";
const requester = "agent_codex";
const admin = "agent_current_admin";
const adminUser = "user_current_admin";
const backends = ["memory", "jsonl", "sqlite"] as const;
const tool: ToolCatalogEntry = {
  ...scope, id: "tool_fixture_write", scope: "project", name: "fixture.write",
  provider: "composio", namespace: "fixture", description: "Offline approval validation fixture",
  riskLevel: "external", requiresApproval: true, inputSchema: {}
};

function dataset(): HubDataset {
  const value = createDemoDataset();
  value.members.push({
    id: "member_current_admin", workspaceId: scope.workspaceId, userId: adminUser,
    role: "admin", status: "active", createdAt: NOW
  });
  value.actors.push({ ...value.actors.find((actor) => actor.id === requester)!, id: admin, ownerId: adminUser });
  value.approvals.push({
    ...scope, id: approvalId, actorId: requester, toolName: tool.name, riskLevel: tool.riskLevel,
    reason: "Offline pending request", status: "pending", reusable: false,
    requestedAt: "2026-05-18T10:00:00.000Z", expiresAt: "2026-05-25T10:00:00.000Z",
    metadata: gateApprovalRequestLifetime().metadata
  });
  return value;
}

function decision(overrides: Partial<DecideApprovalStoreInput> = {}): DecideApprovalStoreInput {
  return { ...scope, actorId: admin, approvalId, decision: "approved", ...overrides };
}

let directory: string;
const sqliteStores: SqliteHubStore[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  directory = mkdtempSync(join(tmpdir(), "serai-approval-current-principal-"));
});

afterEach(() => {
  for (const store of sqliteStores.splice(0)) store.close();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function storeFor(kind: typeof backends[number], value = dataset()): InMemoryHubStore {
  if (kind === "memory") return new InMemoryHubStore(value);
  if (kind === "jsonl") return new JsonlHubStore(value, join(directory, "events.jsonl"));
  const store = new SqliteHubStore(value, join(directory, "store.sqlite"));
  sqliteStores.push(store);
  return store;
}

function target(value: HubDataset): ApprovalRequest {
  return value.approvals.find((approval) => approval.id === approvalId)!;
}

describe.each(backends)("%s current approval principal and lifetime", (kind) => {
  it("caps a caller's future grant clock at the hub clock and keeps the 24-hour grant boundary", () => {
    const store = storeFor(kind);
    const result = store.decideApproval(decision({ now: "2026-05-24T10:00:00.000Z" }));
    expect(result.approval.decidedAt).toBe(NOW);
    expect(approvalLifetimeState(result.approval, Date.parse("2026-05-20T09:59:59.999Z")))
      .toMatchObject({ kind: "grant", expired: false, deadline: "2026-05-20T10:00:00.000Z" });
    expect(approvalLifetimeState(result.approval, Date.parse("2026-05-20T10:00:00.000Z")))
      .toMatchObject({ kind: "grant", expired: true });
    expect(result.approval.expiresAt).toBe("2026-05-25T10:00:00.000Z");
  });

  it.each(["", "not-a-clock", "2026-02-30T25:61:00Z"])("refuses invalid decision clock %j without a mutation", (now) => {
    const store = storeFor(kind);
    const before = structuredClone(store.snapshot());
    expect(() => store.decideApproval(decision({ now }))).toThrow(/Invalid approval decision clock/);
    expect(store.snapshot()).toEqual(before);
  });

  it("allows bounded clock skew before the request, clamps it, and refuses larger skew", () => {
    const store = storeFor(kind);
    const before = structuredClone(store.snapshot());
    expect(() => store.decideApproval(decision({ now: "2026-05-18T09:58:59.999Z" })))
      .toThrow(/Approval decision clock cannot precede its request/);
    expect(store.snapshot()).toEqual(before);
    expect(store.decideApproval(decision({ now: "2026-05-18T09:59:59.500Z" })).approval.decidedAt)
      .toBe("2026-05-18T10:00:00.000Z");
  });

  it.each(["2026-06-31T10:00:00Z", "2026-05-20T10:00:00"])(
    "refuses a grant when the persisted request clock is malformed (%s)",
    (requestedAt) => {
      const value = dataset();
      target(value).requestedAt = requestedAt;
      const store = storeFor(kind, value);
      const before = structuredClone(store.snapshot());
      expect(() => store.decideApproval(decision())).toThrow(/Invalid approval request clock/);
      expect(store.snapshot()).toEqual(before);
      expect(store.snapshot().receipts.filter((item) => item.toolName === "hub_decide_approval")).toEqual([]);
    }
  );

  it.each([
    "2026-06-31T10:00:00Z",
    "2026-05-19T10:00:00",
    "Tue, 19 May 2026 10:00:00 GMT"
  ])("refuses normalized, unzoned or non-ISO event clocks %j before any approval mutation", (now) => {
    for (const transition of ["approved", "rejected", "expired"] as const) {
      const store = storeFor(kind);
      const before = structuredClone(store.snapshot());
      const act = () => transition === "expired"
        ? store.expireApproval({ ...scope, actorId: admin, approvalId, now })
        : store.decideApproval(decision({ decision: transition, now }));
      expect(act).toThrow(transition === "expired" ? /Invalid approval expiry clock/ : /Invalid approval decision clock/);
      expect(store.snapshot()).toEqual(before);
    }
  });

  it.each([1, "false", "true", {}, [true]])("requires literal true for a self-approval override (%j)", (ownerOverride) => {
    const store = storeFor(kind);
    const before = structuredClone(store.snapshot());
    expect(() => store.decideApproval(decision({ actorId: requester, ownerOverride: ownerOverride as boolean })))
      .toThrow(/Separation of duties/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["approved", "rejected", "expired"] as const)("a disabled current seat cannot write %s, even with the old decidedBy and override", (transition) => {
    const store = storeFor(kind);
    const member = store.snapshot().members.find((item) => item.userId === adminUser)!;
    store.updateWorkspaceMember({ ...member, status: "disabled" });
    const before = structuredClone(store.snapshot());
    const act = () => transition === "expired"
      ? store.expireApproval({ ...scope, actorId: admin, approvalId, now: "2026-05-26T10:00:00.000Z" })
      : store.decideApproval(decision({ decision: transition, decidedBy: adminUser, ownerOverride: true }));
    expect(act).toThrow(/no active role/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["approved", "rejected", "expired"] as const)("a project-rehomed decider cannot write %s or discover approval existence", (transition) => {
    const value = dataset();
    value.actors.find((actor) => actor.id === admin)!.projectId = "proj_avenoxos";
    const store = storeFor(kind, value);
    const before = structuredClone(store.snapshot());
    const message = (id: string) => {
      try {
        if (transition === "expired") store.expireApproval({ ...scope, actorId: admin, approvalId: id });
        else store.decideApproval(decision({ approvalId: id, decision: transition }));
        return "unexpected success";
      } catch (error) { return (error as Error).message; }
    };
    expect(message(approvalId)).toMatch(/principal.*scope/i);
    expect(message("approval_absent")).toBe(message(approvalId));
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    ["a global principal in its project", undefined, "proj_serai", "proj_serai"],
    ["a project principal addressing workspace-global work", "proj_serai", undefined, undefined],
    ["a project principal deciding a visible global approval", "proj_serai", "proj_serai", undefined]
  ] as const)("preserves %s", (_label, actorProject, callerProject, approvalProject) => {
    const value = dataset();
    value.actors.find((actor) => actor.id === admin)!.projectId = actorProject;
    target(value).projectId = approvalProject;
    const store = storeFor(kind, value);
    const result = store.decideApproval(decision({ projectId: callerProject }));
    expect(result.approval.status).toBe("approved");
    expect(result.approval.projectId).toBe(approvalProject);
    expect(result.receipt.projectId).toBe(callerProject);
  });

  it("refuses a known rebound requester session when named, and preserves provenance when omitted", () => {
    const value = dataset();
    target(value).sessionId = "session_skeleton";
    value.sessions.find((session) => session.id === "session_skeleton")!.actorId = "agent_claude_code";
    const store = storeFor(kind, value);
    const before = structuredClone(store.snapshot());
    expect(() => store.decideApproval(decision({ actorId: requester, ownerOverride: true, sessionId: "session_skeleton" })))
      .toThrow(/Approval decision session must belong/);
    expect(store.snapshot()).toEqual(before);
    const { approval, receipt } = store.decideApproval(decision({ actorId: requester, ownerOverride: true }));
    expect(approval.sessionId).toBe("session_skeleton");
    expect(receipt.sessionId).toBeUndefined();
    expect(receipt.metadata).toMatchObject({ requesterSessionId: "session_skeleton", sessionBindingSkipped: "changed-session-binding" });
  });

  it("expiry does not borrow another actor's requester session", () => {
    const value = dataset();
    Object.assign(target(value), { sessionId: "session_skeleton", expiresAt: NOW });
    const store = storeFor(kind, value);
    const { approval, receipt } = store.expireApproval({ ...scope, actorId: admin, approvalId });
    expect(approval.status).toBe("expired");
    expect(approval.sessionId).toBe("session_skeleton");
    expect(receipt.sessionId).toBeUndefined();
    expect(receipt.metadata).toMatchObject({ requesterSessionId: "session_skeleton", sessionBindingSkipped: "cross-actor-session" });
  });

  it("keeps host tickets out of human decisions, explicit expiry, and unattended sweeps", () => {
    const value = dataset();
    Object.assign(target(value), { expiresAt: NOW, metadata: { hostExecutionTicket: { transport: "host" } } });
    const store = storeFor(kind, value);
    const before = structuredClone(store.snapshot());
    expect(() => store.decideApproval(decision({ decision: "rejected" }))).toThrow(/host transport state/);
    expect(() => store.expireApproval({ ...scope, actorId: admin, approvalId })).toThrow(/host transport state/);
    expect(expiredApprovalCandidatesFromDataset(store.snapshot(), { ...scope, actorId: admin, now: NOW }))
      .not.toContainEqual(expect.objectContaining({ id: approvalId }));
    expect(store.snapshot()).toEqual(before);
  });

  it("lets a current administrator explicitly close an unresolved request after the requester leaves", () => {
    const value = dataset();
    value.actors = value.actors.filter((actor) => actor.id !== requester);
    target(value).expiresAt = NOW;
    const store = storeFor(kind, value);
    expect(() => store.decideApproval(decision({ decision: "rejected" }))).toThrow(/cannot be resolved/);
    const { approval, receipt } = store.decideApproval(decision({ decision: "rejected", ownerOverride: true }));
    expect(approval).toMatchObject({ status: "rejected", decidedBy: adminUser });
    expect(receipt.metadata).toMatchObject({ selfApprovalOverride: true });
  });

  it(kind === "sqlite"
    ? "checks the actual post-claim planner while exposing the separate SQLite projection blocker"
    : "preserves current duties through a real enrollment claim, forbidden owner transfer, and revocation", async () => {
    const store = storeFor(kind);
    const claimCodeHash = "b".repeat(64);
    const enrolled = await store.enrollAgent({
      surface: "codex", label: "Offline provisional requester", displayName: "Offline requester",
      tokenHash: "a".repeat(64), tokenPreview: "fixture", claimCodeHash, claimCodePreview: "fixture"
    });
    const request = store.requestApproval({
      workspaceId: enrolled.provisionalWorkspaceId, projectId: enrolled.provisionalProjectId,
      actorId: enrolled.agentId, toolName: tool.name, riskLevel: tool.riskLevel,
      reason: "Request before human claim", ...gateApprovalRequestLifetime({ requesterUserId: "untrusted-request-text" })
    });
    const claimed = await store.claimAgent({ claimCodeHash, targetWorkspaceId: scope.workspaceId, targetProjectId: scope.projectId, callerId: adminUser });
    expect(claimed.rehomed.approvals).toBe(1);
    const moved = store.snapshot().approvals.find((item) => item.id === request.approval.id)!;
    expect(moved).toMatchObject({ ...scope, actorId: enrolled.agentId });
    if (kind === "sqlite") {
      // Baseline defect outside approval semantics: claim rehomes canonical approvals without
      // refreshing SQLite's approval projection. Do not represent this end-to-end path as green.
      // The planner consumes the actual post-claim snapshot; the durable decision fails closed
      // before reaching it. A separate SQLite projection repair must replace this limitation pin.
      const postClaim = structuredClone(store.snapshot());
      expect(() => planApprovalDecision(postClaim, decision({ approvalId: moved.id }))).toThrow(/Separation of duties/);
      expect(planApprovalDecision(postClaim, decision({ approvalId: moved.id, ownerOverride: true })).sod)
        .toEqual({ requesterUserId: adminUser, selfApproval: true, overridden: true });
      expect(() => store.decideApproval(decision({ approvalId: moved.id, ownerOverride: true })))
        .toThrow(`SQLite approval projection ${moved.id} diverges from canonical state.`);
      expect(store.snapshot().approvals.find((item) => item.id === moved.id)?.status).toBe("pending");
      expect(store.snapshot().receipts.filter((item) => item.toolName === "hub_decide_approval")).toEqual([]);
      return;
    }
    expect(() => store.decideApproval(decision({ approvalId: moved.id }))).toThrow(/Separation of duties/);
    const granted = store.decideApproval(decision({ approvalId: moved.id, ownerOverride: true }));
    expect(granted.receipt.metadata).toMatchObject({ requesterUserId: adminUser, selfApprovalOverride: true });
    expect(granted.receipt.metadata?.requesterUserId).not.toBe("untrusted-request-text");

    const current = store.snapshot().actors.find((actor) => actor.id === enrolled.agentId)!;
    expect(() => store.appendActor({ ...current, ownerId: "user_avenox" })).toThrow(/authority field ownerId/);
    await expect(store.claimAgent({ claimCodeHash, targetWorkspaceId: scope.workspaceId, targetProjectId: scope.projectId, callerId: "user_avenox" }))
      .rejects.toThrow(/Invalid or already-used claim code/);
    expect(store.snapshot().actors.find((actor) => actor.id === enrolled.agentId)?.ownerId).toBe(adminUser);

    const awaiting = store.requestApproval({
      ...scope, actorId: enrolled.agentId, toolName: tool.name, riskLevel: tool.riskLevel,
      reason: "Pending when its enrollment is revoked", ...gateApprovalRequestLifetime()
    });
    await store.revokeAgentEnrollment({ enrollmentId: enrolled.enrollment.id, callerId: adminUser });
    await expect(store.resolveAgentEnrollment("a".repeat(64))).resolves.toBeNull();
    const removed = store.decideApproval(decision({ approvalId: awaiting.approval.id, actorId: requester, decision: "rejected" }));
    expect(removed.approval).toMatchObject({ status: "rejected", decidedBy: "user_avenox" });
    expect(removed.receipt.metadata).toMatchObject({ requesterUserId: adminUser, selfApprovalOverride: false });
  });

  it("refuses a generic requester-owner transfer before it can manufacture independent duties", () => {
    const store = storeFor(kind);
    const current = store.snapshot().actors.find((actor) => actor.id === requester)!;
    expect(() => store.appendActor({ ...current, ownerId: adminUser })).toThrow(/authority field ownerId/);
    expect(store.snapshot().actors.find((actor) => actor.id === requester)?.ownerId).toBe("user_avenox");
    expect(() => store.decideApproval(decision({ actorId: requester }))).toThrow(/Separation of duties/);
  });

  it("allows cleanup of a corrupted already-unusable TTL under the current expiring principal", () => {
    const value = dataset();
    target(value).expiresAt = "corrupt-deadline";
    const store = storeFor(kind, value);
    expect(approvalLifetimeState(target(store.snapshot()), Date.now()).expired).toBe(true);
    expect(() => store.decideApproval(decision())).toThrow(/lapsed/);
    expect(store.expireApproval({ ...scope, actorId: admin, approvalId }).approval.status).toBe("expired");
  });
});

describe("approval consumption clocks", () => {
  function consumableDataset(): HubDataset {
    const value = dataset();
    Object.assign(target(value), {
      status: "approved",
      decidedAt: "2026-05-19T09:00:00.000Z",
      expiresAt: "2026-05-19T10:01:00.000Z"
    });
    return value;
  }

  it.each(backends)("rejects invalid or post-deadline consumption and reservation clocks on %s", async (kind) => {
    const store = storeFor(kind, consumableDataset());
    const receiptId = store.snapshot().receipts[0]!.id;
    const before = structuredClone(store.snapshot());
    for (const consumedAt of [
      "invalid", "2026-02-30T10:00:00Z", "2026-05-19T10:00:00",
      "Tue, 19 May 2026 10:00:00 GMT", "2026-05-19T10:02:00.000Z"
    ]) {
      expect(store.consumeApproval(approvalId, receiptId, consumedAt)).toBeUndefined();
      await expect(store.reserveApprovalConsumption(approvalId, receiptId, consumedAt)).resolves.toBeUndefined();
      expect(store.snapshot()).toEqual(before);
    }
    await expect(store.reserveApprovalConsumption(approvalId, receiptId, NOW)).resolves.toMatchObject({ consumedAt: NOW });
    expect(store.consumeApproval(approvalId, receiptId, NOW)?.consumedReceiptId).toBe(receiptId);
  });

  it("retains an admitted consume across JSONL cold reopen and refuses a second consume", () => {
    const value = consumableDataset();
    const [firstReceipt, secondReceipt] = value.receipts;
    const file = join(directory, "consume-events.jsonl");
    const writer = new JsonlHubStore(value, file);
    expect(writer.consumeApproval(approvalId, firstReceipt!.id, NOW)?.consumedAt).toBe(NOW);

    const reopened = new JsonlHubStore(value, file);
    expect(target(reopened.snapshot())).toMatchObject({
      consumedAt: NOW,
      consumedReceiptId: firstReceipt!.id
    });
    expect(reopened.consumeApproval(approvalId, secondReceipt!.id, NOW)).toBeUndefined();
  });
});

describe("sqlite post-claim approval decisions", () => {
  // TODO(suite-author): AUTH-1009-SQLITE-CLAIM-APPROVAL. The sqlite case above pins today's
  // fail-closed projection-divergence refusal; it is a known backend defect, not the contract.
  // When claim/rehome refreshes the SQLite approval projection, replace that limitation pin with
  // the same end-to-end duty checks the memory and JSONL backends already pass.
  it.todo("decides a post-claim approval under current separation of duties once claim refreshes the SQLite approval projection");
});

describe("approval validation does not disclose foreign authority", () => {
  it.each([
    ["workspace", { workspaceId: "ws_foreign" }],
    ["project", { projectId: "proj_avenoxos" }],
    ["actor", { actorId: "agent_claude_code" }]
  ] as const)("returns the absent-id result for a foreign %s, including host tickets and reusable grants", (_label, foreignScope) => {
    for (const reusable of [false, true]) for (const host of [false, true]) {
      const value = dataset();
      const approval = target(value);
      Object.assign(approval, foreignScope, { status: "approved", decidedAt: NOW, reusable });
      if (host) approval.metadata = { hostExecutionTicket: { transport: "host" } };
      const input = { ...scope, actorId: requester, approvalId, dataset: value, tool };
      const foreign = validateApprovalForTool(input);
      value.approvals = value.approvals.filter((item) => item.id !== approvalId);
      expect(foreign).toEqual(validateApprovalForTool(input));
      expect(foreign).toEqual({ valid: false, reason: `Unknown approval id: ${approvalId}` });
      expect(foreign).not.toHaveProperty("approval");
    }
  });

  it("reusable human approvals keep the same grant deadline and exact session binding", () => {
    const value = dataset();
    Object.assign(target(value), { status: "approved", decidedAt: NOW, reusable: true, consumedAt: NOW, sessionId: "session_bound" });
    const input = { ...scope, actorId: requester, approvalId, dataset: value, tool, sessionId: "session_bound" };
    expect(validateApprovalForTool(input).valid).toBe(true);
    expect(validateApprovalForTool({ ...input, sessionId: "session_elsewhere" }).valid).toBe(false);
    expect(validateApprovalForTool({ ...input, now: new Date("2026-05-20T10:00:00.000Z") }))
      .toMatchObject({ valid: false, reason: "Approval has expired." });
  });

  it.each([false, true])("allows bounded validation skew but not a materially future-dated gate grant (reusable=%s)", (reusable) => {
    const value = dataset();
    const approval = target(value);
    Object.assign(approval, { status: "approved", decidedAt: "2026-05-20T10:00:00.000Z", reusable });
    const input = { ...scope, actorId: requester, approvalId, dataset: value, tool };
    expect(validateApprovalForTool(input).valid).toBe(false);
    expect(approvalLifetimeState(approval, Date.parse("2026-05-20T09:59:59.500Z")).expired).toBe(false);
    expect(approvalLifetimeState(approval, Date.parse("2026-05-20T09:58:59.000Z")).expired).toBe(true);
    expect(approvalLifetimeState(approval, Date.parse("2026-05-20T10:00:00.000Z")))
      .toMatchObject({ kind: "grant", deadline: "2026-05-21T10:00:00.000Z", expired: false });
    expect(approvalLifetimeState(approval, Date.parse("2026-05-21T10:00:00.000Z")).expired).toBe(true);
    expect(approval.decidedAt).toBe("2026-05-20T10:00:00.000Z");
  });

  it.each([
    ["decidedAt", "2026-05-18T24:00:00Z"],
    ["decidedAt", "2026-05-19T10:00:00"],
    ["decidedAt", "Tue, 19 May 2026 10:00:00 GMT"],
    ["expiresAt", "2026-06-31T10:00:00Z"],
    ["expiresAt", "2026-05-25T10:00:00"],
    ["expiresAt", "Mon, 25 May 2026 10:00:00 GMT"]
  ] as const)("refuses malformed persisted %s %j without rewriting the grant", (field, clock) => {
    for (const reusable of [false, true]) {
      const value = dataset();
      const approval = target(value);
      Object.assign(approval, { status: "approved", decidedAt: NOW, reusable, [field]: clock });
      const before = structuredClone(approval);
      expect(approvalLifetimeState(approval, Date.now()).expired).toBe(true);
      expect(validateApprovalForTool({ ...scope, actorId: requester, approvalId, dataset: value, tool }))
        .toMatchObject({ valid: false, reason: "Approval has expired." });
      expect(approval).toEqual(before);
    }
  });
});
