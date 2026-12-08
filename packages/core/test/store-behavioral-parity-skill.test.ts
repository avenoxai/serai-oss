import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  JsonlHubStore,
  resolveSkillImprovementOnStore,
  saveSkillBody,
  type HubDataset,
  type SkillForgeCluster,
  type SkillImprovementRecommendation
} from "../src/index.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
const NOW = "2026-10-04T12:00:00.000Z";
const SEED_RECEIPT_IDS = new Set(createDemoDataset().receipts.map((receipt) => receipt.id));

type Store = InMemoryHubStore | JsonlHubStore | SqliteHubStore;
type Summary = ReturnType<typeof summarize> & { casConflict: "accepted" | "rejected" };
interface Backend {
  name: string;
  durable: boolean;
  make(path: string): Store;
}

let tempDir: string;
let sequence = 0;
const sqliteStores = new Set<SqliteHubStore>();

function backends(): Backend[] {
  return [
    { name: "InMemoryHubStore", durable: false, make: () => new InMemoryHubStore(createDemoDataset()) },
    { name: "JsonlHubStore", durable: true, make: (path) => new JsonlHubStore(createDemoDataset(), path) },
    {
      name: "SqliteHubStore",
      durable: true,
      make: (path) => {
        const store = new SqliteHubStore(createDemoDataset(), path);
        sqliteStores.add(store);
        return store;
      }
    }
  ];
}

function body(name: string, step: string): string {
  return [
    "---",
    `name: ${name}`,
    `description: Repeatable ${name} procedure for parity verification.`,
    "---",
    "",
    `# ${name}`,
    "",
    `1. ${step}`,
    "2. Record the verified result."
  ].join("\n");
}

function improvement(skill: HubDataset["skills"][number]): SkillImprovementRecommendation {
  return {
    id: "skill_improve_parity",
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    skillName: skill.name,
    sources: [{ kind: "low-effectiveness", detail: "Repeated correction observed." }],
    verdict: null,
    status: "open",
    createdAt: NOW,
    updatedAt: NOW
  };
}

function recommendation(): SkillForgeCluster {
  return {
    id: "skill_recommendation_parity",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    revision: 0,
    workflowFingerprint: "skill-parity-workflow",
    observationIds: [],
    observationCount: 2,
    sessionCount: 2,
    actorIds: [SCOPE.actorId],
    signalKinds: ["tool-sequence"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.9,
    createdAt: NOW,
    updatedAt: NOW,
    metadata: { candidateName: "Parity Combined" }
  };
}

function summarize(store: Store, ids: { left: string; right: string; merged: string }) {
  const snapshot = store.snapshot();
  const skills = snapshot.skills.filter((skill) => [ids.left, ids.right, ids.merged].includes(skill.id));
  const versions = snapshot.resourceVersions.filter((version) =>
    version.resourceKind === "skill" && [ids.left, ids.right, ids.merged].includes(version.resourceId)
  );
  // Only what this scenario wrote: a seeded demo receipt for one of these tools must not move the
  // exact expectations below.
  const receipts = snapshot.receipts.filter((receipt) =>
    !SEED_RECEIPT_IDS.has(receipt.id) && ["hub_add_skill", "hub_skill_save", "hub_merge_skills"].includes(receipt.toolName)
  );
  const dismissed = snapshot.skillImprovements.find((row) => row.id === "skill_improve_parity");
  return {
    skills: skills.map((skill) => ({
      role: skill.id === ids.merged ? "merged" : skill.id === ids.left ? "left" : "right",
      status: skill.status,
      revision: Number(skill.draftManifest?.version ?? 0),
      bodyHasPatch: skill.draftContent?.includes("patched instruction") ?? false,
      mergedFromCount: Array.isArray(skill.evidence?.mergedFrom) ? skill.evidence.mergedFrom.length : 0
    })).sort((a, b) => a.role.localeCompare(b.role)),
    versions: versions.map((version) => ({ operation: version.operation, sourceReceiptCount: version.sourceReceiptIds.length })).sort((a, b) =>
      `${a.operation}:${a.sourceReceiptCount}`.localeCompare(`${b.operation}:${b.sourceReceiptCount}`)
    ),
    receipts: receipts.map((receipt) => ({ toolName: receipt.toolName, status: receipt.status })).sort((a, b) =>
      a.toolName.localeCompare(b.toolName)
    ),
    dismissal: dismissed && {
      status: dismissed.status,
      reason: dismissed.dismissReason,
      resolvedByActor: dismissed.resolvedBy === SCOPE.actorId
    }
  };
}

async function exercise(store: Store): Promise<Summary> {
  const create = (slug: string, name: string, text: string) => saveSkillBody({
    store, ...SCOPE, slug, name, body: body(name, text),
    description: `Repeatable ${name} procedure for parity verification.`,
    triggerReason: "The parity scenario requires a durable authored procedure.", now: NOW
  });
  const left = await create("parity-left", "Parity Left", "Run the left instruction.");
  const right = await create("parity-right", "Parity Right", "Run the right instruction.");
  expect(left.saved && right.saved).toBe(true);
  const patched = await create("parity-left", "Parity Left", "Run the patched instruction.");
  expect(patched).toMatchObject({ saved: true, mode: "updated", revision: 1 });

  store.appendSkillForgeCluster(recommendation());
  const revisedRecommendation = { ...recommendation(), revision: 1, updatedAt: "2026-10-04T12:01:00.000Z" };
  expect(await store.compareAndSetSkillForgeCluster(revisedRecommendation, 0)).toBe(true);
  const casConflict = await store.compareAndSetSkillForgeCluster({ ...revisedRecommendation, revision: 2 }, 0);
  expect(casConflict).toBe(false);
  const merged = store.mergeSkills({
    ...SCOPE,
    targetIds: [left.skillId!, right.skillId!],
    mergedName: "Parity Combined",
    mergedDescription: "Combines both parity procedures after review.",
    mergedBody: body("Parity Combined", "Run both reviewed instructions."),
    recommendationId: "skill_recommendation_parity",
    expectedRevision: 1,
    now: NOW
  });
  store.appendSkillImprovement(improvement(merged.candidate));
  resolveSkillImprovementOnStore(store, {
    ...SCOPE, id: "skill_improve_parity", resolution: "dismissed",
    reason: "Merged procedure already covers the signal.", now: NOW
  });

  return {
    ...summarize(store, { left: left.skillId!, right: right.skillId!, merged: merged.candidate.id }),
    casConflict: casConflict ? "accepted" : "rejected"
  };
}

describe("skill lifecycle behavioral parity across local stores", () => {
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-skill-parity-")));
    sequence = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores) store.close();
    sqliteStores.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(backends())("$name applies propose, patch, merge, dismiss, CAS, and body revisions", async ({ durable, make, name }) => {
    const path = join(tempDir, `store-${sequence++}${name.startsWith("Sqlite") ? ".sqlite" : ".jsonl"}`);
    const store = make(path);
    const result = await exercise(store);
    expect(result.skills).toEqual([
      { role: "left", status: "deprecated", revision: 1, bodyHasPatch: true, mergedFromCount: 0 },
      { role: "merged", status: "candidate", revision: 0, bodyHasPatch: false, mergedFromCount: 2 },
      { role: "right", status: "deprecated", revision: 0, bodyHasPatch: false, mergedFromCount: 0 }
    ]);
    // Two authored bodies, the merged candidate body, the patch to the left one, and the merge retiring both sources. Exact, so
    // a backend that drops or doubles a version or receipt fails here and not only in the comparison.
    expect(result.versions).toEqual([
      { operation: "create", sourceReceiptCount: 1 },
      { operation: "create", sourceReceiptCount: 1 },
      { operation: "create", sourceReceiptCount: 1 },
      { operation: "update", sourceReceiptCount: 1 },
      { operation: "update", sourceReceiptCount: 1 },
      { operation: "update", sourceReceiptCount: 1 }
    ]);
    expect(result.receipts).toEqual([
      { toolName: "hub_add_skill", status: "planned" },
      { toolName: "hub_add_skill", status: "planned" },
      { toolName: "hub_merge_skills", status: "executed" },
      { toolName: "hub_skill_save", status: "executed" }
    ]);
    expect(result.casConflict).toBe("rejected");
    expect(result.dismissal).toEqual({
      status: "dismissed", reason: "Merged procedure already covers the signal.", resolvedByActor: true
    });
    if (durable) {
      if (store instanceof SqliteHubStore) store.close();
      const reopened = make(path);
      expect(summarize(reopened, {
        left: store.snapshot().skills.find((skill) => skill.name === "Parity Left")!.id,
        right: store.snapshot().skills.find((skill) => skill.name === "Parity Right")!.id,
        merged: store.snapshot().skills.find((skill) => skill.name === "Parity Combined")!.id
      })).toEqual((({ casConflict: _, ...persisted }) => persisted)(result));
    }
  });

  // Decided (SKILL-MERGE-VERSION): a skill version is a snapshot taken BEFORE a mutation, and no
  // skill-creation path writes one for a row it has just created. A merge therefore versions the
  // sources it retires and nothing else: the merged candidate gets no "create" version.
  it.each(backends())("$name writes before-mutation update versions for the sources and one create version for the merged candidate on a merge", async ({ durable, make, name }) => {
    const path = join(tempDir, `merge-versions-${sequence++}${name.startsWith("Sqlite") ? ".sqlite" : ".jsonl"}`);
    const store = make(path);
    const create = (slug: string, skillName: string, text: string) => saveSkillBody({
      store, ...SCOPE, slug, name: skillName, body: body(skillName, text),
      description: `Repeatable ${skillName} procedure for parity verification.`,
      triggerReason: "The parity scenario requires a durable authored procedure.", now: NOW
    });
    const left = await create("merge-version-left", "Merge Version Left", "Run the left instruction.");
    const right = await create("merge-version-right", "Merge Version Right", "Run the right instruction.");
    expect(left.saved && right.saved).toBe(true);
    const sourceIds = [left.skillId!, right.skillId!].sort();
    const versionIdsBefore = new Set(store.snapshot().resourceVersions.map((version) => version.id));
    const sourcesBefore = new Map(store.snapshot().skills.filter((skill) => sourceIds.includes(skill.id)).map((skill) => [skill.id, skill.status]));

    const merged = store.mergeSkills({
      ...SCOPE,
      targetIds: [left.skillId!, right.skillId!],
      mergedName: "Merge Version Combined",
      mergedDescription: "Combines both procedures after review.",
      mergedBody: body("Merge Version Combined", "Run both reviewed instructions."),
      now: NOW
    });

    const written = (candidate: Store) => candidate.snapshot().resourceVersions
      .filter((version) => !versionIdsBefore.has(version.id))
      .map((version) => ({
        resourceKind: version.resourceKind,
        resourceId: version.resourceId,
        operation: version.operation,
        // The snapshot is the row as it was before the merge retired it.
        snapshotStatus: (version.snapshot as { status?: string } | undefined)?.status,
        namesMergeReceipt: version.sourceReceiptIds.includes(merged.receipt.id)
      }))
      .sort((a, b) => a.resourceId.localeCompare(b.resourceId));
    // adr-skill-body-ledger-v0: besides the before-mutation snapshot of each source, the merged
    // candidate's first body is recorded once, as a create row citing the merge receipt.
    const expected = [
      ...sourceIds.map((resourceId) => ({
        resourceKind: "skill",
        resourceId,
        operation: "update",
        snapshotStatus: sourcesBefore.get(resourceId),
        namesMergeReceipt: true
      })),
      {
        resourceKind: "skill",
        resourceId: merged.candidate.id,
        operation: "create",
        snapshotStatus: "candidate",
        namesMergeReceipt: true
      }
    ].sort((a, b) => a.resourceId.localeCompare(b.resourceId));

    expect(written(store)).toEqual(expected);
    expect(written(store).filter((version) => version.operation === "create").map((version) => version.resourceId))
      .toEqual([merged.candidate.id]);
    expect(store.snapshot().resourceVersions.filter((version) => version.resourceId === merged.candidate.id)).toHaveLength(1);
    expect(store.snapshot().skills.find((skill) => skill.id === merged.candidate.id)?.status).toBe("candidate");
    // The call returns the before-mutation snapshots of the rows it retired or repointed.
    expect(merged.versions.map((version) => ({ resourceId: version.resourceId, operation: version.operation }))
      .sort((a, b) => a.resourceId.localeCompare(b.resourceId)))
      .toEqual(sourceIds.map((resourceId) => ({ resourceId, operation: "update" })));
    if (durable) {
      if (store instanceof SqliteHubStore) store.close();
      const reopened = make(path);
      expect(written(reopened)).toEqual(expected);
      expect(reopened.snapshot().resourceVersions.filter((version) => version.resourceId === merged.candidate.id)).toHaveLength(1);
    }
  });

  it("is identical on every backend", async () => {
    const results: Summary[] = [];
    for (const backend of backends()) {
      results.push(await exercise(backend.make(join(tempDir, `compare-${sequence++}.${backend.name.startsWith("Sqlite") ? "sqlite" : "jsonl"}`))));
    }
    expect(results).toHaveLength(3);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });
});
