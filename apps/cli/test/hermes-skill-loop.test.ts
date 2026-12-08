import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  applySkillForgeFeedback,
  applySkillLifecycleActionOnStore,
  approveSkillCandidate,
  createDemoDataset,
  createRuntimeStore
} from "@serai/core";
import {
  classifyHermesSkillPending,
  hermesSkillPendingRoot,
  ingestHermesSkillPendingOnStore,
  planHermesSkillPendingTransitionsOnStore,
  readHermesSkillPending,
  recoverHermesSkillPendingOutboxOnStore,
  reconcileHermesSkillPendingDecisionsOnStore
} from "../src/hermes-skill-loop.js";

const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-hermes-skill-loop-"));
  homes.push(home);
  return home;
}

function writePending(home: string, record: Record<string, unknown>, id = "a1b2c3d4"): string {
  const root = hermesSkillPendingRoot(home);
  mkdirSync(root, { recursive: true });
  const path = join(root, `${id}.json`);
  writeFileSync(path, JSON.stringify(record), "utf8");
  return path;
}

function createRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "a1b2c3d4",
    subsystem: "skills",
    action: "create",
    origin: "background_review",
    created_at: "2026-07-20T10:00:00.000Z",
    payload: {
      action: "create",
      name: "w2-demo",
      content: "---\nname: w2-demo\ndescription: Demo\n---\n\n# W2 Demo\n"
    },
    ...overrides
  };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("readHermesSkillPending", () => {
  it("loads only the canonical pending record and derives a timestamp-independent fingerprint", () => {
    const firstHome = makeHome();
    writePending(firstHome, createRecord());
    const first = readHermesSkillPending({ homeDir: firstHome, pendingId: "a1b2c3d4" });

    const secondHome = makeHome();
    writePending(secondHome, createRecord({ created_at: "2026-07-20T11:00:00.000Z" }));
    const second = readHermesSkillPending({ homeDir: secondHome, pendingId: "a1b2c3d4" });

    expect(first.record.origin).toBe("background_review");
    expect(first.record.action).toBe("create");
    expect(first.path).toBe(join(hermesSkillPendingRoot(firstHome), "a1b2c3d4.json"));
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it.each(["../../escape", "ABCDEF12", "short", "a1b2c3d4.json"])("rejects a non-canonical pending id: %s", (pendingId) => {
    const home = makeHome();
    expect(() => readHermesSkillPending({ homeDir: home, pendingId })).toThrow(/pending id/i);
  });

  it("rejects an action mismatch between the envelope and replay payload", () => {
    const home = makeHome();
    writePending(home, createRecord({ payload: { action: "patch", name: "w2-demo" } }));
    expect(() => readHermesSkillPending({ homeDir: home, pendingId: "a1b2c3d4" })).toThrow(/action mismatch/i);
  });

  it("rejects a pending file symlink that escapes the canonical root", () => {
    const home = makeHome();
    const root = hermesSkillPendingRoot(home);
    mkdirSync(root, { recursive: true });
    const outside = join(home, "outside.json");
    writeFileSync(outside, JSON.stringify(createRecord()), "utf8");
    symlinkSync(outside, join(root, "a1b2c3d4.json"));

    expect(() => readHermesSkillPending({ homeDir: home, pendingId: "a1b2c3d4" })).toThrow(/outside canonical root/i);
  });

  it("rejects malformed records without fabricating defaults", () => {
    const home = makeHome();
    writePending(home, { id: "a1b2c3d4", subsystem: "skills", action: "create", payload: {} });
    expect(() => readHermesSkillPending({ homeDir: home, pendingId: "a1b2c3d4" })).toThrow(/origin/i);
  });
});

describe("classifyHermesSkillPending", () => {
  it.each([
    ["create", "create"],
    ["edit", "update"],
    ["patch", "update"],
    ["delete", "lifecycle"],
    ["write_file", "support-file-deferred"],
    ["remove_file", "support-file-deferred"]
  ] as const)("maps %s to %s without minting a second candidate kind", (action, expected) => {
    expect(classifyHermesSkillPending(action)).toBe(expected);
  });
});

describe("ingestHermesSkillPendingOnStore", () => {
  const scope = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_hermes_w2",
    sourceReceiptId: "receipt_posttool_w2",
    modelName: "gpt-5.6-sol"
  };

  it("turns a staged create into exactly one existing Skill Forge candidate with honest provenance", () => {
    const home = makeHome();
    writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const before = store.snapshot().skills.length;

    const first = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    const second = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    const snapshot = store.snapshot();

    expect(first.kind).toBe("candidate");
    expect(second.kind).toBe("candidate");
    if (first.kind !== "candidate") throw new Error("expected candidate outcome");
    expect(snapshot.skills).toHaveLength(before + 1);
    const candidate = snapshot.skills.find((skill) => skill.id === first.skillId);
    expect(candidate?.origin).toBe("background-review");
    expect(candidate?.sessionId).toBe("session_hermes_w2");
    expect(candidate?.sourceReceiptIds).toContain("receipt_posttool_w2");
    expect(candidate?.evidence).toMatchObject({
      lifecycleAuthority: "hermes-native",
      hermesNative: {
        pendingId: "a1b2c3d4",
        writeOrigin: "background_review",
        sourceReceiptId: "receipt_posttool_w2",
        sessionId: "session_hermes_w2",
        operation: "create",
        modelName: "gpt-5.6-sol"
      }
    });
    expect((candidate?.evidence?.hermesNative as Record<string, unknown>).modelProvider).toBeUndefined();
    expect((candidate?.evidence?.hermesNative as Record<string, unknown>).reasoning).toBeUndefined();
    expect(snapshot.skillUsage.filter((usage) => usage.skillId === candidate?.id)).toHaveLength(1);
    expect(snapshot.receipts.filter((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_ingest" &&
      receipt.metadata?.pendingFingerprint === first.pendingFingerprint
    )).toHaveLength(1);
  });

  it("fails cross-project replay closed without leaking or duplicating the first scope's candidate", () => {
    const home = makeHome();
    writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());

    const first = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      homeDir: home,
      pendingId: "a1b2c3d4"
    });
    if (first.kind !== "candidate") throw new Error("expected candidate outcome");
    const second = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      projectId: "proj_other",
      homeDir: home,
      pendingId: "a1b2c3d4"
    });

    expect(second).toMatchObject({
      kind: "conflict",
      pendingFingerprint: first.pendingFingerprint,
      reason: expect.stringMatching(/another workspace\/project scope/i)
    });
    expect(store.snapshot().skills.filter((skill) => skill.name === "w2-demo")).toHaveLength(1);
    const conflictReceipt = store.snapshot().receipts.find((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_ingest" && receipt.projectId === "proj_other"
    );
    expect(conflictReceipt?.metadata).toMatchObject({
      outcomeKind: "conflict",
      crossScopeCustodyConflict: true
    });
    expect(conflictReceipt?.metadata?.skillId).toBeUndefined();
  });

  it("normalizes patch as one contribution plus an expected-revision sync anchor, never a new candidate", () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const body = "---\nname: w2-update-target\ndescription: Update target\n---\n\n# W2 Update Target\n\nBefore.\n";
    const created = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: "hermes",
      name: "w2-update-target",
      description: "Update target",
      triggerReason: "Regression fixture",
      draftContent: body,
      origin: "human"
    });
    expect(created.resource).toBeDefined();
    const before = store.snapshot().skills.length;
    writePending(home, createRecord({
      action: "patch",
      payload: {
        action: "patch",
        name: "w2-update-target",
        old_string: "Before.",
        new_string: "After.",
        replace_all: false
      }
    }));

    const first = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    const second = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    const snapshot = store.snapshot();

    expect(first.kind).toBe("contribution");
    expect(second.kind).toBe("contribution");
    expect(snapshot.skills).toHaveLength(before);
    expect(snapshot.resourceContributors.filter((item) => item.resourceId === created.resource?.id)).toHaveLength(1);
    expect(snapshot.skillSyncStates).toContainEqual(expect.objectContaining({
      surface: "hermes",
      rootPath: hermesSkillPendingRoot(home),
      slug: "w2-update-target",
      hubSkillId: created.resource?.id,
      status: "local-changed"
    }));
  });

  it.each(["write_file", "remove_file"] as const)("defers %s without mutating candidates or removing pending", (action) => {
    const home = makeHome();
    const path = writePending(home, createRecord({
      action,
      payload: { action, name: "w2-demo", file_path: "references/example.md", content: "example" }
    }));
    const store = createRuntimeStore(createDemoDataset());
    const before = store.snapshot().skills.length;

    const result = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });

    expect(result.kind).toBe("deferred");
    if (result.kind !== "deferred") throw new Error("expected deferred outcome");
    expect(result.reason).toMatch(/support-file/i);
    expect(store.snapshot().skills).toHaveLength(before);
    expect(existsSync(path)).toBe(true);
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      toolName: "hub_hermes_skill_pending_ingest",
      status: "planned",
      metadata: expect.objectContaining({ deferred: true })
    }));
  });

  it("fails a patch closed when the canonical replacement is ambiguous", () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const body = "---\nname: w2-ambiguous\ndescription: Ambiguous\n---\n\nSame.\nSame.\n";
    const created = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: "hermes",
      name: "w2-ambiguous",
      description: "Ambiguous",
      triggerReason: "Regression fixture",
      draftContent: body,
      origin: "human"
    });
    writePending(home, createRecord({
      action: "patch",
      payload: { action: "patch", name: "w2-ambiguous", old_string: "Same.", new_string: "Changed." }
    }));

    const result = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict outcome");
    expect(result.reason).toMatch(/exactly once/i);
    expect(store.snapshot().resourceContributors.filter((item) => item.resourceId === created.resource?.id)).toHaveLength(0);
  });
});

describe("reconcileHermesSkillPendingDecisionsOnStore", () => {
  const scope = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_hermes_w2",
    sourceReceiptId: "receipt_posttool_w2",
    modelName: "gpt-5.6-sol"
  };

  it("recovers a missed PostToolUse from the bounded SessionStart outbox sweep exactly once", () => {
    const home = makeHome();
    writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());

    const first = recoverHermesSkillPendingOutboxOnStore(store, { ...scope, homeDir: home, limit: 10 });
    const second = recoverHermesSkillPendingOutboxOnStore(store, { ...scope, homeDir: home, limit: 10 });

    expect(first).toMatchObject({ scanned: 1, recovered: 1, failed: 0 });
    expect(second).toMatchObject({ scanned: 0, recovered: 0, failed: 0 });
    expect(store.snapshot().skills.filter((skill) => skill.name === "w2-demo")).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_ingest" && receipt.metadata?.pendingId === "a1b2c3d4"
    )).toHaveLength(1);
  });

  it("does not let an already-ingested pending file consume the bounded recovery limit", () => {
    const home = makeHome();
    const firstId = "00000001";
    const secondId = "00000002";
    writePending(home, createRecord({
      id: firstId,
      payload: {
        action: "create",
        name: "w2-recovery-first",
        content: "---\nname: w2-recovery-first\ndescription: First recovery item\n---\n\n# First\n"
      }
    }), firstId);
    writePending(home, createRecord({
      id: secondId,
      payload: {
        action: "create",
        name: "w2-recovery-second",
        content: "---\nname: w2-recovery-second\ndescription: Second recovery item\n---\n\n# Second\n"
      }
    }), secondId);
    const store = createRuntimeStore(createDemoDataset());
    ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: firstId });

    const recovered = recoverHermesSkillPendingOutboxOnStore(store, {
      ...scope,
      homeDir: home,
      limit: 1
    });

    expect(recovered).toMatchObject({ scanned: 1, recovered: 1, failed: 0 });
    expect(store.snapshot().skills.some((skill) => skill.name === "w2-recovery-second")).toBe(true);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_ingest"
    )).toHaveLength(2);
  });

  it("quarantines malformed records without starving valid pending work", () => {
    const home = makeHome();
    const root = join(home, ".hermes", "pending", "skills");
    mkdirSync(root, { recursive: true });
    for (let index = 0; index < 20; index += 1) {
      writeFileSync(join(root, `${index.toString(16).padStart(8, "0")}.json`), "{malformed", "utf8");
    }
    const validId = "ffffffff";
    writePending(home, createRecord({
      id: validId,
      payload: {
        action: "create",
        name: "w2-after-malformed",
        content: "---\nname: w2-after-malformed\ndescription: Valid work after malformed records\n---\n\n# Valid\n"
      }
    }), validId);
    const store = createRuntimeStore(createDemoDataset());

    const recovered = recoverHermesSkillPendingOutboxOnStore(store, {
      ...scope,
      homeDir: home,
      limit: 1
    });

    expect(recovered).toMatchObject({ scanned: 1, recovered: 1, failed: 20, quarantined: 20 });
    expect(store.snapshot().skills.some((skill) => skill.name === "w2-after-malformed")).toBe(true);
    expect(readdirSync(join(root, ".serai-quarantine"))).toHaveLength(20);
    expect(readdirSync(root).filter((name) => name.endsWith(".json"))).toEqual([`${validId}.json`]);

    const replay = recoverHermesSkillPendingOutboxOnStore(store, { ...scope, homeDir: home, limit: 1 });
    expect(replay).toMatchObject({ scanned: 0, recovered: 0, failed: 0, quarantined: 0 });
  });

  it("persists an intent receipt before applying an active Hermes-owned candidate and finalizes once", async () => {
    const home = makeHome();
    const pendingPath = writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "candidate") throw new Error("expected candidate outcome");
    const candidate = store.snapshot().skills.find((skill) => skill.id === ingested.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(candidate, { now: "2026-07-20T10:01:00.000Z" }).updated);
    let executions = 0;
    let flushes = 0;

    const first = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      flushBeforeExecute: async () => { flushes += 1; },
      executeTransition: async (transition) => {
        executions += 1;
        expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
          toolName: "hub_hermes_skill_pending_transition",
          status: "planned",
          metadata: expect.objectContaining({ pendingFingerprint: transition.pendingFingerprint, decision: "apply" })
        }));
        rmSync(pendingPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });
    const second = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => { throw new Error("must not replay a finalized transition"); }
    });

    expect(first).toMatchObject({ applied: 1, rejected: 0, failed: 0 });
    expect(second).toMatchObject({ applied: 0, rejected: 0, failed: 0 });
    expect(executions).toBe(1);
    expect(flushes).toBe(1);
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      toolName: "hub_hermes_skill_pending_transition_final",
      status: "executed",
      metadata: expect.objectContaining({ pendingFingerprint: ingested.pendingFingerprint, decision: "apply" })
    }));
  });

  it("does not apply the stale pending body when approval activates revised canonical content", async () => {
    const home = makeHome();
    writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "candidate") throw new Error("expected candidate outcome");
    const candidate = store.snapshot().skills.find((skill) => skill.id === ingested.skillId)!;
    const revised = {
      ...candidate,
      draftContent: `${candidate.draftContent ?? ""}\n# Reviewer revision\n`,
      updatedAt: "2026-07-20T10:00:30.000Z"
    };
    store.appendSkillCandidate(approveSkillCandidate(revised, { now: "2026-07-20T10:01:00.000Z" }).updated);
    let executions = 0;

    const result = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => {
        executions += 1;
        throw new Error("revised canonical content must not execute the stale pending body");
      }
    });

    expect(result).toMatchObject({ scanned: 1, waiting: 1, applied: 0, rejected: 0, failed: 0 });
    expect(executions).toBe(0);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_transition" &&
      receipt.metadata?.pendingFingerprint === ingested.pendingFingerprint
    )).toBe(false);
  });

  it("does not reinterpret an applied pending write after later candidate rejection feedback", async () => {
    const home = makeHome();
    const pendingPath = writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "candidate") throw new Error("expected candidate outcome");
    const candidate = store.snapshot().skills.find((skill) => skill.id === ingested.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(candidate, { now: "2026-07-20T10:01:00.000Z" }).updated);

    const applied = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async (transition) => {
        rmSync(pendingPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });
    const active = store.snapshot().skills.find((skill) => skill.id === ingested.skillId)!;
    store.appendSkillCandidate({ ...active, status: "archived", updatedAt: "2099-07-20T10:01:30.000Z" });
    const afterArchive = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => { throw new Error("finalized apply must ignore later candidate state"); }
    });
    const feedback = applySkillForgeFeedback({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      candidateId: ingested.skillId,
      signalKind: "loaded-skill-used",
      verdict: "rejected",
      reasonCode: "later-candidate-feedback",
      now: "2099-07-20T10:02:00.000Z"
    });
    store.appendSkillForgeFeedback(feedback.feedback);

    const replay = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => { throw new Error("finalized apply must remain terminal"); }
    });

    expect(applied).toMatchObject({ applied: 1, rejected: 0, failed: 0 });
    expect(afterArchive).toMatchObject({ waiting: 0, applied: 0, rejected: 0, failed: 0 });
    expect(replay).toMatchObject({ applied: 0, rejected: 0, failed: 0 });
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_transition" &&
      receipt.metadata?.pendingFingerprint === ingested.pendingFingerprint
    )).toHaveLength(1);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_transition_final" &&
      receipt.metadata?.pendingFingerprint === ingested.pendingFingerprint &&
      receipt.metadata?.decision === "reject"
    )).toBe(false);
  });

  it("does not let terminal history consume the bounded reconciliation limit", async () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const firstId = "a1b2c3d4";
    const secondId = "b1c2d3e4";
    const firstPath = writePending(home, createRecord({
      payload: {
        action: "create",
        name: "w2-terminal-history",
        content: "---\nname: w2-terminal-history\ndescription: Old\n---\n\n# Old\n"
      }
    }), firstId);
    const first = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      homeDir: home,
      pendingId: firstId,
      now: "2026-07-20T10:00:00.000Z"
    });
    if (first.kind !== "candidate") throw new Error("expected first candidate outcome");
    const firstCandidate = store.snapshot().skills.find((skill) => skill.id === first.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(firstCandidate, { now: "2026-07-20T10:00:10.000Z" }).updated);
    await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      now: "2026-07-20T10:00:20.000Z",
      executeTransition: async (transition) => {
        rmSync(firstPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });

    const secondPath = writePending(home, createRecord({
      id: secondId,
      payload: {
        action: "create",
        name: "w2-open-after-history",
        content: "---\nname: w2-open-after-history\ndescription: New\n---\n\n# New\n"
      }
    }), secondId);
    const second = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      homeDir: home,
      pendingId: secondId,
      now: "2026-07-20T10:01:00.000Z"
    });
    if (second.kind !== "candidate") throw new Error("expected second candidate outcome");
    const secondCandidate = store.snapshot().skills.find((skill) => skill.id === second.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(secondCandidate, { now: "2026-07-20T10:01:10.000Z" }).updated);

    const reconciled = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      limit: 1,
      now: "2026-07-20T10:01:20.000Z",
      executeTransition: async (transition) => {
        expect(transition.pendingId).toBe(secondId);
        rmSync(secondPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });

    expect(reconciled).toMatchObject({ scanned: 1, applied: 1, rejected: 0, failed: 0 });
    expect(existsSync(secondPath)).toBe(false);
  });

  it("does not let an older waiting decision starve later approved work", async () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const waitingId = "00000001";
    const readyId = "00000002";
    const waitingPath = writePending(home, createRecord({
      id: waitingId,
      payload: {
        action: "create",
        name: "w2-waiting-prefix",
        content: "---\nname: w2-waiting-prefix\ndescription: Waiting prefix\n---\n\n# Waiting\n"
      }
    }), waitingId);
    const readyPath = writePending(home, createRecord({
      id: readyId,
      payload: {
        action: "create",
        name: "w2-ready-after-waiting",
        content: "---\nname: w2-ready-after-waiting\ndescription: Ready after waiting\n---\n\n# Ready\n"
      }
    }), readyId);
    const waiting = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      homeDir: home,
      pendingId: waitingId,
      now: "2026-07-20T10:00:00.000Z"
    });
    const ready = ingestHermesSkillPendingOnStore(store, {
      ...scope,
      homeDir: home,
      pendingId: readyId,
      now: "2026-07-20T10:01:00.000Z"
    });
    if (waiting.kind !== "candidate" || ready.kind !== "candidate") {
      throw new Error("expected candidate outcomes");
    }
    const readyCandidate = store.snapshot().skills.find((skill) => skill.id === ready.skillId);
    if (!readyCandidate) throw new Error("expected later candidate");
    store.appendSkillCandidate(approveSkillCandidate(readyCandidate, { now: "2026-07-20T10:02:00.000Z" }).updated);

    const reconciled = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      limit: 1,
      executeTransition: async (transition) => {
        expect(transition.pendingId).toBe(readyId);
        rmSync(readyPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });

    expect(reconciled).toMatchObject({ scanned: 2, waiting: 1, applied: 1, rejected: 0, failed: 0 });
    expect(existsSync(waitingPath)).toBe(true);
    expect(existsSync(readyPath)).toBe(false);
  });

  it("retries a receipt-first transition after an apply-side crash and accepts an already-applied hash", async () => {
    const home = makeHome();
    const pendingPath = writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "candidate") throw new Error("expected candidate outcome");
    const candidate = store.snapshot().skills.find((skill) => skill.id === ingested.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(candidate, { now: "2026-07-20T10:01:00.000Z" }).updated);
    let attempts = 0;
    type Transition = Parameters<NonNullable<Parameters<typeof reconcileHermesSkillPendingDecisionsOnStore>[1]["executeTransition"]>>[0];
    const executeTransition = async (transition: Transition) => {
      attempts += 1;
      if (attempts === 1) throw new Error("simulated crash after local apply");
      rmSync(pendingPath, { force: true });
      return {
        success: true,
        alreadyApplied: true,
        pendingFound: true,
        pendingRemoved: true,
        observedContentHash: transition.expectedContentHash
      };
    };

    const failed = await reconcileHermesSkillPendingDecisionsOnStore(store, { ...scope, homeDir: home, executeTransition });
    const recovered = await reconcileHermesSkillPendingDecisionsOnStore(store, { ...scope, homeDir: home, executeTransition });

    expect(failed.failed).toBe(1);
    expect(recovered.applied).toBe(1);
    expect(attempts).toBe(2);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_transition"
    )).toHaveLength(1);
  });

  it("discards a pending write after existing candidate-linked rejection feedback", async () => {
    const home = makeHome();
    const pendingPath = writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "candidate") throw new Error("expected candidate outcome");
    const feedback = applySkillForgeFeedback({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      candidateId: ingested.skillId,
      signalKind: "loaded-skill-used",
      verdict: "rejected",
      reasonCode: "operator-rejected",
      now: "2099-07-20T10:01:00.000Z"
    });
    store.appendSkillForgeFeedback(feedback.feedback);

    const result = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async (transition) => {
        expect(transition.decision).toBe("reject");
        rmSync(pendingPath, { force: true });
        return { success: true, pendingFound: true, pendingRemoved: true };
      }
    });

    expect(result).toMatchObject({ applied: 0, rejected: 1, failed: 0 });
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("applies an update only after the canonical body and revision reflect the accepted contribution", async () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const beforeBody = "---\nname: w2-update-decision\ndescription: Update decision\n---\n\nBefore.\n";
    const afterBody = beforeBody.replace("Before.", "After.");
    const created = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: "hermes",
      name: "w2-update-decision",
      description: "Update decision",
      triggerReason: "Contribution fixture",
      draftContent: beforeBody,
      origin: "background-review"
    });
    if (!created.resource) throw new Error("expected update target");
    const pendingPath = writePending(home, createRecord({
      action: "patch",
      payload: {
        action: "patch",
        name: "w2-update-decision",
        old_string: "Before.",
        new_string: "After."
      }
    }));
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    if (ingested.kind !== "contribution") throw new Error("expected contribution outcome");
    const waiting = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => { throw new Error("active pre-image is not an update decision"); }
    });
    expect(waiting.waiting).toBe(1);
    const canonical = store.snapshot().skills.find((skill) => skill.id === created.resource?.id)!;
    store.appendSkillCandidate({
      ...canonical,
      draftContent: afterBody,
      draftManifest: { ...(canonical.draftManifest ?? {}), version: 2 },
      updatedAt: "2099-07-20T10:02:00.000Z"
    });

    const applied = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async (transition) => {
        expect(transition).toMatchObject({ decision: "apply", skillName: "w2-update-decision" });
        rmSync(pendingPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });
    expect(applied.applied).toBe(1);
  });

  it("maps delete to the existing reversible lifecycle decision before Hermes applies it", async () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const created = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: "hermes",
      name: "w2-delete-target",
      description: "Delete target",
      triggerReason: "Lifecycle fixture",
      draftContent: "---\nname: w2-delete-target\ndescription: Delete target\n---\n\n# Delete target\n",
      origin: "background-review"
    });
    if (!created.resource) throw new Error("expected lifecycle target");
    const pendingPath = writePending(home, createRecord({
      action: "delete",
      payload: { action: "delete", name: "w2-delete-target" }
    }));
    const ingested = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });
    expect(ingested).toMatchObject({ kind: "lifecycle", skillId: created.resource.id, action: "delete" });
    const archived = applySkillLifecycleActionOnStore(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      action: {
        type: "archive",
        skillId: created.resource.id,
        skillName: created.resource.name,
        reason: "approved Hermes-native delete",
        requiresApproval: true
      },
      apply: true,
      approvedApprovalId: "approval_w2_delete",
      now: "2099-07-20T10:02:00.000Z"
    });
    expect(archived.decision).toBe("applied");

    const result = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async (transition) => {
        expect(transition).toMatchObject({ decision: "apply", skillName: "w2-delete-target" });
        rmSync(pendingPath, { force: true });
        return { success: true, pendingFound: true, pendingRemoved: true };
      }
    });

    expect(result.applied).toBe(1);
    expect(store.snapshot().skills.filter((skill) => skill.id === created.resource?.id)).toHaveLength(1);
  });

  it("waits when neither activation nor candidate-linked rejection exists", async () => {
    const home = makeHome();
    writePending(home, createRecord());
    const store = createRuntimeStore(createDemoDataset());
    ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: "a1b2c3d4" });

    const result = await reconcileHermesSkillPendingDecisionsOnStore(store, {
      ...scope,
      homeDir: home,
      executeTransition: async () => { throw new Error("undecided pending write must not execute"); }
    });

    expect(result).toMatchObject({ scanned: 1, waiting: 1, applied: 0, rejected: 0, failed: 0 });
  });
});

describe("planHermesSkillPendingTransitionsOnStore", () => {
  const scope = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_hermes_w2",
    sourceReceiptId: "receipt_posttool_w2",
    modelName: "gpt-5.6-sol"
  };

  it("scans all unresolved transition ingests without fixed-prefix starvation when scanLimit is omitted or non-numeric", () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const waitingId = "00000001";
    const readyId = "00000002";

    writePending(home, createRecord({
      id: waitingId,
      payload: {
        action: "create",
        name: "w2-plan-waiting",
        content: "---\nname: w2-plan-waiting\ndescription: Waiting\n---\n\n# Waiting\n"
      }
    }), waitingId);
    writePending(home, createRecord({
      id: readyId,
      payload: {
        action: "create",
        name: "w2-plan-ready",
        content: "---\nname: w2-plan-ready\ndescription: Ready\n---\n\n# Ready\n"
      }
    }), readyId);

    ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: waitingId });
    const readyIngest = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: readyId });
    if (readyIngest.kind !== "candidate") throw new Error("expected candidate outcome");

    const readyCandidate = store.snapshot().skills.find((skill) => skill.id === readyIngest.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(readyCandidate, { now: "2026-07-20T10:02:00.000Z" }).updated);

    const defaultPlan = planHermesSkillPendingTransitionsOnStore(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });

    expect(defaultPlan.scanLimit).toBe(2);
    expect(defaultPlan.scanned).toBe(2);
    expect(defaultPlan.remaining).toBe(0);
    expect(defaultPlan.verdicts).toEqual({ waiting: 1, apply: 1, reject: 0, invalid: 0 });
    expect(defaultPlan.items).toHaveLength(2);
    expect(defaultPlan.items.find((item) => item.pendingId === readyId)?.verdict).toBe("apply");
    expect(defaultPlan.items.find((item) => item.pendingId === waitingId)?.verdict).toBe("waiting");

    // Invalid or non-finite scanLimits fall back to scanning all available
    for (const invalidLimit of [undefined, NaN, Infinity, "invalid" as unknown as number, null as unknown as number]) {
      const plan = planHermesSkillPendingTransitionsOnStore(store, {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scanLimit: invalidLimit
      });
      expect(plan.scanned).toBe(2);
      expect(plan.verdicts.apply).toBe(1);
    }
  });

  it("respects an explicit numeric diagnostic scanLimit bound", () => {
    const home = makeHome();
    const store = createRuntimeStore(createDemoDataset());
    const waitingId = "00000001";
    const readyId = "00000002";

    writePending(home, createRecord({
      id: waitingId,
      payload: {
        action: "create",
        name: "w2-bound-waiting",
        content: "---\nname: w2-bound-waiting\ndescription: Waiting\n---\n\n# Waiting\n"
      }
    }), waitingId);
    writePending(home, createRecord({
      id: readyId,
      payload: {
        action: "create",
        name: "w2-bound-ready",
        content: "---\nname: w2-bound-ready\ndescription: Ready\n---\n\n# Ready\n"
      }
    }), readyId);

    ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: waitingId });
    const readyIngest = ingestHermesSkillPendingOnStore(store, { ...scope, homeDir: home, pendingId: readyId });
    if (readyIngest.kind !== "candidate") throw new Error("expected candidate outcome");

    const readyCandidate = store.snapshot().skills.find((skill) => skill.id === readyIngest.skillId)!;
    store.appendSkillCandidate(approveSkillCandidate(readyCandidate, { now: "2026-07-20T10:02:00.000Z" }).updated);

    const boundedPlan = planHermesSkillPendingTransitionsOnStore(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scanLimit: 1
    });

    expect(boundedPlan.scanLimit).toBe(1);
    expect(boundedPlan.scanned).toBe(1);
    expect(boundedPlan.remaining).toBe(1);
    expect(boundedPlan.items).toHaveLength(1);
    expect(boundedPlan.items[0]!.pendingId).toBe(waitingId);
  });
});
