import { describe, expect, it } from "vitest";
import { buildQuestionPacks, parseDecisionRootRef } from "../src/delegation-question-packs.js";
import type { DelegationMessage, WorkflowTask } from "../src/types.js";

const scope = { workspaceId: "ws_test", projectId: "project_test" };
const now = "2026-10-03T12:00:00.000Z";
const root = { ...scope, kind: "workflow-task", id: "decision", version: 1 } as const;
function task(id: string): WorkflowTask {
  return { ...scope, scope: "project", id, version: 1, kind: "delegation", status: "running", title: id,
    actorId: "creator", assignedActorId: "delegate", safeInput: {}, sourceReceiptIds: [], createdAt: now, updatedAt: now };
}
function question(id: string, taskId = id): DelegationMessage {
  return { ...scope, scope: "project", id, taskId, runId: "run", kind: "question", status: "pending", body: "Choose channel",
    options: ["stable", "beta"], proposedDefault: "stable", blocking: true, safeBody: {}, createdAt: now, updatedAt: now,
    metadata: { decisionRoot: root } };
}
function packs(messages: DelegationMessage[], extra = {}) {
  return buildQuestionPacks({ ...scope, now, messages, visibleTasks: [task("decision"), task("a"), task("b"), task("c")], ...extra });
}
describe("buildQuestionPacks", () => {
  it("uses explicit task dependency edges for transitive blocked impact", () => {
    const result = packs([question("q", "a")], {
      dependencies: [{ taskId: "a", dependsOn: [] }, { taskId: "b", dependsOn: ["a"] },
        { taskId: "c", dependsOn: ["b"] }],
      coverage: { messages: "complete", dependencies: "complete" }
    });
    expect(result[0]).toMatchObject({ directlyBlockedTaskIds: ["a"], downstreamTaskIds: ["b", "c"] });
  });

  it("groups only explicit matching roots, retains IDs and oldest opening, and computes known cyclic downstream impact", () => {
    const a = question("q_a", "a"); a.createdAt = "2026-10-03T10:00:00.000Z";
    const messages = [question("q_b", "b"), a];
    const before = JSON.stringify(messages);
    const result = packs(messages, { dependencies: [{ taskId: "c", dependsOn: ["a"] }, { taskId: "a", dependsOn: ["c"] }],
      coverage: { messages: "complete", dependencies: "complete" } });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ messageIds: ["q_a", "q_b"], unresolvedMessageIds: ["q_a", "q_b"],
      oldestOpenAt: a.createdAt, directlyBlockedTaskIds: ["a", "b"], downstreamTaskIds: ["c"],
      coverage: { messages: "complete", dependencies: "complete" }, conflicts: [] });
    expect(JSON.stringify(messages)).toBe(before);
    expect(packs([...messages].reverse())[0]?.id).toBe(packs(messages)[0]?.id);
  });
  it("does not infer a root from identical prose", () => {
    const a = question("a"); delete a.metadata;
    const b = question("b"); delete b.metadata;
    expect(packs([a, b])).toHaveLength(2);
  });
  it.each(["body", "options", "proposedDefault", "blocking", "expiresAt", "revision", "permission"])("keeps changed %s distinct and exposes conflicts", (field) => {
    const b = question("b");
    if (field === "body") b.body += "?";
    if (field === "options") b.options.reverse();
    if (field === "proposedDefault") b.proposedDefault = "beta";
    if (field === "blocking") b.blocking = false;
    if (field === "expiresAt") b.expiresAt = "2026-10-03T13:00:00.000Z";
    if (field === "revision") b.metadata = { decisionRoot: { ...root, version: 2 } };
    if (field === "permission") b.metadata = { decisionRoot: root, permissionRequest: "deploy" };
    expect(packs([question("a"), b])).toHaveLength(2);
  });
  it("keeps deadline and TTL differences distinct, including malformed TTLs", () => {
    const a = question("a"); a.expiresAt = "2026-10-03T13:00:00.000Z";
    const b = question("b"); b.expiresAt = a.expiresAt; b.createdAt = "2026-10-03T11:00:00.000Z";
    expect(packs([a, b])).toHaveLength(2);
    b.expiresAt = "malformed";
    expect(packs([a, b])).toHaveLength(2);
  });
  it("does not resurrect answered A after A to B to A or turn expiry into an answer", () => {
    const old = question("old", "a"); old.status = "answered"; old.answer = "stable";
    const b = question("changed", "b"); b.body = "B"; b.status = "answered";
    const fresh = question("fresh", "c");
    const expired = question("expired", "a"); expired.expiresAt = now;
    const result = packs([old, b, fresh, expired]);
    expect(result.flatMap((p) => p.messageIds).sort()).toEqual(["expired", "fresh"]);
    expect(result.find((p) => p.messageIds.includes("expired"))).toMatchObject({ unresolvedMessageIds: [], expiredMessageIds: ["expired"], proposedDefault: "stable" });
    expect(fresh.status).toBe("pending");
  });
  it("refuses cross-scope/private/missing/stale roots without disclosing them", () => {
    const foreign = question("foreign", "a"); foreign.projectId = "other";
    const b = question("b"); b.metadata = { decisionRoot: { ...root, id: "private" } };
    const c = question("c"); c.metadata = { decisionRoot: { ...root, workspaceId: "other" } };
    const result = packs([foreign, question("a"), b, c]);
    expect(result).toHaveLength(3);
    expect(result.filter((p) => !p.decisionRoot)).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("preserves known items under partial windows and unknown graphs", () => {
    const result = packs([question("a")]);
    expect(result[0]?.coverage).toEqual({ messages: "unknown", dependencies: "unknown" });
    expect(result[0]?.directlyBlockedTaskIds).toEqual(["a"]);
    expect(packs([])).toEqual([]);
    expect(() => packs([], { now: "invalid" })).toThrow(/now/);
  });
});
describe("parseDecisionRootRef", () => {
  it.each([null, {}, [], { ...root, version: 0 }, { ...root, version: 1.5 }, { ...root, kind: "approval" }, { ...root, id: "" }, { ...root, extra: true }])("rejects malformed refs %j", (value) => {
    expect(parseDecisionRootRef(value)).toBeUndefined();
  });
  it("accepts only the bounded scoped task version shape", () => {
    expect(parseDecisionRootRef(root)).toEqual(root);
  });
});

it("fresh A cannot reuse a closed A pack identity and malformed cyclic metadata stays ungrouped", () => {
  const a = question("a");
  const originalId = packs([a])[0]!.id;
  a.status = "answered";
  expect(packs([a, question("b")])[0]!.id).not.toBe(originalId);
  const cyclic: Record<string, unknown> = {}; cyclic.loop = cyclic;
  const first = question("a"); first.metadata = { decisionRoot: root, permission: cyclic };
  const second = question("b"); second.metadata = { decisionRoot: root, permission: cyclic };
  expect(packs([first, second])).toHaveLength(2);
});

it("reports real chronological oldest time across offsets and unknown coverage for hidden graph endpoints", () => {
  const a = question("a"); a.createdAt = "2026-10-03T11:00:00+03:00";
  const b = question("b"); b.createdAt = "2026-10-03T09:00:00Z";
  const result = packs([b, a], { dependencies: [{ taskId: "hidden", dependsOn: ["a"] }], coverage: { messages: "complete", dependencies: "complete" } });
  expect(result[0]?.oldestOpenAt).toBe(a.createdAt);
  expect(result[0]?.coverage.dependencies).toBe("unknown");
  expect(result[0]?.downstreamTaskIds).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("hidden");
});

it("shows default and expiry conflicts without merging or dropping a peer", () => {
  const a = question("a"); a.expiresAt = "2026-10-03T13:00:00Z";
  const b = question("b"); b.expiresAt = "2026-10-03T14:00:00Z"; b.proposedDefault = "beta";
  const result = packs([a, b]);
  expect(result).toHaveLength(2);
  expect(result.every((pack) => pack.conflicts.includes("default") && pack.conflicts.includes("expiry"))).toBe(true);
  expect(result.flatMap((pack) => pack.messageIds).sort()).toEqual(["a", "b"]);
});
