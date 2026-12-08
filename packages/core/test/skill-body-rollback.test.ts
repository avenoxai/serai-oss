import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApprovalPlan } from "../src/approvals.js";
import {
  appendSkillBodyVersion,
  applyCheckpointRollbackOnStore,
  applySkillBodyRollbackOnStore,
  applySkillLifecycleActionOnStore,
  createDemoDataset,
  createResourceMarking,
  createResourceVersion,
  createSkillCandidate,
  InMemoryHubStore,
  JsonlHubStore,
  planCheckpointRollback,
  planSkillBodyRollback,
  recordSkillLifecycleReuseOnStore,
  saveSkillBody,
  SKILL_BODY_ROLLBACK_TOOL,
  skillBodyRestoreChangesSkill,
  sha256,
  skillBodyRollbackPlanHash,
  skillBodyStateOfVersion,
  skillContentDigest,
  type ApprovalRequest,
  type ResourceVersionRecord,
  type SkillBodyRollbackPlan,
  type SkillCandidate,
  type ToolCallReceipt
} from "../src/index.js";

// adr-skill-body-ledger-v0 (prland-0923 L3). The skill body history is the version ledger; this is
// the undo half the contract promised and the version-ledger rework left unwritten. The properties
// under test: a rollback undoes exactly the newest recorded write (body, description AND trigger),
// forward, and only behind an approved one-shot approval bound to the exact plan; it refuses rather
// than guess whenever the ledger and the live row disagree, and it writes NOTHING when it refuses.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OTHER_PROJECT = "proj_other";
const ACTOR = "agent_codex";
const VIEWER = "agent_viewer";
const SLUG = "lane-teardown-check";
const NOW = "2026-09-22T04:00:00.000Z";

function body(step: string): string {
  return [
    "---",
    "name: lane teardown check",
    "description: Tear down a fleet lane worktree only after the push landed.",
    "---",
    "",
    "# Lane teardown",
    "",
    `1. ${step}`,
    "2. Remove the worktree."
  ].join("\n");
}

const ORIGINAL = body("Confirm the push landed.");
const REPAIRED = body("Confirm the push landed and the gate is green.");
const THIRD = body("Confirm the push landed, the gate is green, and the lane is idle.");
const ORIGINAL_DESCRIPTION = "Tear down a fleet lane worktree only after the push landed.";
const REPAIRED_DESCRIPTION = "Tear down a lane worktree after the push landed and the gate passed.";
const ORIGINAL_TRIGGER = "Repeated lane teardown mistakes.";
const REPAIRED_TRIGGER = "A lane was torn down before its gate finished.";

type AnyStore = InMemoryHubStore | JsonlHubStore;

function tick(minutes: number) {
  vi.setSystemTime(new Date(Date.now() + minutes * 60_000));
}

async function save(
  store: AnyStore,
  text: string,
  options: { description?: string; triggerReason?: string; projectId?: string } = {}
) {
  tick(1);
  return saveSkillBody({
    store,
    workspaceId: WS,
    projectId: options.projectId ?? PROJECT,
    actorId: ACTOR,
    surface: "codex",
    slug: SLUG,
    body: text,
    ...(options.description ? { description: options.description } : {}),
    ...(options.triggerReason ? { triggerReason: options.triggerReason } : {}),
    now: new Date().toISOString()
  });
}

/** Mint ORIGINAL, then a repair that rewrote body, description AND trigger. */
async function repairedSkill(store: AnyStore) {
  const created = await save(store, ORIGINAL, { description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER });
  const repaired = await save(store, REPAIRED, { description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER });
  expect(created.saved).toBe(true);
  expect(repaired.saved).toBe(true);
  return { created, repaired, skillId: repaired.skillId! };
}

function storedSkill(store: AnyStore, skillId: string): SkillCandidate {
  const skill = store.snapshot().skills.find((candidate: SkillCandidate) => candidate.id === skillId);
  if (!skill) throw new Error(`missing skill ${skillId}`);
  return skill;
}

function skillVersions(store: AnyStore, skillId: string): ResourceVersionRecord[] {
  return store.snapshot().resourceVersions
    .filter((version) => version.resourceKind === "skill" && version.resourceId === skillId)
    .sort((left, right) => right.version - left.version);
}

function approve(
  store: AnyStore,
  planHash: string | undefined,
  overrides: Partial<Parameters<typeof createApprovalPlan>[0]> = {},
  status: ApprovalRequest["status"] = "approved"
): ApprovalRequest {
  const approval = createApprovalPlan({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    toolName: SKILL_BODY_ROLLBACK_TOOL,
    reason: "Operator approved undoing the repair.",
    riskLevel: "write",
    ...(planHash === undefined ? {} : { inputHash: planHash }),
    ...overrides
  });
  approval.approval.status = status;
  return store.appendApproval(approval.approval);
}

async function planned(store: AnyStore, skillId: string, projectId = PROJECT): Promise<{ plan: SkillBodyRollbackPlan; planHash: string }> {
  const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId, actorId: ACTOR, skillId });
  if (!result.planned) throw new Error(`expected a plan, got ${result.error.code}: ${result.error.message}`);
  return result;
}

/** Everything a refusal must leave untouched. */
function writeCounts(store: AnyStore) {
  const dataset = store.snapshot();
  return {
    skills: dataset.skills.length,
    receipts: dataset.receipts.length,
    versions: dataset.resourceVersions.length
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("planSkillBodyRollback", () => {
  it("plans exactly the newest recorded write, deterministically, and writes nothing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const [head, previous] = skillVersions(store, skillId);
    const before = writeCounts(store);

    const first = await planned(store, skillId);
    const second = await planned(store, skillId);

    expect(first.plan).toMatchObject({
      toolName: SKILL_BODY_ROLLBACK_TOOL,
      riskLevel: "write",
      requiresApproval: true,
      skillId,
      from: { versionId: head!.id, contentSha: skillContentDigest(REPAIRED) },
      to: { versionId: previous!.id, contentSha: skillContentDigest(ORIGINAL) },
      restoresDescription: true,
      restoresTriggerReason: true
    });
    expect(second.planHash).toBe(first.planHash);
    expect(writeCounts(store)).toEqual(before);
  });

  it("refuses a skill whose body the version ledger never recorded", async () => {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: "skill_unrecorded", workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: SLUG,
      description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER, draftContent: ORIGINAL,
      status: "active", origin: "agent"
    }));
    const store = new InMemoryHubStore(dataset);

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId: "skill_unrecorded" });

    expect(result.planned).toBe(false);
    expect(!result.planned && result.error.code).toBe("no_recorded_history");
  });

  it.each([
    ["the body", (skill: SkillCandidate) => ({ ...skill, draftContent: THIRD })],
    ["the description alone", (skill: SkillCandidate) => ({ ...skill, description: "Rewritten outside the recorder." })],
    ["the trigger alone", (skill: SkillCandidate) => ({ ...skill, triggerReason: "Rewritten outside the recorder." })]
  ])("refuses when %s moved without a recorded version", async (_label, drift) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    // A writer that bypassed the recorder. Restoring the ledger's "previous" state now would
    // silently discard this unrecorded write.
    store.appendSkillCandidate(drift(storedSkill(store, skillId)));

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId });

    expect(!result.planned && result.error.code).toBe("body_changed_since");
  });

  it("refuses a caller-named version or receipt that is not the newest write", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { created, repaired, skillId } = await repairedSkill(store);
    const [head, previous] = skillVersions(store, skillId);

    const staleVersion = await planSkillBodyRollback(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId, versionId: previous!.id
    });
    expect(!staleVersion.planned && staleVersion.error.code).toBe("not_latest_version");
    const staleReceipt = await planSkillBodyRollback(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId, contributionReceiptId: created.receipt!.id
    });
    expect(!staleReceipt.planned && staleReceipt.error.code).toBe("not_latest_version");

    // Naming the real head, by version or by its write's receipt, plans.
    expect((await planSkillBodyRollback(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId, versionId: head!.id
    })).planned).toBe(true);
    expect((await planSkillBodyRollback(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId, contributionReceiptId: repaired.receipt!.id
    })).planned).toBe(true);
  });

  it("refuses the first minted body: there is nothing earlier to restore", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL, { description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER });

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId: created.skillId! });

    expect(!result.planned && result.error.code).toBe("no_prior_body");
  });

  it.each([
    ["pinned", (skill: SkillCandidate) => ({ ...skill, metadata: { ...(skill.metadata ?? {}), pinned: true } })],
    ["human-authored", (skill: SkillCandidate) => ({ ...skill, origin: "human" as const })],
    ["imported", (skill: SkillCandidate) => ({ ...skill, origin: "imported" as const })],
    ["hub-provided", (skill: SkillCandidate) => ({ ...skill, origin: "hub-provided" as const })]
  ])("refuses a %s skill", async (_label, protect) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    store.appendSkillCandidate(protect(storedSkill(store, skillId)));

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId });

    expect(!result.planned && result.error.code).toBe("protected_skill");
  });

  it("refuses a viewer-seat identity", async () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: VIEWER, workspaceId: WS, projectId: PROJECT, ownerId: "user_reader", surface: "codex",
      label: "Viewer Agent", runtimeFamily: "coding-agent", connectionMode: "cli",
      capabilities: ["context-read"], displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const { skillId } = await repairedSkill(store);

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: VIEWER, skillId });

    expect(!result.planned && result.error.code).toBe("not_permitted");
  });

  describe("cross-seat audience (SKR-36)", () => {
    // agent_ayse is an ACTIVE EDITOR (a real write seat) owned by user_ayse; the skill below is
    // marked to user_avenox's seat, so only the audience predicate can refuse this actor.
    const OTHER_SEAT_ACTOR = "agent_ayse";

    async function markedStore(audience: "seat-private" | "workspace-shared") {
      const dataset = createDemoDataset();
      const skillId = "skill_marked_teardown";
      dataset.skills.push(createSkillCandidate({
        id: skillId, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: SLUG,
        description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER, draftContent: ORIGINAL,
        draftManifest: { version: 1 }, status: "active", origin: "agent"
      }));
      dataset.resourceMarkings.push(createResourceMarking({
        workspaceId: WS, projectId: PROJECT, resourceKind: "skill", resourceId: skillId,
        audience, seatOwnerId: "user_avenox", createdBy: ACTOR
      }));
      dataset.actors.push({
        id: OTHER_SEAT_ACTOR, workspaceId: WS, projectId: PROJECT, ownerId: "user_ayse", surface: "codex",
        label: "Ayse Codex", runtimeFamily: "coding-agent", connectionMode: "cli",
        capabilities: ["context-read", "receipt-write", "skill-forge"], displayName: "Ayse Codex"
      });
      const store = new InMemoryHubStore(dataset);
      // The owning seat repairs its own skill: a baseline of ORIGINAL, then the repair.
      const repaired = await save(store, REPAIRED, { description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER });
      expect(repaired.skillId).toBe(skillId);
      return { store, skillId };
    }

    it("answers another seat's private skill exactly like an absent one", async () => {
      const { store, skillId } = await markedStore("seat-private");

      const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR, skillId });

      expect(!result.planned && result.error.code).toBe("unknown_skill");
      expect(!result.planned && `${result.error.message} ${result.error.hint ?? ""}`).not.toMatch(/lane|user_avenox|agent_codex/);
    });

    it("does not over-refuse a workspace-shared skill for another write seat", async () => {
      const { store, skillId } = await markedStore("workspace-shared");

      const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR, skillId });

      expect(result.planned).toBe(true);
    });
  });

  it("goes back exactly one step on an A -> B -> A history", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    await save(store, ORIGINAL, { description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER });

    const { plan } = await planned(store, skillId);

    // The head is A again; one step back is B, never the original A two writes earlier.
    expect(plan.from.contentSha).toBe(skillContentDigest(ORIGINAL));
    expect(plan.to.contentSha).toBe(skillContentDigest(REPAIRED));
  });

  it("skips a redundant baseline that re-recorded the head's own state", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    // What a writer on a store without the hydrated version facet leaves behind: a baseline of a
    // state the ledger already held.
    tick(1);
    appendSkillBodyVersion(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skill: storedSkill(store, skillId),
      operation: "update", writer: "baseline", changeSummary: "redundant baseline", sourceReceiptIds: []
    });

    const { plan } = await planned(store, skillId);

    expect(plan.to.contentSha).toBe(skillContentDigest(ORIGINAL));
  });

  it.each([
    ["the newest version", 0],
    ["the version it would restore", 1]
  ])("refuses when %s records a digest that does not hash its own body", async (_label, index) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const version = skillVersions(store, skillId)[index]!;
    (version.snapshot as Record<string, unknown>).contentSha = skillContentDigest(THIRD);

    const result = await planSkillBodyRollback(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId });

    expect(!result.planned && result.error.code).toBe("version_record_corrupt");
  });

  it("undoes the repair when lifecycle rows (archive, then restore) are the newest versions", async () => {
    // Independent review F2. Lifecycle rows record the body and status but no description or
    // trigger. Compared field-by-field against such a head, the repair row "differed" only in a
    // description the head never recorded, so the plan restored the repair onto itself — a no-op
    // that still consumed the one-shot approval.
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    tick(1);
    const archived = applySkillLifecycleActionOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, apply: true, now: new Date().toISOString(),
      action: { type: "archive", skillId, skillName: SLUG, reason: "archive before undo", requiresApproval: false }
    });
    tick(1);
    const reused = recordSkillLifecycleReuseOnStore(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId, now: new Date().toISOString() });
    expect([archived.decision, reused.decision]).not.toContain("block");
    const head = skillVersions(store, skillId)[0]!;
    expect((head.snapshot as Record<string, unknown>).description).toBeUndefined();

    const { plan, planHash } = await planned(store, skillId);

    expect(plan.from.contentSha).toBe(skillContentDigest(REPAIRED));
    expect(plan.to.contentSha).toBe(skillContentDigest(ORIGINAL));
    const applied = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approve(store, planHash).id,
      now: new Date().toISOString()
    });
    expect(applied.rolledBack).toBe(true);
    const skill = storedSkill(store, skillId);
    expect(skill.draftContent).toBe(ORIGINAL);
    expect(skill.description).toBe(ORIGINAL_DESCRIPTION);
    expect(skill.triggerReason).toBe(ORIGINAL_TRIGGER);
  });

  describe("skillBodyRestoreChangesSkill (the nothing_to_undo backstop)", () => {
    const live = { draftContent: REPAIRED, description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER };

    it.each([
      ["the same body with nothing else recorded", { body: REPAIRED, contentSha: skillContentDigest(REPAIRED) }, false],
      ["the same body, description and trigger", {
        body: REPAIRED, contentSha: skillContentDigest(REPAIRED), description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER
      }, false],
      ["a different body", { body: ORIGINAL, contentSha: skillContentDigest(ORIGINAL) }, true],
      ["the same body with a different recorded description", {
        body: REPAIRED, contentSha: skillContentDigest(REPAIRED), description: ORIGINAL_DESCRIPTION
      }, true],
      ["the same body with a different recorded trigger", {
        body: REPAIRED, contentSha: skillContentDigest(REPAIRED), triggerReason: ORIGINAL_TRIGGER
      }, true]
    ])("answers %s", (_label, state, expected) => {
      expect(skillBodyRestoreChangesSkill(state, live)).toBe(expected);
    });
  });

  it("restores only the body from converge-hub-shaped versions that recorded no description or trigger", async () => {
    // converge-hub (and lifecycle/gardener rows) record bytes but no description/trigger. Two such
    // writes, each landing the row AND its version, and no recorder write since.
    const dataset = createDemoDataset();
    const skillId = "skill_converged";
    dataset.skills.push(createSkillCandidate({
      id: skillId, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: SLUG,
      description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER, draftContent: ORIGINAL,
      draftManifest: { version: 1 }, status: "active", origin: "agent"
    }));
    const store = new InMemoryHubStore(dataset);
    const converge = (text: string) => {
      tick(1);
      store.appendSkillCandidate({ ...storedSkill(store, skillId), draftContent: text });
      store.appendResourceVersion(createResourceVersion({
        dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        resourceKind: "skill", resourceId: skillId, resourceName: SLUG,
        snapshot: { skillId, draftContent: text, contentSha: skillContentDigest(text) },
        changeSummary: "converge-hub shaped row"
      }).version);
    };
    converge(ORIGINAL);
    converge(THIRD);

    const { plan, planHash } = await planned(store, skillId);
    expect(plan).toMatchObject({ restoresDescription: false, restoresTriggerReason: false });
    expect(plan.from.contentSha).toBe(skillContentDigest(THIRD));
    expect(plan.to.contentSha).toBe(skillContentDigest(ORIGINAL));

    const applied = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approve(store, planHash).id, now: new Date().toISOString()
    });
    expect(applied.rolledBack).toBe(true);
    const skill = storedSkill(store, skillId);
    expect(skill.draftContent).toBe(ORIGINAL);
    // Nothing recorded, nothing restored: the current description and trigger stay as they are.
    expect(skill.description).toBe(ORIGINAL_DESCRIPTION);
    expect(skill.triggerReason).toBe(ORIGINAL_TRIGGER);
  });
});

describe("applySkillBodyRollbackOnStore", () => {
  it("restores body, description and trigger forward, behind an approved plan-bound approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { repaired, skillId } = await repairedSkill(store);
    const versionsBefore = skillVersions(store, skillId);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    tick(1);
    const now = new Date().toISOString();

    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id,
      reason: "The repair dropped the teardown precondition.", now
    });

    if (!result.rolledBack) throw new Error(`rollback refused: ${result.error.code}`);
    const skill = storedSkill(store, skillId);
    expect(skill.draftContent).toBe(ORIGINAL);
    expect(skill.description).toBe(ORIGINAL_DESCRIPTION);
    expect(skill.triggerReason).toBe(ORIGINAL_TRIGGER);
    expect(result.revision).toBe((repaired.revision ?? 0) + 1);
    expect(skill.draftManifest?.version).toBe(result.revision);
    expect(skill.evidence?.rolledBackFrom).toMatchObject({
      fromVersionId: plan.from.versionId,
      toVersionId: plan.to.versionId,
      discardedContentSha: skillContentDigest(REPAIRED),
      approvalId: approval.id,
      reason: "The repair dropped the teardown precondition."
    });

    // Forward: one new `restore` version on top, every earlier version untouched.
    const versionsAfter = skillVersions(store, skillId);
    expect(versionsAfter).toHaveLength(versionsBefore.length + 1);
    expect(versionsAfter.slice(1)).toEqual(versionsBefore);
    expect(versionsAfter[0]).toMatchObject({
      id: result.version.id,
      operation: "restore",
      parentVersionId: versionsBefore[0]!.id,
      sourceReceiptIds: [result.attemptReceipt.id]
    });
    expect(versionsAfter[0]!.snapshot).toMatchObject({
      writer: "rollback",
      draftContent: ORIGINAL,
      description: ORIGINAL_DESCRIPTION,
      triggerReason: ORIGINAL_TRIGGER,
      rolledBackFromVersionId: plan.from.versionId,
      restoredVersionId: plan.to.versionId
    });

    // Planned attempt receipt consumed the approval; the executed receipt landed last.
    expect(result.attemptReceipt).toMatchObject({ toolName: SKILL_BODY_ROLLBACK_TOOL, status: "planned", approvalId: approval.id });
    expect(result.receipt).toMatchObject({ toolName: SKILL_BODY_ROLLBACK_TOOL, status: "executed", riskLevel: "write", approvalId: approval.id });
    expect(result.receipt.metadata).toMatchObject({ attemptReceiptId: result.attemptReceipt.id, restoreVersionId: result.version.id });
    expect(store.snapshot().receipts.at(-1)?.id).toBe(result.receipt.id);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(result.attemptReceipt.id);
  });

  describe("refuses without a usable approval, writing nothing", () => {
    it.each<[string, (store: AnyStore, planHash: string) => ApprovalRequest | { id: string }]>([
      ["a missing approval", () => ({ id: "approval_missing" })],
      ["a pending approval", (store, planHash) => approve(store, planHash, {}, "pending")],
      ["a rejected approval", (store, planHash) => approve(store, planHash, {}, "rejected")],
      ["an approval for another tool", (store, planHash) => approve(store, planHash, { toolName: "hub_apply_checkpoint_rollback" })],
      ["an approval for another actor", (store, planHash) => approve(store, planHash, { actorId: "agent_claude" })],
      ["an approval for another project", (store, planHash) => approve(store, planHash, { projectId: OTHER_PROJECT })],
      ["an approval bound to another plan", (store) => approve(store, "0".repeat(64))],
      ["an approval bound to no plan at all", (store) => approve(store, undefined)],
      ["an expired approval", (store, planHash) => {
        const approval = approve(store, planHash, { ttlMinutes: 5 });
        tick(10);
        return approval;
      }],
      ["a reusable approval", (store, planHash) => {
        const approval = approve(store, planHash);
        approval.reusable = true;
        return approval;
      }],
      ["an already consumed approval", (store, planHash) => {
        const approval = approve(store, planHash);
        approval.consumedAt = new Date().toISOString();
        approval.consumedReceiptId = "receipt_elsewhere";
        return approval;
      }]
    ])("%s", async (_label, makeApproval) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const { skillId } = await repairedSkill(store);
      const { plan, planHash } = await planned(store, skillId);
      const approval = makeApproval(store, planHash);
      const before = writeCounts(store);

      const result = await applySkillBodyRollbackOnStore(store, {
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id,
        now: new Date().toISOString()
      });

      expect(result.rolledBack).toBe(false);
      expect(!result.rolledBack && result.error.code).toBe("approval_invalid");
      expect(writeCounts(store)).toEqual(before);
      expect(storedSkill(store, skillId).draftContent).toBe(REPAIRED);
    });
  });

  it("refuses a plan made stale by a write that landed after it, and keeps the approval unused", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    await save(store, THIRD);
    const before = writeCounts(store);

    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id, now: new Date().toISOString()
    });

    expect(!result.rolledBack && result.error.code).toBe("plan_stale");
    expect(writeCounts(store)).toEqual(before);
    expect(storedSkill(store, skillId).draftContent).toBe(THIRD);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedAt).toBeUndefined();
  });

  it("refuses a plan edited after approval, even with a matching approval for the edit", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId, created } = await repairedSkill(store);
    const { plan } = await planned(store, skillId);
    // Point the restore at a different state, and get THAT approved: the ledger does not plan it.
    const forged: SkillBodyRollbackPlan = { ...plan, to: { ...plan.to, versionId: created.receipt!.id } };
    const approval = approve(store, skillBodyRollbackPlanHash(forged));

    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan: forged, approvedApprovalId: approval.id, now: new Date().toISOString()
    });

    expect(!result.rolledBack && result.error.code).toBe("plan_stale");
    expect(storedSkill(store, skillId).draftContent).toBe(REPAIRED);
  });

  it("cannot reuse its approval: a second apply of the same plan is stale and writes nothing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id };
    expect((await applySkillBodyRollbackOnStore(store, { ...input, now: new Date().toISOString() })).rolledBack).toBe(true);
    const before = writeCounts(store);

    const again = await applySkillBodyRollbackOnStore(store, { ...input, now: new Date().toISOString() });

    expect(again.rolledBack).toBe(false);
    expect(writeCounts(store)).toEqual(before);
  });

  it("can itself be rolled back, one approved step at a time", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const first = await planned(store, skillId);
    expect((await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan: first.plan,
      approvedApprovalId: approve(store, first.planHash).id, now: new Date().toISOString()
    })).rolledBack).toBe(true);
    expect(storedSkill(store, skillId).draftContent).toBe(ORIGINAL);

    tick(1);
    const second = await planned(store, skillId);
    expect(second.plan.to.contentSha).toBe(skillContentDigest(REPAIRED));
    expect((await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan: second.plan,
      approvedApprovalId: approve(store, second.planHash).id, now: new Date().toISOString()
    })).rolledBack).toBe(true);

    const skill = storedSkill(store, skillId);
    expect(skill.draftContent).toBe(REPAIRED);
    expect(skill.description).toBe(REPAIRED_DESCRIPTION);
  });

  it("reverts the restored row and hands the approval back when the restore version fails, so a retry works", async () => {
    // Independent review F4. The restored revision is written first; if its `restore` version then
    // fails, leaving the row restored would strand it ahead of the ledger (no version, no executed
    // receipt) and make every retry refuse body_changed_since. The conservative outcome is none of it.
    class FailingVersionStore extends InMemoryHubStore {
      failVersions = false;
      override appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord {
        if (this.failVersions) throw new Error("resource_versions insert refused");
        return super.appendResourceVersion(version);
      }
    }
    const store = new FailingVersionStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const before = { ...storedSkill(store, skillId) };
    const versionsBefore = skillVersions(store, skillId).length;
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    store.failVersions = true;

    await expect(applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id, now: new Date().toISOString()
    })).rejects.toThrow(/resource_versions insert refused/);

    const after = storedSkill(store, skillId);
    expect(after.draftContent).toBe(REPAIRED);
    expect(after.description).toBe(REPAIRED_DESCRIPTION);
    expect(after.triggerReason).toBe(REPAIRED_TRIGGER);
    expect(after.draftManifest).toEqual(before.draftManifest);
    expect(after.evidence).toEqual(before.evidence);
    expect(skillVersions(store, skillId)).toHaveLength(versionsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedAt).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === SKILL_BODY_ROLLBACK_TOOL && receipt.status === "executed"))
      .toBe(false);

    // Nothing is stranded: the same plan and the same approval go through once the ledger accepts writes.
    store.failVersions = false;
    const retried = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id, now: new Date().toISOString()
    });
    expect(retried.rolledBack).toBe(true);
    expect(storedSkill(store, skillId).draftContent).toBe(ORIGINAL);
  });

  it("names an incomplete compensation and carries every failure as errors, not interpolated text", async () => {
    // The restore version fails AND reverting the restored row fails: the caller must learn that the
    // row may be left restored, and get both underlying errors without their text copied into a message.
    class FailingStore extends InMemoryHubStore {
      armed = false;
      candidateWritesWhileArmed = 0;
      override appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord {
        if (this.armed) throw new Error("resource_versions insert refused");
        return super.appendResourceVersion(version);
      }
      override appendSkillCandidate(skill: SkillCandidate): SkillCandidate {
        if (this.armed && ++this.candidateWritesWhileArmed === 2) throw new Error("skill_candidates revert refused");
        return super.appendSkillCandidate(skill);
      }
    }
    const store = new FailingStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    store.armed = true;

    const failure = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approval.id, now: new Date().toISOString()
    }).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.message).toMatch(new RegExp(`^Skill body rollback of ${skillId} failed and its compensation was incomplete: the restored revision was not reverted\\. Inspect`));
    expect(aggregate.message).not.toMatch(/insert refused|revert refused/);
    expect(aggregate.errors.map((error: Error) => error.message)).toEqual(["resource_versions insert refused", "skill_candidates revert refused"]);
    // The approval release is independent of the failed revert: it still happened.
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedAt).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === SKILL_BODY_ROLLBACK_TOOL && receipt.status === "executed"))
      .toBe(false);
  });

  it("rolls back a workspace-global skill from a project that did not write it", async () => {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: "skill_global_teardown", workspaceId: WS, actorId: ACTOR, name: SLUG,
      description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER, draftContent: ORIGINAL,
      draftManifest: { version: 1 }, status: "active", origin: "agent"
    }));
    const store = new InMemoryHubStore(dataset);
    expect((await save(store, REPAIRED, { projectId: PROJECT })).skillId).toBe("skill_global_teardown");

    const { plan, planHash } = await planned(store, "skill_global_teardown", OTHER_PROJECT);
    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: OTHER_PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approve(store, planHash, { projectId: OTHER_PROJECT }).id, now: new Date().toISOString()
    });

    if (!result.rolledBack) throw new Error(`rollback refused: ${result.error.code}`);
    expect(storedSkill(store, "skill_global_teardown").draftContent).toBe(ORIGINAL);
    expect(result.version).toMatchObject({ scope: "global" });
    expect(result.version.projectId).toBeUndefined();
  });
});

describe("skill body rollback final receipt reconciliation", () => {
  it.each(["before", "after", "audit"] as const)(
    "keeps the applied restore and approval for a %s finalization failure, and refuses re-apply",
    async (failureMode) => {
      const finalFailure = new Error("private final append detail");
      const auditFailure = new Error("private audit append detail");
      class FailingFinalReceiptStore extends InMemoryHubStore {
        armed = false;
        finalReceiptId?: string;
        override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
          if (this.armed && receipt.toolName === SKILL_BODY_ROLLBACK_TOOL) {
            if (receipt.status === "executed") {
              this.finalReceiptId = receipt.id;
              if (failureMode === "after") super.appendReceipt(receipt);
              throw finalFailure;
            }
            if (receipt.status === "failed" && failureMode === "audit") throw auditFailure;
          }
          return super.appendReceipt(receipt);
        }
      }
      const store = new FailingFinalReceiptStore(createDemoDataset());
      const { skillId } = await repairedSkill(store);
      const before = structuredClone(storedSkill(store, skillId));
      const priorVersions = skillVersions(store, skillId);
      const { plan, planHash } = await planned(store, skillId);
      const approval = approve(store, planHash);
      store.armed = true;

      const failure = await applySkillBodyRollbackOnStore(store, {
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
        approvedApprovalId: approval.id, now: new Date().toISOString()
      }).then(() => undefined, (error: unknown) => error);

      const skill = storedSkill(store, skillId);
      expect(skill).toMatchObject({
        draftContent: ORIGINAL, description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER,
        draftManifest: { version: Number(before.draftManifest?.version) + 1 }
      });
      const [restore, ...earlier] = skillVersions(store, skillId);
      expect(earlier).toEqual(priorVersions);
      expect(restore).toMatchObject({
        operation: "restore", snapshot: { writer: "rollback", draftContent: ORIGINAL }
      });
      const receipts = store.snapshot().receipts.filter((item) => item.toolName === SKILL_BODY_ROLLBACK_TOOL);
      const attempt = receipts.find((item) => item.status === "planned")!;
      expect(restore!.sourceReceiptIds).toEqual([attempt.id]);
      expect(store.snapshot().approvals.find((item) => item.id === approval.id)).toMatchObject({
        consumedAt: new Date().toISOString(), consumedReceiptId: attempt.id
      });
      expect(receipts.filter((item) => item.status === "executed")).toHaveLength(failureMode === "after" ? 1 : 0);
      if (failureMode === "audit") {
        expect(receipts.filter((item) => item.status === "failed")).toHaveLength(0);
      } else {
        expect(receipts.find((item) => item.status === "failed")).toMatchObject({
          metadata: {
            rollbackApplied: true, finalizationStage: "final_receipt_unconfirmed",
            planHash, approvalId: approval.id, attemptReceiptId: attempt.id,
            attemptedFinalReceiptId: store.finalReceiptId, restoreVersionId: restore!.id,
            revision: skill.draftManifest?.version
          }
        });
      }
      expect(failure).toBeInstanceOf(AggregateError);
      const aggregate = failure as AggregateError;
      expect(aggregate.errors).toEqual(failureMode === "audit" ? [finalFailure, auditFailure] : [finalFailure]);
      expect(aggregate.message).toContain(`applied revision ${skill.draftManifest?.version} and restore version ${restore!.id}`);
      expect(aggregate.message).toContain(`final executed receipt ${store.finalReceiptId} could not be confirmed`);
      expect(aggregate.message).toContain(`Approval ${approval.id} remains consumed by attempt receipt ${attempt.id}`);
      expect(aggregate.message).toMatch(/do not re-apply the plan\.$/);
      expect(aggregate.message).not.toMatch(/private .* append detail/);
      expect(JSON.stringify(receipts)).not.toMatch(/private .* append detail/);

      // Replanning proves the row and history agree; the old plan must never spend this approval again.
      expect((await planned(store, skillId)).plan.from.versionId).toBe(restore!.id);
      store.armed = false;
      const beforeRetry = structuredClone(store.snapshot());
      expect(await applySkillBodyRollbackOnStore(store, {
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
        approvedApprovalId: approval.id, now: new Date().toISOString()
      })).toMatchObject({ rolledBack: false, error: { code: "plan_stale" } });
      expect(store.snapshot()).toEqual(beforeRetry);
    }
  );
});

describe("skill body rollback after a checkpoint rollback over the skill (PRLAND-0923-F8)", () => {
  /**
   * Mint ORIGINAL, checkpoint it, repair it, then apply an approved version-ledger CHECKPOINT
   * rollback to that checkpoint. The checkpoint rollback appends a restore row and, by design,
   * leaves the skill row as it is.
   */
  async function checkpointRolledBack(store: AnyStore) {
    const created = await save(store, ORIGINAL, { description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER });
    const skillId = created.skillId!;
    tick(1);
    const checkpoint = store.createFeatureCheckpoint({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "before the repair", resourceKinds: ["skill"]
    }).checkpoint;
    await save(store, REPAIRED, { description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER });
    const [repairRow, originalRow] = skillVersions(store, skillId);
    tick(1);
    const { plan } = planCheckpointRollback({ dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR, checkpointId: checkpoint.id });
    const approval = createApprovalPlan({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", toolName: "hub_apply_checkpoint_rollback",
      reason: "Operator approved the checkpoint rollback.", riskLevel: "write", inputHash: sha256(plan)
    });
    approval.approval.status = "approved";
    const applied = await applyCheckpointRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", plan,
      approvedApprovalId: store.appendApproval(approval.approval).id
    });
    const restoreRow = applied.restoredVersions.find((version) => version.resourceId === skillId);
    if (!restoreRow) throw new Error("expected a checkpoint restore row for the skill");
    return { skillId, repairRow: repairRow!, originalRow: originalRow!, restoreRow };
  }

  it("stamps the checkpoint rollback as the restore row's writer instead of copying the target's", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId, originalRow, restoreRow } = await checkpointRolledBack(store);

    expect((originalRow.snapshot as Record<string, unknown>).writer).toBe("save");
    expect(restoreRow.operation).toBe("restore");
    expect(restoreRow.snapshot).toMatchObject({
      writer: "checkpoint-rollback",
      restoredFromVersionId: originalRow.id,
      draftContent: ORIGINAL
    });
    // The premise the body ledger relies on: a checkpoint rollback never rewrites the skill row.
    expect(storedSkill(store, skillId).draftContent).toBe(REPAIRED);
  });

  it("keeps the checkpoint restore row out of the body history, so the repair can still be rolled back", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId, repairRow, originalRow, restoreRow } = await checkpointRolledBack(store);
    expect(skillVersions(store, skillId)[0]?.id).toBe(restoreRow.id);
    expect(skillBodyStateOfVersion(restoreRow)).toBeUndefined();

    const { plan, planHash } = await planned(store, skillId);

    expect(plan.from).toMatchObject({ versionId: repairRow.id, contentSha: skillContentDigest(REPAIRED) });
    expect(plan.to).toMatchObject({ versionId: originalRow.id, contentSha: skillContentDigest(ORIGINAL) });
    const applied = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approve(store, planHash).id,
      now: new Date().toISOString()
    });
    expect(applied.rolledBack).toBe(true);
    expect(storedSkill(store, skillId)).toMatchObject({ draftContent: ORIGINAL, description: ORIGINAL_DESCRIPTION });
  });

  it("also ignores a checkpoint restore row written before the fix, which copied the target's writer tag", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL, { description: ORIGINAL_DESCRIPTION, triggerReason: ORIGINAL_TRIGGER });
    await save(store, REPAIRED, { description: REPAIRED_DESCRIPTION, triggerReason: REPAIRED_TRIGGER });
    const skillId = created.skillId!;
    const [repairRow, originalRow] = skillVersions(store, skillId);
    tick(1);
    // The pre-fix shape: the target's snapshot verbatim, `writer: "save"` included.
    const legacy = store.appendResourceVersion(createResourceVersion({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      resourceKind: "skill", resourceId: skillId, resourceName: SLUG, operation: "restore",
      snapshot: originalRow!.snapshot, changeSummary: "Rollback restore (pre-fix shape)."
    }).version);
    expect((legacy.snapshot as Record<string, unknown>).writer).toBe("save");

    const { plan } = await planned(store, skillId);

    expect(plan.from.versionId).toBe(repairRow!.id);
    expect(plan.to.versionId).toBe(originalRow!.id);
  });

  it("still treats the body rollback's own restore row as a body write", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const applied = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan, approvedApprovalId: approve(store, planHash).id,
      now: new Date().toISOString()
    });
    if (!applied.rolledBack) throw new Error(`expected a rollback, got ${applied.error.code}`);

    expect(applied.version.operation).toBe("restore");
    expect(skillBodyStateOfVersion(applied.version)).toMatchObject({ body: ORIGINAL, description: ORIGINAL_DESCRIPTION });
  });
});

describe("skill body rollback — JSONL parity", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it.each(["before", "after"] as const)("preserves finalization evidence after reopening when final append throws %s writing", async (failureMode) => {
    class FailingFinalReceiptJournal extends JsonlHubStore {
      armed = false;
      override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
        if (this.armed && receipt.toolName === SKILL_BODY_ROLLBACK_TOOL && receipt.status === "executed") {
          if (failureMode === "after") super.appendReceipt(receipt);
          throw new Error("final receipt append unconfirmed");
        }
        return super.appendReceipt(receipt);
      }
    }
    const dir = mkdtempSync(join(tmpdir(), "serai-body-rollback-final-"));
    dirs.push(dir);
    const file = join(dir, "hub.jsonl");
    const store = new FailingFinalReceiptJournal(createDemoDataset(), file);
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    store.armed = true;
    await expect(applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approval.id, now: new Date().toISOString()
    })).rejects.toThrow(/applied revision .* do not re-apply the plan\.$/);

    const reopened = new JsonlHubStore(createDemoDataset(), file);
    const head = skillVersions(reopened, skillId)[0]!;
    expect(storedSkill(reopened, skillId).draftContent).toBe(ORIGINAL);
    expect(head).toMatchObject({ operation: "restore", snapshot: { draftContent: ORIGINAL } });
    expect(reopened.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(head.sourceReceiptIds[0]);
    const receipts = reopened.snapshot().receipts.filter((item) => item.toolName === SKILL_BODY_ROLLBACK_TOOL);
    const failure = receipts.find((item) => item.status === "failed")!;
    expect(failure).toMatchObject({
      metadata: {
        rollbackApplied: true, finalizationStage: "final_receipt_unconfirmed",
        approvalId: approval.id, restoreVersionId: head.id, attemptReceiptId: head.sourceReceiptIds[0]
      }
    });
    const executed = receipts.filter((item) => item.status === "executed");
    expect(executed).toHaveLength(failureMode === "after" ? 1 : 0);
    if (failureMode === "after") expect(executed[0]!.id).toBe(failure.metadata?.attemptedFinalReceiptId);
    expect((await planned(reopened, skillId)).plan.from.versionId).toBe(head.id);
    const beforeRetry = structuredClone(reopened.snapshot());
    expect(await applySkillBodyRollbackOnStore(reopened, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approval.id, now: new Date().toISOString()
    })).toMatchObject({ rolledBack: false, error: { code: "plan_stale" } });
    expect(reopened.snapshot()).toEqual(beforeRetry);
  });

  it("plans and applies on a reopened journal, and the restore survives another reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-body-rollback-"));
    dirs.push(dir);
    const file = join(dir, "hub.jsonl");
    const { skillId } = await repairedSkill(new JsonlHubStore(createDemoDataset(), file));

    const reopened = new JsonlHubStore(createDemoDataset(), file);
    const { plan, planHash } = await planned(reopened, skillId);
    const result = await applySkillBodyRollbackOnStore(reopened, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approve(reopened, planHash).id, now: new Date().toISOString()
    });
    expect(result.rolledBack).toBe(true);

    const again = new JsonlHubStore(createDemoDataset(), file);
    expect(storedSkill(again, skillId).draftContent).toBe(ORIGINAL);
    expect(skillVersions(again, skillId)[0]?.operation).toBe("restore");
    expect(again.snapshot().approvals.find((item) => item.id === (result.rolledBack ? result.receipt.approvalId : ""))?.consumedAt)
      .toBeDefined();
  });
});

describe("skill body rollback finalization exception safety", () => {
  it.each([false, true])("preserves thrown identity and performs exactly one restore, final/fallback landed=%s", async (landBeforeThrow) => {
    const finalFailure = Object.freeze(new Error("private final", { cause: Object.freeze({ private: "nested cause" }) }));
    const auditFailure = Object.freeze({
      get message(): never { throw new Error("must not inspect message"); },
      toString(): never { throw new Error("must not stringify"); }
    });
    class FailingFinalizationStore extends InMemoryHubStore {
      armed = false;
      calls = { skill: 0, version: 0, consume: 0, release: 0, planned: 0, executed: 0, failed: 0 };
      override appendSkillCandidate(row: SkillCandidate): SkillCandidate {
        if (this.armed) this.calls.skill++;
        return super.appendSkillCandidate(row);
      }
      override appendResourceVersion(row: ResourceVersionRecord): ResourceVersionRecord {
        if (this.armed) this.calls.version++;
        return super.appendResourceVersion(row);
      }
      override consumeApproval(...args: Parameters<InMemoryHubStore["consumeApproval"]>) {
        if (this.armed) this.calls.consume++;
        return super.consumeApproval(...args);
      }
      override releaseApprovalConsumption(...args: Parameters<InMemoryHubStore["releaseApprovalConsumption"]>) {
        if (this.armed) this.calls.release++;
        return super.releaseApprovalConsumption(...args);
      }
      override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
        if (this.armed && receipt.toolName === SKILL_BODY_ROLLBACK_TOOL) {
          if (receipt.status === "planned") this.calls.planned++;
          if (receipt.status === "executed") {
            this.calls.executed++;
            if (landBeforeThrow) super.appendReceipt(receipt);
            throw finalFailure;
          }
          if (receipt.status === "failed") {
            this.calls.failed++;
            if (landBeforeThrow) super.appendReceipt(receipt);
            throw auditFailure;
          }
        }
        return super.appendReceipt(receipt);
      }
    }
    const store = new FailingFinalizationStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    const { plan, planHash } = await planned(store, skillId);
    const approval = approve(store, planHash);
    const prior = skillVersions(store, skillId);
    store.armed = true;
    const thrown = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approval.id, now: new Date().toISOString()
    }).then(() => undefined, (err: unknown) => err);
    expect(thrown).toBeInstanceOf(AggregateError);
    const error = thrown as AggregateError;
    expect(error.errors).toHaveLength(2);
    expect(error.errors[0]).toBe(finalFailure);
    expect(error.errors[1]).toBe(auditFailure);
    expect((error.errors[0] as Error).cause).toBe(finalFailure.cause);
    expect(error.message).not.toContain("private");
    expect(store.calls).toEqual({ skill: 1, version: 1, consume: 1, release: 0, planned: 1, executed: 1, failed: 1 });
    expect(skillVersions(store, skillId).slice(1)).toEqual(prior);
    expect(storedSkill(store, skillId).draftContent).toBe(ORIGINAL);
    const receipts = store.snapshot().receipts.filter((r) => r.toolName === SKILL_BODY_ROLLBACK_TOOL);
    expect(receipts.map((r) => r.status)).toEqual(landBeforeThrow ? ["planned", "executed", "failed"] : ["planned"]);
    expect(JSON.stringify(receipts)).not.toContain("private");
    const before = structuredClone(store.snapshot());
    const callsBefore = { ...store.calls };
    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approval.id, now: new Date().toISOString()
    });
    expect(result).toMatchObject({ rolledBack: false, error: { code: "plan_stale" } });
    expect(store.calls).toEqual(callsBefore);
    expect(store.snapshot()).toEqual(before);
  });
});

describe("rollback numeric revision authority", () => {
  it.each(["memory", "jsonl"] as const)("refuses a corrupt revision already persisted before planning on %s", async (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-revision-preplan-"));
    try {
      const file = join(dir, "hub.jsonl");
      let store: AnyStore = backend === "memory"
        ? new InMemoryHubStore(createDemoDataset())
        : new JsonlHubStore(createDemoDataset(), file);
      const { skillId } = await repairedSkill(store);
      store.appendSkillCandidate({ ...storedSkill(store, skillId), draftManifest: { version: -5 } });
      if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
      expect(storedSkill(store, skillId).draftManifest?.version).toBe(-5);
      const before = structuredClone(store.snapshot());

      const result = await planSkillBodyRollback(store, {
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId
      });

      expect(result).toMatchObject({ planned: false, error: { code: "version_record_corrupt" } });
      expect(store.snapshot()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["memory", "jsonl"] as const)("refuses corrupt persisted numeric revisions before any write on %s", async (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-revision-authority-"));
    try {
      for (const revision of [-5, 1.5, Number.MAX_SAFE_INTEGER]) {
        const store: AnyStore = backend === "memory"
          ? new InMemoryHubStore(createDemoDataset())
          : new JsonlHubStore(createDemoDataset(), join(dir, `revision-${revision}.jsonl`));
        const { skillId } = await repairedSkill(store);
        const { plan, planHash } = await planned(store, skillId);
        const approval = approve(store, planHash);
        store.appendSkillCandidate({ ...storedSkill(store, skillId), draftManifest: { version: revision } });
        const before = structuredClone(store.snapshot());

        const result = await applySkillBodyRollbackOnStore(store, {
          workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
          approvedApprovalId: approval.id, now: new Date().toISOString()
        });

        expect(result, `revision ${revision}`).toMatchObject({ rolledBack: false, error: { code: "version_record_corrupt" } });
        expect(store.snapshot()).toEqual(before);
        expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBeUndefined();
        if (backend === "jsonl") {
          const reopened = new JsonlHubStore(createDemoDataset(), join(dir, `revision-${revision}.jsonl`));
          expect(storedSkill(reopened, skillId).draftManifest?.version).toBe(revision);
          expect(writeCounts(reopened)).toEqual(writeCounts(store));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([0, 3, "4"])("preserves a valid existing revision %s when applying a real rollback", async (revision) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    store.appendSkillCandidate({ ...storedSkill(store, skillId), draftManifest: { version: revision } });
    const { plan, planHash } = await planned(store, skillId);
    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approve(store, planHash).id, now: new Date().toISOString()
    });
    expect(result).toMatchObject({ rolledBack: true, revision: Number(revision) + 1 });
    expect(storedSkill(store, skillId).draftContent).toBe(ORIGINAL);
  });

  it.each([undefined, null, "1.2.3", "1.2.3-beta.1+build.2"])("preserves legacy nonnumeric revision metadata (%s)", async (revision) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { skillId } = await repairedSkill(store);
    store.appendSkillCandidate({ ...storedSkill(store, skillId), draftManifest: revision === undefined ? {} : { version: revision } });
    const { plan, planHash } = await planned(store, skillId);
    const result = await applySkillBodyRollbackOnStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, plan,
      approvedApprovalId: approve(store, planHash).id, now: new Date().toISOString()
    });
    expect(result).toMatchObject({ rolledBack: true, revision: 1 });
    expect(storedSkill(store, skillId).draftContent).toBe(ORIGINAL);
  });

  it.each(["memory", "jsonl"] as const)("refuses malformed JSON revision authority without numeric coercion on %s", async (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-revision-json-boundary-"));
    try {
      const revisions: unknown[] = [true, false, {}, [], { value: 4 }, "1e309", "not-a-version", ""];
      for (const [index, revision] of revisions.entries()) {
        const file = join(dir, `revision-${index}.jsonl`);
        let store: AnyStore = backend === "memory"
          ? new InMemoryHubStore(createDemoDataset())
          : new JsonlHubStore(createDemoDataset(), file);
        const { skillId } = await repairedSkill(store);
        const { plan, planHash } = await planned(store, skillId);
        const approval = approve(store, planHash);
        const persistedRevision: unknown = JSON.parse(JSON.stringify(revision));
        store.appendSkillCandidate({ ...storedSkill(store, skillId), draftManifest: { version: persistedRevision } });
        if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
        expect(storedSkill(store, skillId).draftManifest?.version).toEqual(persistedRevision);
        const before = structuredClone(store.snapshot());

        const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId };
        expect(await planSkillBodyRollback(store, input), `revision ${JSON.stringify(revision)}`)
          .toMatchObject({ planned: false, error: { code: "version_record_corrupt" } });
        expect(await applySkillBodyRollbackOnStore(store, {
          ...input, plan, approvedApprovalId: approval.id, now: new Date().toISOString()
        }), `revision ${JSON.stringify(revision)}`)
          .toMatchObject({ rolledBack: false, error: { code: "version_record_corrupt" } });
        expect(store.snapshot()).toEqual(before);
        expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
