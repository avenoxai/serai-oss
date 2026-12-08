import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { newestSkillVersionsFirst } from "../src/skill-body-versions.js";
import {
  applyCheckpointRollbackOnStore,
  buildVersionLedger,
  createFeatureCheckpoint,
  createResourceVersion,
  ensureCheckpointRollbackVersions,
  isVersionedResourceKind,
  latestResourceVersions,
  listCheckpoints,
  listResourceVersions,
  planCheckpointRollback,
  planCheckpointRollbackOnStore,
  summarizeCheckpoint,
  versionedResourceKinds
} from "../src/versioning.js";
import { approvalLifetimeState, createApprovalPlan } from "../src/approvals.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type {
  FeatureCheckpoint,
  HubDataset,
  ResourceVersionRecord,
  ToolCallReceipt,
  VersionedResourceKind
} from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

describe("isVersionedResourceKind", () => {
  it("returns true for every kind exported in versionedResourceKinds", () => {
    for (const kind of versionedResourceKinds) {
      expect(isVersionedResourceKind(kind)).toBe(true);
    }
  });

  it("returns true for canonical resource kinds", () => {
    expect(isVersionedResourceKind("memory")).toBe(true);
    expect(isVersionedResourceKind("memory-provider")).toBe(true);
    expect(isVersionedResourceKind("skill")).toBe(true);
    expect(isVersionedResourceKind("context-source")).toBe(true);
    expect(isVersionedResourceKind("mcp-connection")).toBe(true);
    expect(isVersionedResourceKind("workflow-state")).toBe(true);
    expect(isVersionedResourceKind("agent-identity")).toBe(true);
    expect(isVersionedResourceKind("soul-profile")).toBe(true);
    expect(isVersionedResourceKind("policy-bundle")).toBe(true);
    expect(isVersionedResourceKind("document")).toBe(true);
  });

  it("returns false for unknown strings", () => {
    expect(isVersionedResourceKind("not-a-kind")).toBe(false);
    expect(isVersionedResourceKind("")).toBe(false);
    expect(isVersionedResourceKind("MEMORY")).toBe(false); // case-sensitive
  });
});

describe("listResourceVersions", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("returns no versions for a workspace that doesn't exist", () => {
    expect(listResourceVersions(dataset, "ws_nonexistent")).toEqual([]);
  });

  it("filters to versions whose workspace matches", () => {
    const versions = listResourceVersions(dataset, "ws_demo");
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      expect(v.workspaceId).toBe("ws_demo");
    }
  });

  it("includes global-scoped versions even when a projectId filter is supplied", () => {
    const versions = listResourceVersions(dataset, "ws_demo", "proj_serai");
    const composio = versions.find((v) => v.id === "ver_integration_composio_v1");
    expect(composio).toBeDefined();
    expect(composio!.scope).toBe("global");
  });

  it("excludes project-scoped versions from other projects when projectId is provided", () => {
    // Push a foreign-project version
    dataset.resourceVersions.push({
      id: "ver_foreign",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      scope: "project",
      resourceKind: "memory",
      resourceId: "memory_foreign",
      resourceName: "Foreign memory",
      version: 1,
      operation: "create",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "x",
      snapshot: {},
      changeSummary: "foreign",
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    const versions = listResourceVersions(dataset, "ws_demo", "proj_serai");
    expect(versions.find((v) => v.id === "ver_foreign")).toBeUndefined();
  });

  it("filters by resourceKind", () => {
    const versions = listResourceVersions(dataset, "ws_demo", "proj_serai", {
      resourceKind: "skill"
    });
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      expect(v.resourceKind).toBe("skill");
    }
  });

  it("filters by resourceId", () => {
    const versions = listResourceVersions(dataset, "ws_demo", "proj_serai", {
      resourceId: "memory_surfaces"
    });
    expect(versions.length).toBe(2);
    for (const v of versions) {
      expect(v.resourceId).toBe("memory_surfaces");
    }
  });

  it("sorts by createdAt desc, then version desc as tiebreaker", () => {
    // Build a controlled mini dataset.
    const ds = createDemoDataset();
    ds.resourceVersions = [
      mkVersion({ id: "v_a", version: 1, createdAt: "2026-05-17T10:00:00.000Z" }),
      mkVersion({ id: "v_b", version: 2, createdAt: "2026-05-17T12:00:00.000Z" }),
      mkVersion({ id: "v_c", version: 3, createdAt: "2026-05-17T12:00:00.000Z" }), // tie with b
      mkVersion({ id: "v_d", version: 1, createdAt: "2026-05-17T08:00:00.000Z" })
    ];
    const result = listResourceVersions(ds, "ws_demo", "proj_serai");
    expect(result.map((v) => v.id)).toEqual(["v_c", "v_b", "v_a", "v_d"]);
  });

  it("truncates to limit from the front (newest entries kept)", () => {
    const all = listResourceVersions(dataset, "ws_demo", "proj_serai");
    const limited = listResourceVersions(dataset, "ws_demo", "proj_serai", { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited).toEqual(all.slice(0, 2));
  });
});

describe("latestResourceVersions", () => {
  it("returns at most one entry per (resourceKind, resourceId) pair", () => {
    const ds = createDemoDataset();
    const all = listResourceVersions(ds, "ws_demo", "proj_serai");
    const latest = latestResourceVersions(all);
    const keys = latest.map((v) => `${v.resourceKind}:${v.resourceId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("picks the highest version for a resource that has multiple", () => {
    const ds = createDemoDataset();
    const latest = latestResourceVersions(listResourceVersions(ds, "ws_demo", "proj_serai"));
    const surfaces = latest.find((v) => v.resourceId === "memory_surfaces");
    expect(surfaces).toBeDefined();
    expect(surfaces!.version).toBe(2);
    expect(surfaces!.id).toBe("ver_memory_surfaces_v2");
  });

  it("on equal version numbers, picks the newer createdAt", () => {
    const older = mkVersion({
      id: "v_older",
      version: 1,
      createdAt: "2026-05-17T08:00:00.000Z"
    });
    const newer = mkVersion({
      id: "v_newer",
      version: 1,
      createdAt: "2026-05-17T10:00:00.000Z"
    });
    const result = latestResourceVersions([older, newer]);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("v_newer");
  });

  it("output is sorted by resourceKind, then by resourceName", () => {
    const items: ResourceVersionRecord[] = [
      mkVersion({ id: "1", resourceKind: "skill", resourceId: "s1", resourceName: "Zeta" }),
      mkVersion({ id: "2", resourceKind: "memory", resourceId: "m1", resourceName: "Alpha" }),
      mkVersion({ id: "3", resourceKind: "memory", resourceId: "m2", resourceName: "Beta" }),
      mkVersion({ id: "4", resourceKind: "skill", resourceId: "s2", resourceName: "Apple" })
    ];
    const result = latestResourceVersions(items);
    expect(result.map((v) => `${v.resourceKind}:${v.resourceName}`)).toEqual([
      "memory:Alpha",
      "memory:Beta",
      "skill:Apple",
      "skill:Zeta"
    ]);
  });

  it("returns [] for an empty input", () => {
    expect(latestResourceVersions([])).toEqual([]);
  });
});

describe("summarizeCheckpoint", () => {
  it("exposes id, name, status, versionCount, resourceKinds, createdAt, checkpointHash", () => {
    const ds = createDemoDataset();
    const checkpoint = ds.checkpoints.find((c) => c.id === "checkpoint_v0_skeleton");
    if (!checkpoint) throw new Error("fixture missing checkpoint_v0_skeleton");
    const summary = summarizeCheckpoint(checkpoint);
    expect(summary).toEqual({
      id: checkpoint.id,
      name: checkpoint.name,
      status: checkpoint.status,
      versionCount: checkpoint.versionIds.length,
      resourceKinds: checkpoint.resourceKinds,
      createdAt: checkpoint.createdAt,
      checkpointHash: checkpoint.checkpointHash
    });
  });

  it("versionCount equals versionIds.length", () => {
    const ds = createDemoDataset();
    for (const checkpoint of ds.checkpoints) {
      expect(summarizeCheckpoint(checkpoint).versionCount).toBe(checkpoint.versionIds.length);
    }
  });
});

describe("listCheckpoints", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("returns only in-scope checkpoints", () => {
    const checkpoints = listCheckpoints(dataset, "ws_demo", "proj_serai");
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const cp of checkpoints) {
      // All demo checkpoints are project-scoped to proj_serai
      expect(cp.id.startsWith("checkpoint_")).toBe(true);
    }
  });

  it("excludes checkpoints for other projects when projectId is set", () => {
    dataset.checkpoints.push({
      id: "checkpoint_foreign",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      scope: "project",
      name: "foreign",
      actorId: "agent_codex",
      status: "sealed",
      resourceKinds: [],
      versionIds: [],
      sourceReceiptIds: [],
      checkpointHash: "h",
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    const checkpoints = listCheckpoints(dataset, "ws_demo", "proj_serai");
    expect(checkpoints.find((c) => c.id === "checkpoint_foreign")).toBeUndefined();
  });

  it("sorts newest first by createdAt", () => {
    const checkpoints = listCheckpoints(dataset, "ws_demo", "proj_serai");
    expect(checkpoints.length).toBeGreaterThan(0);
    for (let i = 1; i < checkpoints.length; i += 1) {
      const prev = checkpoints[i - 1]!;
      const curr = checkpoints[i]!;
      expect(Date.parse(prev.createdAt)).toBeGreaterThanOrEqual(Date.parse(curr.createdAt));
    }
    const maxCreatedAt = Math.max(...checkpoints.map((c) => Date.parse(c.createdAt)));
    expect(Date.parse(checkpoints[0]!.createdAt)).toBe(maxCreatedAt);
  });

  it("honors limit", () => {
    const all = listCheckpoints(dataset, "ws_demo", "proj_serai");
    expect(all.length).toBeGreaterThan(0);
    const limited = listCheckpoints(dataset, "ws_demo", "proj_serai", 1);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.id).toBe(all[0]!.id);
  });
});

describe("buildVersionLedger", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("caps latestVersions at the supplied limit", () => {
    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai", 2);
    expect(ledger.latestVersions.length).toBeLessThanOrEqual(2);
  });

  it("keeps the most recently changed resources when capping latestVersions", () => {
    dataset.resourceVersions = Array.from({ length: 12 }, (_unused, index) =>
      mkVersion({
        id: `v_alpha_${index}`,
        resourceId: `alpha_${index}`,
        resourceName: `alpha-${index.toString().padStart(2, "0")}`,
        createdAt: `2026-05-17T10:${index.toString().padStart(2, "0")}:00.000Z`
      })
    );
    dataset.resourceVersions.push(
      mkVersion({
        id: "v_zzz_newest",
        resourceId: "zzz_tool",
        resourceName: "zzz-tool",
        createdAt: "2026-05-17T12:00:00.000Z"
      })
    );

    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai", 12);

    expect(ledger.latestVersions.map((version) => version.id)).toContain("v_zzz_newest");
  });

  it("caps checkpoints at the supplied limit", () => {
    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai", 1);
    expect(ledger.checkpoints).toHaveLength(1);
  });

  it("returns the canonical hub policy block", () => {
    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai", 7);
    expect(ledger.policy).toEqual({
      appendOnly: true,
      rollbackCreatesNewVersion: true,
      receiptsRequired: true,
      destructiveRollbackRequiresApproval: true,
      maxContextVersions: 7
    });
  });

  it("defaults the limit to 12 when not provided", () => {
    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai");
    expect(ledger.policy.maxContextVersions).toBe(12);
  });
});

describe("createResourceVersion", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T14:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts at version 1 for a brand-new resource (no parent)", () => {
    const dataset = createDemoDataset();
    const { version, receipt } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Brand new doc",
      snapshot: { body: "first cut" },
      changeSummary: "Initial draft."
    });
    expect(version.version).toBe(1);
    expect(version.parentVersionId).toBeUndefined();
    expect(version.previousContentHash).toBeUndefined();
    expect(version.status).toBe("active");
    expect(receipt.toolName).toBe("hub_record_resource_version");
  });

  it("increments version for an existing resource (parent linkage)", () => {
    const dataset = createDemoDataset();
    const { version: v1 } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Iterating doc",
      snapshot: { body: "draft 1" },
      changeSummary: "Initial."
    });
    // Insert v1 into the dataset so the next call sees it as parent.
    dataset.resourceVersions.push(v1);

    const { version: v2 } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceId: v1.resourceId,
      resourceName: "Iterating doc",
      snapshot: { body: "draft 2" },
      changeSummary: "Second draft."
    });
    expect(v2.version).toBe(2);
    expect(v2.parentVersionId).toBe(v1.id);
    expect(v2.previousContentHash).toBe(v1.contentHash);
  });

  it("computes contentHash over (resourceKind, resourceId, resourceName, snapshot)", () => {
    const dataset = createDemoDataset();
    const resourceId = "doc_fixed_id";
    const snapshot = { body: "hash me" };
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceId,
      resourceName: "Hashable doc",
      snapshot,
      changeSummary: "Hash."
    });
    expect(version.contentHash).toBe(
      sha256({
        resourceKind: "document",
        resourceId,
        resourceName: "Hashable doc",
        snapshot
      })
    );
  });

  it("defaults operation to 'update' when not provided", () => {
    const dataset = createDemoDataset();
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Op default",
      snapshot: {},
      changeSummary: "x"
    });
    expect(version.operation).toBe("update");
  });

  it("preserves an explicit operation override", () => {
    const dataset = createDemoDataset();
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Op override",
      operation: "deprecate",
      snapshot: {},
      changeSummary: "x"
    });
    expect(version.operation).toBe("deprecate");
  });

  it("scopes the version to project when projectId is supplied", () => {
    const dataset = createDemoDataset();
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Scoped doc",
      snapshot: {},
      changeSummary: "x"
    });
    expect(version.scope).toBe("project");
    expect(version.projectId).toBe("proj_serai");
  });

  it("scopes the version to global when no projectId is supplied", () => {
    const dataset = createDemoDataset();
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      resourceKind: "integration",
      resourceName: "Global integration",
      snapshot: {},
      changeSummary: "x"
    });
    expect(version.scope).toBe("global");
    expect(version.projectId).toBeUndefined();
  });

  it("returns a receipt with risk=write, status=planned, and the expected toolName", () => {
    const dataset = createDemoDataset();
    const { receipt } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Receipt check",
      snapshot: {},
      changeSummary: "x"
    });
    expect(receipt.toolName).toBe("hub_record_resource_version");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
    expect(receipt.actorId).toBe("agent_codex");
    expect(receipt.receiptHash).toMatch(SHA256_HEX_PATTERN);
    expect(receipt.outputHash).toMatch(SHA256_HEX_PATTERN);
  });

  it("auto-generates a UUID resourceId when none is supplied", () => {
    const dataset = createDemoDataset();
    const { version } = createResourceVersion({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceName: "Auto id",
      snapshot: {},
      changeSummary: "x"
    });
    expect(version.resourceId).toMatch(UUID_PATTERN);
  });
});

describe("createFeatureCheckpoint", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T14:30:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("includes only the latest versions in scope", () => {
    const dataset = createDemoDataset();
    const { checkpoint, includedVersions } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "latest only"
    });
    // memory_surfaces v1 must NOT be included (v2 is latest)
    expect(checkpoint.versionIds).not.toContain("ver_memory_surfaces_v1");
    expect(checkpoint.versionIds).toContain("ver_memory_surfaces_v2");
    // includedVersions reports the same set
    expect(includedVersions.map((v) => v.id).sort()).toEqual([...checkpoint.versionIds].sort());
  });

  it("filters by resourceKinds when supplied", () => {
    const dataset = createDemoDataset();
    const { checkpoint, includedVersions } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "skills only",
      resourceKinds: ["skill"]
    });
    expect(checkpoint.resourceKinds).toEqual(["skill"]);
    for (const v of includedVersions) {
      expect(v.resourceKind).toBe("skill");
    }
  });

  it("dedupes resourceKinds in the checkpoint", () => {
    const dataset = createDemoDataset();
    const { checkpoint, includedVersions } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "dedupe"
    });
    const unique = new Set(checkpoint.resourceKinds);
    expect(unique.size).toBe(checkpoint.resourceKinds.length);
  });

  it("computes a stable checkpointHash for the same set of versions", () => {
    const dataset = createDemoDataset();
    const first = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "stable-hash"
    });
    const second = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "stable-hash"
    });
    expect(first.checkpoint.checkpointHash).toBe(second.checkpoint.checkpointHash);
  });

  it("the checkpointHash is bound to the name (different name => different hash)", () => {
    const dataset = createDemoDataset();
    const a = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "name-A"
    });
    const b = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "name-B"
    });
    expect(a.checkpoint.checkpointHash).not.toBe(b.checkpoint.checkpointHash);
  });

  it("emits status='sealed' and versionIds matching includedVersions", () => {
    const dataset = createDemoDataset();
    const { checkpoint, includedVersions } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "sealed"
    });
    expect(checkpoint.status).toBe("sealed");
    expect(checkpoint.versionIds).toEqual(includedVersions.map((v) => v.id));
  });

  it("chains checkpointHash to the latest in-scope predecessor", () => {
    const dataset = createDemoDataset();
    const previous = [...dataset.checkpoints]
      .filter((checkpoint) => checkpoint.workspaceId === "ws_demo" && checkpoint.projectId === "proj_serai")
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
    const { checkpoint, includedVersions } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "predecessor-bound"
    });
    expect(checkpoint.previousCheckpointHash).toBe(previous?.checkpointHash);
    expect(checkpoint.checkpointHash).toBe(sha256({
      name: "predecessor-bound",
      versionIds: checkpoint.versionIds,
      contentHashes: includedVersions.map((version) => version.contentHash),
      previousCheckpointHash: previous?.checkpointHash
    }));
  });

  it("returns a receipt with the expected toolName and risk level", () => {
    const dataset = createDemoDataset();
    const { receipt } = createFeatureCheckpoint({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "with-receipt"
    });
    expect(receipt.toolName).toBe("hub_create_checkpoint");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
    expect(receipt.receiptHash).toMatch(SHA256_HEX_PATTERN);
  });
});

describe("planCheckpointRollback", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("throws on an unknown checkpoint id", () => {
    expect(() =>
      planCheckpointRollback({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        checkpointId: "checkpoint_does_not_exist"
      })
    ).toThrow(/Unknown checkpoint for rollback: checkpoint_does_not_exist/);
  });

  it("throws when checkpoint exists but is out-of-scope for the requested project", () => {
    expect(() =>
      planCheckpointRollback({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos", // checkpoint is on proj_serai
        actorId: "agent_codex",
        checkpointId: "checkpoint_v0_skeleton"
      })
    ).toThrow(/Unknown checkpoint for rollback/);
  });

  it("emits requiresApproval=true and the canonical safety block", () => {
    const { plan } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_agent_identity_contract"
    });
    expect(plan.requiresApproval).toBe(true);
    expect(plan.riskLevel).toBe("write");
    expect(plan.safety).toEqual({
      reversible: true,
      deletesCurrentState: false,
      createsRestoreVersions: true,
      secretsBoundary: "snapshot-metadata-only"
    });
  });

  it("classifies an unchanged resource as 'no-op' (current latest matches target id)", () => {
    // The agent_identity checkpoint includes ver_memory_surfaces_v2 which IS the latest.
    const { plan } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_agent_identity_contract"
    });
    const memorySurfaces = plan.actions.find((a) => a.resourceId === "memory_surfaces");
    expect(memorySurfaces).toBeDefined();
    expect(memorySurfaces!.action).toBe("no-op");
    expect(memorySurfaces!.fromVersionId).toBe(memorySurfaces!.toVersionId);
  });

  it("classifies a downgrade target as 'restore' (current version differs from checkpoint)", () => {
    // The v0_skeleton checkpoint references the v1 memory_surfaces; latest is v2.
    const { plan } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    });
    const memorySurfaces = plan.actions.find((a) => a.resourceId === "memory_surfaces");
    expect(memorySurfaces).toBeDefined();
    expect(memorySurfaces!.action).toBe("restore");
    expect(memorySurfaces!.fromVersion).toBe(2);
    expect(memorySurfaces!.toVersion).toBe(1);
    expect(memorySurfaces!.toVersionId).toBe("ver_memory_surfaces_v1");
    expect(memorySurfaces!.fromVersionId).toBe("ver_memory_surfaces_v2");
  });

  it("refuses a checkpoint whose target version is missing without persisting a partial plan", () => {
    // Removing the referenced target removes the evidence needed to plan this checkpoint.
    dataset.resourceVersions = dataset.resourceVersions.filter(
      (v) => v.resourceId !== "session_skeleton"
    );
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(() => planCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    })).toThrow(/^Missing version ver_workflow_skeleton_v1 in rollback scope; checkpoint checkpoint_v0_skeleton evidence is incomplete\.$/);
    expect(store.snapshot()).toEqual(before);
    expect(store.snapshot().receipts).toEqual(before.receipts);
  });

  it("refuses a checkpoint target from another project without persisting a plan", () => {
    // A raw ID lookup must not admit a target outside the rollback's project scope.
    const targetVersion: ResourceVersionRecord = {
      id: "ver_orphan_v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "document",
      resourceId: "doc_orphan",
      resourceName: "Orphan doc",
      version: 1,
      operation: "create",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "h_orphan",
      snapshot: { body: "snapshot" },
      changeSummary: "orphan",
      createdAt: "2026-05-17T11:00:00.000Z"
    };
    dataset.resourceVersions.push(targetVersion);
    const orphanCheckpoint: FeatureCheckpoint = {
      id: "checkpoint_orphan",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      name: "orphan ckpt",
      actorId: "agent_codex",
      status: "sealed",
      resourceKinds: ["document"],
      versionIds: ["ver_orphan_v1"],
      sourceReceiptIds: [],
      checkpointHash: "h",
      createdAt: "2026-05-17T11:01:00.000Z"
    };
    dataset.checkpoints.push(orphanCheckpoint);
    targetVersion.projectId = "proj_avenoxos";
    targetVersion.scope = "project";

    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(() => planCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_orphan"
    })).toThrow(/^Missing version ver_orphan_v1 in rollback scope; checkpoint checkpoint_orphan evidence is incomplete\.$/);
    expect(store.snapshot()).toEqual(before);
    expect(store.snapshot().receipts).toEqual(before.receipts);
  });

  it("returns a receipt with toolName=hub_plan_checkpoint_rollback and risk=write", () => {
    const { receipt } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_agent_identity_contract"
    });
    expect(receipt.toolName).toBe("hub_plan_checkpoint_rollback");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
    expect(receipt.receiptHash).toMatch(SHA256_HEX_PATTERN);
    expect(receipt.outputHash).toMatch(SHA256_HEX_PATTERN);
  });

  it("persists the planned rollback receipt through the store helper", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const result = planCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_agent_identity_contract"
    });

    expect(result.receipt.toolName).toBe("hub_plan_checkpoint_rollback");
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore + 1);
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
  });

  it("attaches the original checkpoint object to the plan", () => {
    const original = dataset.checkpoints.find((c) => c.id === "checkpoint_v0_skeleton");
    if (!original) throw new Error("fixture missing checkpoint_v0_skeleton");
    const { plan } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    });
    expect(plan.checkpoint.id).toBe(original.id);
    expect(plan.checkpoint.versionIds).toEqual(original.versionIds);
  });

  it("produces a realistic action mix for the v0 skeleton checkpoint vs current latest", () => {
    const { plan } = planCheckpointRollback({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    });
    // memory_surfaces and skill_bootstrap moved to v2 → expect 'restore' for both.
    // ctx_prd, mcp_local_tools, tool_memory_write, workflow_skeleton stayed at v1 → 'no-op'.
    const byResource = new Map(plan.actions.map((a) => [a.resourceId, a.action]));
    expect(byResource.get("memory_surfaces")).toBe("restore");
    expect(byResource.get("skill_serai_agent_bootstrap")).toBe("restore");
    expect(byResource.get("ctx_prd")).toBe("no-op");
    expect(byResource.get("mcp_local_tools")).toBe("no-op");
    expect(byResource.get("tool_memory_write")).toBe("no-op");
    expect(byResource.get("session_skeleton")).toBe("no-op");
  });
});

describe("ensureCheckpointRollbackVersions", () => {
  class OnDemandRollbackStore extends InMemoryHubStore {
    constructor(dataset: HubDataset, private readonly sourceVersions: ResourceVersionRecord[]) {
      super(dataset);
    }

    override async ensureResourceVersionsLoaded(versionIds: string[]): Promise<ResourceVersionRecord[]> {
      const requested = new Set(versionIds);
      for (const version of this.sourceVersions) {
        if (requested.has(version.id)) this.appendResourceVersion(version);
      }
      return super.ensureResourceVersionsLoaded(versionIds);
    }
  }

  function headsOnlyDataset(): { heads: HubDataset; allVersions: ResourceVersionRecord[] } {
    const full = createDemoDataset();
    const allVersions = [...full.resourceVersions];
    full.resourceVersions = latestResourceVersions(full.resourceVersions);
    return { heads: full, allVersions };
  }

  it("loads checkpoint-referenced history before planning from a heads-only snapshot", async () => {
    const { heads, allVersions } = headsOnlyDataset();
    const store = new OnDemandRollbackStore(heads, allVersions);

    await ensureCheckpointRollbackVersions(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      checkpointId: "checkpoint_v0_skeleton"
    });
    const { plan } = planCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    });

    expect(plan.actions.some((action) => action.toVersionId === "ver_memory_surfaces_v1")).toBe(true);
  });

  it("loads a plan's old target versions before apply", async () => {
    const full = new InMemoryHubStore(createDemoDataset());
    const plan = planCheckpointRollback({
      dataset: full.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    }).plan;
    const { heads, allVersions } = headsOnlyDataset();
    const store = new OnDemandRollbackStore(heads, allVersions);
    const approval = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub_apply_checkpoint_rollback",
      reason: "approve heads-only rollback",
      riskLevel: "write",
      inputHash: sha256(plan)
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    await ensureCheckpointRollbackVersions(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      plan
    });
    const result = await applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      plan,
      approvedApprovalId: approval.approval.id
    });

    expect(result.restoredVersions.length).toBeGreaterThan(0);
  });

  it("is a no-op without an on-demand method and preserves the unknown-checkpoint error", async () => {
    const dataset = createDemoDataset();
    await expect(ensureCheckpointRollbackVersions({ snapshot: () => dataset }, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      checkpointId: "checkpoint_v0_skeleton"
    })).resolves.toBeUndefined();
    await expect(ensureCheckpointRollbackVersions({ snapshot: () => dataset }, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      checkpointId: "checkpoint_missing"
    })).rejects.toThrow("Unknown checkpoint for rollback: checkpoint_missing");
  });
});

// --- helpers ---

function mkVersion(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
  return {
    id: overrides.id ?? "v_default",
    workspaceId: overrides.workspaceId ?? "ws_demo",
    projectId: overrides.projectId ?? "proj_serai",
    scope: overrides.scope ?? "project",
    resourceKind: (overrides.resourceKind ?? "memory") as VersionedResourceKind,
    resourceId: overrides.resourceId ?? "res_default",
    resourceName: overrides.resourceName ?? "Default name",
    version: overrides.version ?? 1,
    operation: overrides.operation ?? "create",
    status: overrides.status ?? "active",
    actorId: overrides.actorId ?? "agent_codex",
    parentVersionId: overrides.parentVersionId,
    sourceReceiptIds: overrides.sourceReceiptIds ?? [],
    contentHash: overrides.contentHash ?? "hash_default",
    previousContentHash: overrides.previousContentHash,
    snapshot: overrides.snapshot ?? {},
    changeSummary: overrides.changeSummary ?? "summary",
    createdAt: overrides.createdAt ?? "2026-05-17T12:00:00.000Z"
  };
}

describe("applyCheckpointRollbackOnStore (P4.R4 — real undo)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function approvedApproval(store: InMemoryHubStore, plan: ReturnType<typeof planCheckpointRollback>["plan"], reason = "operator-approved rollback") {
    const approval = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub_apply_checkpoint_rollback",
      reason,
      riskLevel: "write",
      inputHash: sha256(plan)
    });
    approval.approval.status = "approved";
    return store.appendApproval(approval.approval);
  }

  function planFor(store: InMemoryHubStore) {
    return planCheckpointRollback({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      checkpointId: "checkpoint_v0_skeleton"
    }).plan;
  }

  function expectApprovalConsumedByRollbackAttempt(store: InMemoryHubStore, approvalId: string, finalReceipt: ToolCallReceipt) {
    const attemptReceiptId = finalReceipt.metadata?.attemptReceiptId;
    expect(typeof attemptReceiptId).toBe("string");
    const attemptReceipt = store.snapshot().receipts.find((receipt) => receipt.id === attemptReceiptId);
    expect(attemptReceipt).toMatchObject({
      toolName: "hub_apply_checkpoint_rollback",
      status: "planned"
    });
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(attemptReceiptId);
  }

  it.each(["memory", "jsonl"] as const)("allocates fresh lineage for overlapping %s rollbacks", async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), "rollback-lineage-"));
    try {
      const store = kind === "memory" ? new InMemoryHubStore(createDemoDataset())
        : new JsonlHubStore(createDemoDataset(), join(directory, "store.jsonl"));
      const plan = planFor(store);
      const firstApproval = approvedApproval(store, plan);
      const secondApproval = approvedApproval(store, plan, "independently approved overlapping rollback");
      expect(secondApproval.id).not.toBe(firstApproval.id);
      const before = structuredClone(store.snapshot().resourceVersions);
      const apply = (approvedApprovalId: string) => applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
        plan, approvedApprovalId
      });
      const results = await Promise.all([apply(firstApproval.id), apply(secondApproval.id)]);
      for (const first of results[0].restoredVersions) {
        const lineage = results.flatMap((result) => result.restoredVersions)
          .filter((row) => row.resourceKind === first.resourceKind && row.resourceId === first.resourceId)
          .sort((left, right) => left.version - right.version);
        const parent = before.filter((row) => row.resourceKind === first.resourceKind && row.resourceId === first.resourceId)
          .sort((left, right) => right.version - left.version)[0]!;
        expect(lineage.map((row) => row.version)).toEqual([parent.version + 1, parent.version + 2]);
        expect(lineage[0]).toMatchObject({ parentVersionId: parent.id, previousContentHash: parent.contentHash });
        expect(lineage[1]).toMatchObject({ parentVersionId: lineage[0]!.id, previousContentHash: lineage[0]!.contentHash });
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a rollback whose gate grant expired before its request deadline", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.requestedAt = "2026-05-30T11:54:00.000Z";
    approval.decidedAt = "2026-05-30T11:55:00.000Z";
    approval.expiresAt = "2026-05-30T13:00:00.000Z";
    approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id
      + " expired at 2026-05-30T12:00:00\\.000Z; request a new rollback approval\\.$"));
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    { decidedAt: "2026-05-30T11:55:00.000Z", deadline: "2026-05-30T12:00:00.000Z" },
    { decidedAt: "not-a-date", deadline: "an invalid deadline" }
  ])("reports $deadline for a gate without a wait deadline", async ({ decidedAt, deadline }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.requestedAt = "2026-05-30T11:54:00.000Z";
    approval.decidedAt = decidedAt;
    approval.expiresAt = undefined;
    approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id + " expired at " + deadline.replaceAll(".", "\\.")
      + "; request a new rollback approval\\.$"));
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    "2026-05-30T11:59:59.999Z",
    "2026-05-30T12:00:00.000Z",
    "not-a-date"
  ])("refuses an expired or malformed rollback approval (%s) without writing anything", async (expiresAt) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.expiresAt = expiresAt;
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id + " expired at " + expiresAt.replaceAll(".", "\\.")
      + "; request a new rollback approval\\.$"));
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    expect(store.snapshot().approvals).toEqual(before.approvals);
  });

  it("caller-supplied now cannot extend an expired approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.expiresAt = "2026-05-30T12:00:00.000Z";
    vi.setSystemTime(new Date("2026-05-30T12:00:00.001Z"));
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id, now: "2026-05-30T11:59:00.000Z"
    })).rejects.toThrow(new RegExp("^Approval " + approval.id
      + " expired at 2026-05-30T12:00:00\\.000Z; request a new rollback approval\\.$"));
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    expect(store.snapshot().approvals).toEqual(before.approvals);
  });

  it("refuses when the store cannot reserve the approval", async () => {
    class ReservationRefusingStore extends InMemoryHubStore {
      override async reserveApprovalConsumption(): Promise<undefined> { return undefined; }
    }
    const store = new ReservationRefusingStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id
      + " could not be reserved \\(expired, revoked or already consumed\\)\\.$"));
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    expect(store.snapshot().approvals).toEqual(before.approvals);
    const attempts = store.snapshot().receipts.slice(before.receipts.length);
    expect(attempts).toEqual([
      expect.objectContaining({ toolName: "hub_apply_checkpoint_rollback", status: "planned" }),
      expect.objectContaining({ toolName: "hub_apply_checkpoint_rollback", status: "failed" })
    ]);
    expect(attempts[1]!.metadata).toMatchObject({ voids: attempts[0]!.id, finalizationStage: "approval_reserve_refused" });
  });

  it("refuses a grant that lapses before reservation acquires authority", async () => {
    class DelayedReservationStore extends InMemoryHubStore {
      override async reserveApprovalConsumption(...args: Parameters<InMemoryHubStore["reserveApprovalConsumption"]>) {
        vi.setSystemTime(new Date("2026-05-30T12:01:00.001Z"));
        return super.reserveApprovalConsumption(...args);
      }
    }
    const store = new DelayedReservationStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.requestedAt = "2026-05-30T11:55:00.000Z";
    approval.decidedAt = "2026-05-30T11:56:00.000Z";
    approval.expiresAt = "2026-05-30T13:00:00.000Z";
    approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id + " could not be reserved \\(expired, revoked or already consumed\\)\\.$"));
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    expect(store.snapshot().approvals).toEqual(before.approvals);
    const receipts = store.snapshot().receipts.slice(before.receipts.length);
    expect(receipts.map((row) => row.status)).toEqual(["planned", "failed"]);
    expect(receipts[1]!.metadata).toMatchObject({ voids: receipts[0]!.id, finalizationStage: "approval_reserve_refused" });
  });

  it.each([
    { acquiredAt: "2026-05-30T12:00:59.999Z", accepted: true },
    { acquiredAt: "2026-05-30T12:01:00.000Z", accepted: false },
    { acquiredAt: "2026-05-30T12:01:00.001Z", accepted: false },
    { acquiredAt: undefined, accepted: false },
    { acquiredAt: "not-a-date", accepted: false }
  ])("validates authoritative reservation time $acquiredAt despite a late response", async ({ acquiredAt, accepted }) => {
    // Model the authoritative consumedAt returned by an asynchronous reservation RPC,
    // separately from the caller's clock and the time its response reaches the store.
    class AuthoritativeReservationStore extends InMemoryHubStore {
      readonly releasedIds: string[] = [];
      override async reserveApprovalConsumption(approvalId: string, reservationId: string) {
        const row = this.snapshot().approvals.find((item) => item.id === approvalId)!;
        row.consumedAt = acquiredAt;
        row.consumptionReservationId = reservationId;
        vi.setSystemTime(new Date("2026-05-30T12:01:00.001Z"));
        return row;
      }
      async releaseApprovalConsumptionReservation(approvalId: string, reservationId: string) {
        this.releasedIds.push(reservationId);
        return super.releaseApprovalConsumption(approvalId, reservationId);
      }
      override releaseApprovalConsumption(): never {
        throw new Error("use the durable reservation release");
      }
    }
    const store = new AuthoritativeReservationStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.requestedAt = "2026-05-30T11:55:00.000Z";
    approval.decidedAt = "2026-05-30T11:56:00.000Z";
    approval.expiresAt = "2026-05-30T13:00:00.000Z";
    approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const before = structuredClone(store.snapshot());
    const applying = applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id, now: "2026-05-30T11:00:00.000Z"
    });
    expect(approvalLifetimeState(approval, Date.now())).toMatchObject({
      kind: "grant", deadline: "2026-05-30T12:01:00.000Z", expired: true
    });
    if (accepted) {
      const result = await applying;
      expect(result.restoredVersions.length).toBeGreaterThan(0);
      expectApprovalConsumedByRollbackAttempt(store, approval.id, result.receipt);
      expect(store.snapshot().approvals.find((row) => row.id === approval.id)?.consumedAt).toBe(acquiredAt);
      expect(store.releasedIds).toEqual([]);
    } else {
      const message = acquiredAt && acquiredAt !== "not-a-date"
        ? " expired at 2026-05-30T12:01:00\\.000Z; request a new rollback approval\\."
        : " could not be reserved \\(expired, revoked or already consumed\\)\\.";
      await expect(applying).rejects.toThrow(new RegExp("^Approval " + approval.id + message + "$"));
      expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
      const held = store.snapshot().approvals.find((row) => row.id === approval.id)!;
      expect(held.consumedAt).toBeUndefined();
      expect(held.consumptionReservationId).toBeUndefined();
      const receipts = store.snapshot().receipts.slice(before.receipts.length);
      expect(receipts.map((row) => row.status)).toEqual(["planned", "failed"]);
      expect(receipts[1]!.metadata).toMatchObject({ voids: receipts[0]!.id, finalizationStage: "approval_reserve_refused" });
      expect(store.releasedIds).toEqual([receipts[0]!.id]);
    }
  });

  it.each((["reserve", "consume"] as const).flatMap((phase) =>
    (["refuse", "throw_before", "throw_after"] as const).map((failure) => ({ phase, failure }))
  ))("audits $phase $failure before restoring", async ({ phase, failure }) => {
    const originalError = new Error("injected rollback approval admission failure");
    class AdmissionFailureStore extends InMemoryHubStore {
      override async reserveApprovalConsumption(approvalId: string, reservationId: string) {
        if (phase === "reserve" && failure === "throw_before") throw originalError;
        if (phase === "reserve" && failure === "refuse") return undefined;
        const row = this.snapshot().approvals.find((item) => item.id === approvalId)!;
        row.consumedAt = new Date().toISOString();
        row.consumptionReservationId = reservationId;
        if (phase === "reserve" && failure === "throw_after") throw originalError;
        return row;
      }
      override consumeApproval(...args: Parameters<InMemoryHubStore["consumeApproval"]>) {
        if (phase === "consume" && failure === "throw_before") throw originalError;
        if (phase === "consume" && failure === "refuse") return undefined;
        const consumed = super.consumeApproval(...args);
        if (phase === "consume" && failure === "throw_after") throw originalError;
        return consumed;
      }
    }
    const store = new AdmissionFailureStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    const before = structuredClone(store.snapshot());
    const applying = applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    });
    if (failure === "refuse") {
      const message = phase === "reserve"
        ? " could not be reserved \\(expired, revoked or already consumed\\)\\."
        : " could not be consumed\\.";
      await expect(applying).rejects.toThrow(new RegExp("^Approval " + approval.id + message + "$"));
    } else {
      await expect(applying).rejects.toBe(originalError);
      expect(originalError.message).toMatch(/^injected rollback approval admission failure$/);
    }
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    const row = store.snapshot().approvals.find((item) => item.id === approval.id)!;
    expect(row.consumedAt).toBeUndefined();
    expect(row.consumedReceiptId).toBeUndefined();
    expect(row.consumptionReservationId).toBeUndefined();
    const receipts = store.snapshot().receipts.slice(before.receipts.length);
    expect(receipts.map((receipt) => receipt.status)).toEqual(["planned", "failed"]);
    expect(receipts[1]!.metadata).toMatchObject({ voids: receipts[0]!.id, finalizationStage: `approval_${phase}_refused` });
  });

  it("pre-validates every restore build before writing an attempt or acquiring authority", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const actions = plan.actions.filter((action) => action.action !== "no-op");
    expect(actions.length).toBeGreaterThan(1);
    const malformed = store.snapshot().resourceVersions.find((row) => row.id === actions[1]!.toVersionId)!;
    malformed.snapshot = { unsupported: 1n };
    const approval = approvedApproval(store, plan);
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(/^Do not know how to serialize a BigInt$/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["refuse", "throw"] as const)("records a %s reservation release while preserving the expiry error", async (releaseFailure) => {
    class ReleaseFailureStore extends InMemoryHubStore {
      override async reserveApprovalConsumption(approvalId: string, reservationId: string) {
        const row = this.snapshot().approvals.find((item) => item.id === approvalId)!;
        row.consumedAt = "2026-05-30T12:01:00.001Z";
        row.consumptionReservationId = reservationId;
        return row;
      }
      async releaseApprovalConsumptionReservation() {
        if (releaseFailure === "throw") throw new Error("injected reservation release failure");
        return undefined;
      }
    }
    const store = new ReleaseFailureStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.requestedAt = "2026-05-30T11:55:00.000Z";
    approval.decidedAt = "2026-05-30T11:56:00.000Z";
    approval.expiresAt = "2026-05-30T13:00:00.000Z";
    approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const before = structuredClone(store.snapshot());
    await expect(applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    })).rejects.toThrow(new RegExp("^Approval " + approval.id + " expired at 2026-05-30T12:01:00\\.000Z; request a new rollback approval\\.$"));
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    const receipts = store.snapshot().receipts.slice(before.receipts.length);
    expect(receipts.map((row) => row.status)).toEqual(["planned", "failed"]);
    expect(receipts[1]!.metadata).toMatchObject({ voids: receipts[0]!.id, approvalReleaseFailed: true });
    expect(store.snapshot().approvals.find((row) => row.id === approval.id)?.consumptionReservationId).toBe(receipts[0]!.id);
  });

  it("finalizes a rollback reservation that outlives the approval", async () => {
    class ExpiringReservationStore extends InMemoryHubStore {
      override async reserveApprovalConsumption(
        approvalId: string, reservationId: string, consumedAt?: string
      ): ReturnType<InMemoryHubStore["reserveApprovalConsumption"]> {
        const reservation = await super.reserveApprovalConsumption(approvalId, reservationId, consumedAt);
        vi.setSystemTime(new Date("2026-05-30T12:10:00.001Z"));
        return reservation;
      }
    }
    const store = new ExpiringReservationStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    approval.expiresAt = "2026-05-30T12:10:00.000Z";
    const result = await applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      plan, approvedApprovalId: approval.id
    });
    expect(Date.now()).toBeGreaterThan(Date.parse(approval.expiresAt));
    expect(result.restoredVersions.length).toBeGreaterThan(0);
    expectApprovalConsumedByRollbackAttempt(store, approval.id, result.receipt);
  });

  it("appends restore versions, does not delete current state, consumes the approval, and rejects reuse", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const restoreActions = plan.actions.filter((action) => action.action !== "no-op");
    expect(restoreActions.length).toBeGreaterThanOrEqual(1);

    const approval = approvedApproval(store, plan);
    const versionsBefore = store.snapshot().resourceVersions.length;

    const result = await applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      plan,
      approvedApprovalId: approval.id
    });

    // One restore version per non-no-op action; no-ops write nothing.
    expect(result.restoredVersions).toHaveLength(restoreActions.length);
    expect(result.restoredVersions.every((version) => version.operation === "restore")).toBe(true);
    expect(store.snapshot().resourceVersions.length).toBe(versionsBefore + restoreActions.length);

    // HARD INVARIANT: push-only — every original from/to version is still present.
    const versionIds = new Set(store.snapshot().resourceVersions.map((version) => version.id));
    for (const action of restoreActions) {
      expect(versionIds.has(action.toVersionId)).toBe(true);
      if (action.fromVersionId) expect(versionIds.has(action.fromVersionId)).toBe(true);
    }

    // The restored snapshot equals the checkpoint target's snapshot.
    const firstAction = restoreActions[0]!;
    const target = store.snapshot().resourceVersions.find((version) => version.id === firstAction.toVersionId)!;
    const restored = result.restoredVersions.find((version) => version.resourceId === firstAction.resourceId)!;
    expect(restored.snapshot).toEqual(target.snapshot);

    // Final receipt + approval consumption through the planned pre-restore attempt receipt.
    expect(result.receipt).toMatchObject({ toolName: "hub_apply_checkpoint_rollback", riskLevel: "write", status: "executed" });
    const consumed = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(consumed?.consumedReceiptId).not.toBe(result.receipt.id);
    expect(consumed?.consumedAt).toBeDefined();
    expectApprovalConsumedByRollbackAttempt(store, approval.id, result.receipt);

    // Reusing the now-consumed approval throws (no second rollback).
    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: approval.id })
    ).rejects.toThrow(/consumed|already/i);
  });

  it("appends the planned consuming receipt BEFORE consuming the approval (Supabase durable-consume precondition, finding #4)", async () => {
    // SupabaseHubStore.consumeApproval only persists the durable consumption when the planned
    // attempt receipt already exists in the dataset; if consume runs before appendReceipt the
    // durable write is silently skipped and the approval reloads reusable after a snapshot/restart.
    // Pin the ordering invariant on a real store via a behavioral probe (same subclass pattern
    // as the T1-15 write-failure test below).
    let receiptPresentAtConsume: boolean | undefined;
    class ConsumeOrderProbeStore extends InMemoryHubStore {
      override consumeApproval(
        approvalId: Parameters<InMemoryHubStore["consumeApproval"]>[0],
        receiptId: Parameters<InMemoryHubStore["consumeApproval"]>[1],
        consumedAt?: Parameters<InMemoryHubStore["consumeApproval"]>[2]
      ): ReturnType<InMemoryHubStore["consumeApproval"]> {
        receiptPresentAtConsume = this.snapshot().receipts.some((receipt) => receipt.id === receiptId);
        return super.consumeApproval(approvalId, receiptId, consumedAt);
      }
    }
    const store = new ConsumeOrderProbeStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);

    const result = await applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      plan,
      approvedApprovalId: approval.id
    });

    expect(receiptPresentAtConsume).toBe(true);
    const consumed = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(consumed?.consumedReceiptId).not.toBe(result.receipt.id);
    expectApprovalConsumedByRollbackAttempt(store, approval.id, result.receipt);
  });

  it("throws on a missing or pending approval and writes nothing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const before = store.snapshot().resourceVersions.length;

    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", plan, approvedApprovalId: "approval_missing" })
    ).rejects.toThrow(/not found|approval/i);
    expect(store.snapshot().resourceVersions.length).toBe(before);

    const pending = createApprovalPlan({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", toolName: "hub_apply_checkpoint_rollback", reason: "pending", riskLevel: "write", input: {} });
    store.appendApproval(pending.approval); // status defaults to pending
    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", plan, approvedApprovalId: pending.approval.id })
    ).rejects.toThrow(/not approved|pending/i);
    expect(store.snapshot().resourceVersions.length).toBe(before);
  });

  it("rejects workspace-global approvals for project-scoped rollback plans", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;
    const approval = createApprovalPlan({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub_apply_checkpoint_rollback",
      reason: "global approval must not authorize project rollback",
      riskLevel: "write",
      inputHash: sha256(plan)
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    await expect(
      applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        plan,
        approvedApprovalId: approval.approval.id
      })
    ).rejects.toThrow(/project scope/i);

    expect(store.snapshot().resourceVersions).toHaveLength(versionsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("honors surface, session, and run bindings on rollback approvals", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;
    const approval = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_rollback_bound",
      runId: "run_rollback_bound",
      toolName: "hub_apply_checkpoint_rollback",
      reason: "bound rollback approval",
      riskLevel: "write",
      inputHash: sha256(plan)
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    await expect(
      applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "mcp",
        sessionId: "session_rollback_bound",
        runId: "run_rollback_bound",
        plan,
        approvedApprovalId: approval.approval.id
      })
    ).rejects.toThrow(/surface/i);
    await expect(
      applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_other",
        runId: "run_rollback_bound",
        plan,
        approvedApprovalId: approval.approval.id
      })
    ).rejects.toThrow(/session/i);
    await expect(
      applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_rollback_bound",
        runId: "run_other",
        plan,
        approvedApprovalId: approval.approval.id
      })
    ).rejects.toThrow(/run/i);

    expect(store.snapshot().resourceVersions).toHaveLength(versionsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();

    const executed = await applyCheckpointRollbackOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_rollback_bound",
      runId: "run_rollback_bound",
      plan,
      approvedApprovalId: approval.approval.id
    });
    expect(executed.receipt.status).toBe("executed");
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).not.toBe(executed.receipt.id);
    expectApprovalConsumedByRollbackAttempt(store, approval.approval.id, executed.receipt);
  });

  it("releases the approval consumption when a durable write fails — no dangling privilege (T1-15)", async () => {
    class VersionWriteFailsStore extends InMemoryHubStore {
      override appendResourceVersion(version: Parameters<InMemoryHubStore["appendResourceVersion"]>[0]): ReturnType<InMemoryHubStore["appendResourceVersion"]> {
        throw new Error("simulated durable write failure");
        return version as never;
      }
    }
    const store = new VersionWriteFailsStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: approval.id })
    ).rejects.toThrow(/simulated durable write failure/);

    // The consumption was released: the approval is reusable, and no restore versions persist.
    const after = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(after?.consumedReceiptId).toBeUndefined();
    expect(after?.consumedAt).toBeUndefined();
    expect(store.snapshot().resourceVersions.length).toBe(versionsBefore);
    const rollbackReceipts = store.snapshot().receipts.slice(receiptsBefore).filter((receipt) => receipt.toolName === "hub_apply_checkpoint_rollback");
    expect(rollbackReceipts).toHaveLength(1);
    expect(rollbackReceipts[0]?.status).toBe("planned");
  });

  it("fails closed with reconciliation evidence when a backend cannot release a finalized consume", async () => {
    class FinalizedReleaseRefusingStore extends InMemoryHubStore {
      override appendResourceVersion(): never {
        throw new Error("simulated sqlite-style version failure");
      }

      override releaseApprovalConsumption(): undefined {
        return undefined;
      }
    }
    const store = new FinalizedReleaseRefusingStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);

    await expect(
      applyCheckpointRollbackOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        plan,
        approvedApprovalId: approval.id
      })
    ).rejects.toThrow(/wrote no complete restore set.*remains consumed.*Do not retry.*inspect partial version history/s);

    const after = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(after?.consumedReceiptId).toBeDefined();
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_apply_checkpoint_rollback"))
      .toEqual([expect.objectContaining({ status: "planned" })]);
  });

  it("pins the terminal outcome when the final executed receipt append fails after restore versions land", async () => {
    class FinalReceiptFailsStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        if (receipt.metadata?.finalizationStage === "final") throw new Error("simulated final receipt failure");
        return super.appendReceipt(receipt);
      }
    }
    const store = new FinalReceiptFailsStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: approval.id })
    ).rejects.toThrow(/restore version\(s\).*final executed receipt could not be appended.*approval remains consumed/s);

    // The restore versions APPLIED — this failure is post-mutation, and versions are append-only.
    const versionsAdded = store.snapshot().resourceVersions.length - versionsBefore;
    expect(versionsAdded).toBeGreaterThan(0);
    // The approval stays consumed: its one-use action DID apply; releasing it would license a double-apply.
    const after = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(after?.consumedReceiptId).toBeDefined();
    // The WORM chain does not end at "planned": a failed-finalization receipt pins the terminal outcome.
    const rollbackReceipts = store.snapshot().receipts.slice(receiptsBefore).filter((receipt) => receipt.toolName === "hub_apply_checkpoint_rollback");
    expect(rollbackReceipts.map((receipt) => receipt.status)).toEqual(["planned", "failed"]);
    const failed = rollbackReceipts[1]!;
    expect(failed.metadata).toMatchObject({
      finalizationStage: "final_receipt_failed",
      attemptReceiptId: rollbackReceipts[0]!.id,
      finalizationError: "simulated final receipt failure"
    });
    expect(failed.metadata?.restoredVersionIds).toHaveLength(versionsAdded);
    expect(after?.consumedReceiptId).toBe(rollbackReceipts[0]!.id);
  });

  it("still reports the applied rollback when even the failed-finalization receipt cannot be appended", async () => {
    class TerminalReceiptsFailStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        const stage = receipt.metadata?.finalizationStage;
        if (stage === "final" || stage === "final_receipt_failed") throw new Error("receipt chain unwritable");
        return super.appendReceipt(receipt);
      }
    }
    const store = new TerminalReceiptsFailStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: approval.id })
    ).rejects.toThrow(/could not be appended \(receipt chain unwritable\).*do not re-apply the plan/s);

    // Versions applied, approval consumed, and the chain holds only the planned attempt — the
    // thrown error is the reconciliation record when the WORM chain is unwritable.
    expect(store.snapshot().resourceVersions.length).toBeGreaterThan(versionsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBeDefined();
    const rollbackReceipts = store.snapshot().receipts.slice(receiptsBefore).filter((receipt) => receipt.toolName === "hub_apply_checkpoint_rollback");
    expect(rollbackReceipts.map((receipt) => receipt.status)).toEqual(["planned"]);
  });

  it("registers a flush-settlement void for the final executed receipt on capable stores", async () => {
    class VoidCapableStore extends InMemoryHubStore {
      voidRegistrations: Array<{ receipt: ToolCallReceipt; voidReason: string; compensate?: () => void }> = [];
      enqueueReceiptVoidOnFailure(input: { receipt: ToolCallReceipt; voidReason: string; compensate?: () => void }): void {
        this.voidRegistrations.push(input);
      }
    }
    const store = new VoidCapableStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);

    const result = await applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: approval.id });

    // On an enqueue-and-flush store the executed receipt's durable insert can still fail at
    // flush; the registered settlement voids it so the durable chain never silently asserts
    // a completed rollback. No compensate closure: versions are append-only history.
    expect(store.voidRegistrations).toHaveLength(1);
    expect(store.voidRegistrations[0]!.receipt.id).toBe(result.receipt.id);
    expect(store.voidRegistrations[0]!.voidReason).toBe("checkpoint-rollback-durable-write-failed");
    expect(store.voidRegistrations[0]!.compensate).toBeUndefined();
  });

  it("rejects a tampered plan that claims to delete current state (never self-approves)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const approval = approvedApproval(store, plan);
    // The safety literals are typed false/true; a tampered wire plan is untyped, so the
    // runtime guard is what protects us. Double-cast to construct the tampered object.
    const tampered = { ...plan, safety: { ...plan.safety, deletesCurrentState: true } } as unknown as typeof plan;
    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", plan: tampered, approvedApprovalId: approval.id })
    ).rejects.toThrow(/safety/i);
    // Nothing written; the approval is NOT consumed.
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("rejects an approval issued for another tool or another rollback plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    const wrongTool = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub_record_memory",
      reason: "not a rollback approval",
      riskLevel: "write",
      inputHash: sha256(plan)
    });
    wrongTool.approval.status = "approved";
    store.appendApproval(wrongTool.approval);
    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: wrongTool.approval.id })
    ).rejects.toThrow(/issued for hub_record_memory/);

    const wrongPlan = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub_apply_checkpoint_rollback",
      reason: "different rollback approval",
      riskLevel: "write",
      inputHash: sha256({ checkpointId: plan.checkpoint.id, actions: [] })
    });
    wrongPlan.approval.status = "approved";
    store.appendApproval(wrongPlan.approval);
    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan, approvedApprovalId: wrongPlan.approval.id })
    ).rejects.toThrow(/not bound to this rollback plan/);

    expect(store.snapshot().resourceVersions).toHaveLength(versionsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("validates every rollback target before writing the executed receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = planFor(store);
    const actionIndex = plan.actions.findIndex((action) => action.action !== "no-op");
    expect(actionIndex).toBeGreaterThanOrEqual(0);
    const tampered = {
      ...plan,
      actions: plan.actions.map((action, index) => index === actionIndex ? { ...action, toVersionId: "ver_missing" } : action)
    } as typeof plan;
    const approval = approvedApproval(store, tampered);
    const versionsBefore = store.snapshot().resourceVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(
      applyCheckpointRollbackOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", plan: tampered, approvedApprovalId: approval.id })
    ).rejects.toThrow(/not part of checkpoint|not found in rollback scope/);

    expect(store.snapshot().resourceVersions).toHaveLength(versionsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBeUndefined();
  });
});

describe("version chronology and checkpoint evidence boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-11T22:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  function record(id: string, createdAt: string, version = 1): ResourceVersionRecord {
    return { ...createResourceVersion({
      dataset: createDemoDataset(), ...scope, resourceKind: "skill", resourceId: "boundary_skill",
      resourceName: "Boundary skill", snapshot: { draftContent: id }, changeSummary: id
    }).version, id, createdAt, version };
  }

  it("orders valid submillisecond instants before applying the sequence and ID ties", () => {
    const older = record("z_older", "2026-06-11T12:00:00.000400Z", 99);
    const newer = record("A_newer", "2026-06-11T14:00:00.000500+02:00", 1);
    for (const versions of [[older, newer], [newer, older]]) {
      const dataset = createDemoDataset();
      dataset.resourceVersions = versions;
      expect(listResourceVersions(dataset, scope.workspaceId, scope.projectId).map((v) => v.id)).toEqual([newer.id, older.id]);
      expect(latestResourceVersions(versions.map((v) => ({ ...v, version: 1 })))[0]?.id).toBe(newer.id);
    }
  });

  it("uses binary descending IDs for equal sequence and exact instant in both input permutations", () => {
    const upper = record("A_history", "2026-06-11T12:00:00.000500Z");
    const lower = record("a_history", "2026-06-11T14:00:00.000500+02:00");
    for (const versions of [[upper, lower], [lower, upper]]) {
      const dataset = createDemoDataset();
      dataset.resourceVersions = versions;
      expect(listResourceVersions(dataset, scope.workspaceId, scope.projectId).map((v) => v.id)).toEqual([lower.id, upper.id]);
      expect(latestResourceVersions(versions)[0]?.id).toBe(lower.id);
    }
  });

  it("keeps malformed timestamp evidence below a valid pre-epoch instant instead of inventing epoch zero", () => {
    const malformed = record("z_unknown", "not-an-instant");
    const known = record("A_known", "1960-01-01T00:00:00Z");
    for (const versions of [[malformed, known], [known, malformed]]) {
      const dataset = createDemoDataset();
      dataset.resourceVersions = versions;
      expect(listResourceVersions(dataset, scope.workspaceId, scope.projectId).map((v) => v.id)).toEqual([known.id, malformed.id]);
      expect(latestResourceVersions(versions)[0]?.id).toBe(known.id);
    }
  });

  it("keeps checkpoint ancestry at the newest exact instant regardless of snapshot order", () => {
    const dataset = createDemoDataset();
    dataset.checkpoints = [];
    const first = createFeatureCheckpoint({ dataset, ...scope, name: "earlier" }).checkpoint;
    const second = createFeatureCheckpoint({ dataset, ...scope, name: "later" }).checkpoint;
    first.createdAt = "2026-06-11T12:00:00.000400Z";
    second.createdAt = "2026-06-11T14:00:00.000500+02:00";
    for (const checkpoints of [[first, second], [second, first]]) {
      dataset.checkpoints = checkpoints;
      expect(listCheckpoints(dataset, scope.workspaceId, scope.projectId).map((v) => v.id)).toEqual([second.id, first.id]);
      expect(createFeatureCheckpoint({ dataset, ...scope, name: "next" }).checkpoint.previousCheckpointHash).toBe(second.checkpointHash);
    }
  });

  it("refuses an incomplete checkpoint instead of appending a successful partial plan receipt", () => {
    const dataset = createDemoDataset();
    const checkpoint = createFeatureCheckpoint({ dataset, ...scope, name: "missing-evidence" }).checkpoint;
    expect(checkpoint.versionIds.length).toBeGreaterThan(1);
    dataset.checkpoints.push(checkpoint);
    dataset.resourceVersions = dataset.resourceVersions.filter((v) => v.id !== checkpoint.versionIds[0]);
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(() => planCheckpointRollbackOnStore(store, { ...scope, checkpointId: checkpoint.id })).toThrow(/missing|unavailable|incomplete/i);
    expect(store.snapshot()).toEqual(before);
  });

  it.each([null, undefined])("refuses unavailable checkpoint targets (%s), not a successful zero-count rollback", (versionIds) => {
    const dataset = createDemoDataset();
    const checkpoint = createFeatureCheckpoint({ dataset, ...scope, name: "damaged-target-list" }).checkpoint;
    Object.assign(checkpoint, { versionIds });
    dataset.checkpoints.push(checkpoint);
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(() => planCheckpointRollbackOnStore(store, { ...scope, checkpointId: checkpoint.id })).toThrow();
    expect(store.snapshot()).toEqual(before);
  });

  it("preserves a genuinely empty checkpoint as distinct from unavailable target evidence", () => {
    const dataset = createDemoDataset();
    dataset.resourceVersions = [];
    dataset.checkpoints = [];
    const checkpoint = createFeatureCheckpoint({ dataset, ...scope, name: "explicit-empty" }).checkpoint;
    expect(checkpoint.versionIds).toEqual([]);
    dataset.checkpoints.push(checkpoint);
    expect(planCheckpointRollback({ dataset, ...scope, checkpointId: checkpoint.id }).plan.actions).toEqual([]);
  });
});

describe("skill lineage exact history order", () => {
  it("uses sequence first, then exact instant, then binary descending ID", () => {
    const head = mkVersion({ resourceKind: "skill", id: "head", version: 3, createdAt: "2026-06-11T00:00:00Z" });
    const old = mkVersion({ resourceKind: "skill", id: "z_old", version: 2, createdAt: "2026-06-11T12:00:00.000400Z" });
    const upper = mkVersion({ resourceKind: "skill", id: "A_new", version: 2, createdAt: "2026-06-11T12:00:00.000500Z" });
    const lower = mkVersion({ resourceKind: "skill", id: "a_new", version: 2, createdAt: "2026-06-11T14:00:00.000500+02:00" });
    for (const rows of [[old, upper, lower, head], [head, lower, upper, old]]) {
      expect(newestSkillVersionsFirst(rows).map((v) => v.id)).toEqual([head.id, lower.id, upper.id, old.id]);
    }
  });
});
