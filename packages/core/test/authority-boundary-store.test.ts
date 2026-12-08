import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { hashSecret } from "../src/agent-enrollment.js";
import type { ApprovalRequest, HubActor } from "../src/types.js";

const NOW = "2026-09-08T00:00:00.000Z";
const dirs: string[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(kind: "memory" | "jsonl") {
  const seed = createDemoDataset();
  const request = seed.approvals.find(a => a.status === "pending")!;
  request.runId = undefined;
  request.expiresAt = "2026-09-08T00:10:00.000Z";
  const dir = mkdtempSync(join(tmpdir(), "authority-boundary-")); dirs.push(dir);
  const file = join(dir, "store.jsonl");
  const store = kind === "memory" ? new InMemoryHubStore(seed) : new JsonlHubStore(seed, file);
  const peer = kind === "memory" ? store : new JsonlHubStore(seed, file);
  return { store, peer, request };
}

describe.each(["memory", "jsonl"] as const)("%s authority boundary", kind => {
  it("two competing decisions have exactly one winner and one decision receipt", async () => {
    const { store, peer, request } = fixture(kind);
    const input = { workspaceId: request.workspaceId, projectId: request.projectId, actorId: request.actorId,
      approvalId: request.id, ownerOverride: true, now: NOW };
    const results = await Promise.allSettled([
      Promise.resolve().then(() => store.decideApproval({ ...input, decision: "approved" })),
      Promise.resolve().then(() => peer.decideApproval({ ...input, decision: "rejected" }))
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const loser = results.find(r => r.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason.message).toMatch(/already approved/);
    if (peer instanceof JsonlHubStore) peer.syncFromDisk();
    expect(peer.snapshot().receipts.filter(r => r.approvalId === request.id && r.toolName === "hub_decide_approval")).toHaveLength(1);
  });

  it.each([
    { status: "pending" }, { status: "rejected" }, { status: "expired" },
    { status: "approved", expiresAt: NOW },
    { status: "approved", expiresAt: "not-a-date" }
  ] as Partial<ApprovalRequest>[])("refuses invalid reservations %j without changing state", async patch => {
    const { store, request } = fixture(kind);
    Object.assign(store.snapshot().approvals.find(a => a.id === request.id)!, patch);
    const before = structuredClone(store.snapshot().approvals);
    // Older in-memory stores reserve using the synchronous consume fallback.
    const reservable = store as InMemoryHubStore & Partial<Pick<JsonlHubStore, "reserveApprovalConsumption">>;
    const result = reservable.reserveApprovalConsumption
      ? await reservable.reserveApprovalConsumption(request.id, "reservation-a", NOW)
      : store.consumeApproval(request.id, "reservation-a", NOW);
    expect(result).toBeUndefined();
    expect(store.snapshot().approvals).toEqual(before);
  });

  it("cannot extend expiry by backdating the reservation timestamp", async () => {
    const { store, request } = fixture(kind);
    const approval = store.snapshot().approvals.find(a => a.id === request.id)!;
    approval.status = "approved"; approval.expiresAt = NOW;
    const reservable = store as InMemoryHubStore & Partial<Pick<JsonlHubStore, "reserveApprovalConsumption">>;
    const oldTimestamp = "2026-09-07T00:00:00.000Z";
    const result = reservable.reserveApprovalConsumption
      ? await reservable.reserveApprovalConsumption(approval.id, "backdated", oldTimestamp)
      : store.consumeApproval(approval.id, "backdated", oldTimestamp);
    expect(result).toBeUndefined();
    expect(approval.consumedAt).toBeUndefined();
  });

  it("allows exactly one concurrent reservation of an approved request", async () => {
    const { store, peer, request } = fixture(kind);
    store.decideApproval({ workspaceId: request.workspaceId, projectId: request.projectId,
      actorId: request.actorId, approvalId: request.id, decision: "approved", ownerOverride: true, now: NOW });
    const reserve = (s: InMemoryHubStore, id: string) => {
      const r = s as InMemoryHubStore & Partial<Pick<JsonlHubStore, "reserveApprovalConsumption">>;
      return r.reserveApprovalConsumption ? r.reserveApprovalConsumption(request.id, id, NOW) : s.consumeApproval(request.id, id, NOW);
    };
    const results = await Promise.all([reserve(store, "reservation-a"), reserve(peer, "reservation-b")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(() => peer.decideApproval({ workspaceId: request.workspaceId, projectId: request.projectId,
      actorId: request.actorId, approvalId: request.id, decision: "rejected", ownerOverride: true })).toThrow(/already approved/);
    expect(store.snapshot().approvals.find(a => a.id === request.id)?.consumedAt).toBe(NOW);
  });

  it("retains pending host transport ticket consumption without allowing human decisions", () => {
    const { store, request } = fixture(kind);
    const ticket = store.snapshot().approvals.find(a => a.id === request.id)!;
    ticket.metadata = { hostExecutionTicket: { version: 1 } };
    expect(() => store.decideApproval({ workspaceId: ticket.workspaceId, projectId: ticket.projectId,
      actorId: ticket.actorId, approvalId: ticket.id, decision: "approved", ownerOverride: true })).toThrow(/host transport state/);
    expect(store.consumeApproval(ticket.id, "host-reservation", NOW)).toBeDefined();
    expect(store.consumeApproval(ticket.id, "foreign-reservation", NOW)).toBeUndefined();
  });

  it.each(["workspaceId", "projectId", "ownerId", "capabilities"] as const)("rejects generic identity authority changes to %s", field => {
    const { store } = fixture(kind);
    const actor = store.snapshot().actors[0]!;
    const before = structuredClone(actor);
    const patch = { ...actor, [field]: field === "capabilities" ? ["workspace-global"] : "foreign-authority" } as HubActor;
    expect(() => store.appendActor(patch)).toThrow(/identity authority/i);
    expect(store.snapshot().actors.find(a => a.id === actor.id)).toEqual(before);
    expect(store.appendActor({ ...actor, displayName: "New display", label: "New label" })).toMatchObject({ displayName: "New display" });
  });
});

// Legacy actor events were full-row replacements at 65c4cab77. Keep their exact
// JSONL envelope as upgrade input, independent of today's mutation validator.
class LegacySqliteWriter extends SqliteHubStore {
  writeLegacyActor(record: HubActor) {
    this.mutate(() => {
      const index = this.dataset.actors.findIndex(actor => actor.id === record.id);
      if (index < 0) this.dataset.actors.push(record);
      else this.dataset.actors[index] = record;
      this.journal({ type: "actor", record });
    });
  }
}

describe.each(["jsonl", "sqlite"] as const)("%s legacy identity upgrade", kind => {
  it("replays pre-boundary promotion without rewriting history and still denies new authority edits", () => {
    const seed = createDemoDataset();
    const actor = { ...seed.actors[0]!, projectId: seed.projects[0]!.id };
    const { projectId: _project, ...promoted } = actor;
    const directory = mkdtempSync(join(tmpdir(), "authority-upgrade-")); dirs.push(directory);
    const file = join(directory, kind === "jsonl" ? "legacy.jsonl" : "legacy.sqlite");
    if (kind === "jsonl") {
      writeFileSync(file, [actor, promoted].map(record => JSON.stringify({ type: "actor", record }) + "\n").join(""));
    } else {
      const writer = new LegacySqliteWriter(seed, file);
      try { writer.writeLegacyActor(actor); writer.writeLegacyActor(promoted); } finally { writer.close(); }
    }
    const before = readFileSync(file);
    const store = kind === "jsonl" ? new JsonlHubStore(seed, file) : new SqliteHubStore(seed, file);
    try {
      expect(store.snapshot().actors.find(item => item.id === actor.id)).toEqual(promoted);
      for (const patch of [{ ownerId: "foreign" }, { projectId: "foreign" }, { capabilities: [] }]) {
        expect(() => store.appendActor({ ...promoted, ...patch })).toThrow(/identity authority/i);
      }
    } finally { if (store instanceof SqliteHubStore) store.close(); }
    expect(readFileSync(file)).toEqual(before);
  });
});

describe.each(["memory", "jsonl", "sqlite"] as const)("%s enrollment scope transition", kind => {
  it("requires the matching active token and persists only project-to-workspace promotion", async () => {
    const seed = createDemoDataset();
    const directory = mkdtempSync(join(tmpdir(), "authority-connect-")); dirs.push(directory);
    const file = join(directory, kind === "sqlite" ? "store.sqlite" : "store.jsonl");
    const store = kind === "memory" ? new InMemoryHubStore(seed)
      : kind === "jsonl" ? new JsonlHubStore(seed, file) : new SqliteHubStore(seed, file);
    const tokenHash = hashSecret("sk-FAKE_TEST_TOKEN_enrollment_scope");
    try {
      const enrollment = await store.enrollAgent({ surface: "cli", label: "Fixture", displayName: "Fixture",
        runtimeFamily: "coding-agent", connectionMode: "cli", tokenHash, tokenPreview: "sat_fixture",
        claimCodeHash: hashSecret("fixture-claim"), claimCodePreview: "SERAI-FIXTURE" });
      const actor = structuredClone(store.snapshot().actors.find(item => item.id === enrollment.agentId)!);
      const input = { tokenHash, workspaceId: actor.workspaceId, actorId: actor.id };
      // Dynamic lookup keeps the red test runnable before the capability exists.
      const promote = (store as unknown as { promoteAgentEnrollmentScope(value: typeof input): Promise<HubActor> }).promoteAgentEnrollmentScope?.bind(store);
      expect(promote).toBeTypeOf("function");
      await expect(promote!({ ...input, tokenHash: hashSecret("wrong") })).rejects.toThrow(/not authorized/);
      await expect(promote!({ ...input, actorId: seed.actors[0]!.id })).rejects.toThrow(/not authorized/);
      const { projectId: _project, ...expected } = actor;
      expect(await promote!(input)).toEqual(expected);
      expect(await promote!(input)).toEqual(expected);
      expect(() => store.appendActor(actor)).toThrow(/identity authority/i);
      if (store instanceof JsonlHubStore) {
        expect(new JsonlHubStore(seed, file).snapshot().actors.find(item => item.id === actor.id)).toEqual(expected);
        const actorEvents = readFileSync(file, "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).filter(event => event.type === "actor");
        expect(JSON.stringify(actorEvents)).not.toContain(tokenHash);
      }
      await store.revokeAgentEnrollment({ enrollmentId: enrollment.enrollment.id, tokenHash });
      await expect(promote!(input)).rejects.toThrow(/not authorized/);
    } finally { if (store instanceof SqliteHubStore) store.close(); }
    if (kind === "sqlite") {
      const reopened = new SqliteHubStore(seed, file);
      try { expect(reopened.snapshot().actors.find(item => item.label === "Fixture")?.projectId).toBeUndefined(); }
      finally { reopened.close(); }
    }
  });
});


it("SQLite rejects a stale peer display edit that would undo an authorized scope transition", async () => {
  const seed = createDemoDataset();
  const directory = mkdtempSync(join(tmpdir(), "authority-stale-")); dirs.push(directory);
  const file = join(directory, "store.sqlite");
  const store = new SqliteHubStore(seed, file);
  let peer: SqliteHubStore | undefined;
  try {
    const tokenHash = hashSecret("sk-FAKE_TEST_TOKEN_stale_peer");
    const result = await store.enrollAgent({ surface: "cli", label: "Fixture", displayName: "Fixture",
      runtimeFamily: "coding-agent", connectionMode: "cli", tokenHash, tokenPreview: "sat_fixture",
      claimCodeHash: hashSecret("fixture-claim"), claimCodePreview: "SERAI-FIXTURE" });
    peer = new SqliteHubStore(seed, file);
    const stale = structuredClone(peer.snapshot().actors.find(actor => actor.id === result.agentId)!);
    await store.promoteAgentEnrollmentScope({ tokenHash, actorId: stale.id, workspaceId: stale.workspaceId });
    expect(() => peer!.appendActor({ ...stale, label: "Display edit" })).toThrow(/identity authority/i);
  } finally { peer?.close(); store.close(); }
});


describe.each(["memory", "jsonl", "sqlite"] as const)("%s global expiry", kind => {
  it("keeps the approval global and binds expiry evidence to the caller's project", () => {
    const seed = createDemoDataset();
    const approval = seed.approvals.find(item => item.status === "pending")!;
    approval.projectId = undefined; approval.expiresAt = NOW; approval.sessionId = undefined;
    const projectId = seed.projects.find(project => project.workspaceId === approval.workspaceId)!.id;
    const directory = mkdtempSync(join(tmpdir(), "authority-global-expiry-")); dirs.push(directory);
    const store = kind === "memory" ? new InMemoryHubStore(seed) : kind === "jsonl"
      ? new JsonlHubStore(seed, join(directory, "store.jsonl")) : new SqliteHubStore(seed, join(directory, "store.sqlite"));
    try {
      const result = store.expireApproval({ workspaceId: approval.workspaceId, projectId,
        actorId: approval.actorId, approvalId: approval.id });
      expect(result.approval.projectId).toBeUndefined();
      expect(result.approval.status).toBe("expired");
      expect(result.receipt.projectId).toBe(projectId);
    } finally { if (store instanceof SqliteHubStore) store.close(); }
  });
});
