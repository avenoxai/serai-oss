import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createApprovalPlan } from "../src/approvals.js";
import { getDefaultPolicyEngine, setDefaultPolicyEngine, type PolicyEngine } from "../src/policy.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  audienceIsBroader,
  canMutateResource,
  canReadResource,
  computeCanonicalKey,
  createResourceMarking,
  createResourceShareGrant,
  defaultAudienceForNewResource,
  evaluateResourcePromotion,
  findResourceMarking,
  isShareGrantActive,
  permissionCovers,
  receiptVisibilityTier,
  redactReceiptForTier,
  resolveResourceMarking,
  resolveResourceViewer,
  resolveResourceViewerByOwner,
  resolveShareTarget,
  resolveSkillContribution,
  resourceAudiences,
  shareableResourceKinds,
  shareGrantTtlMs,
  toAudience,
  toLegacyScope,
  type ResourceViewer
} from "../src/sharing.js";
import * as sharingBarrel from "../src/sharing.js";
import type { ResourceContributor, ResourceMarking, ToolCallReceipt } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const SEAT_A = "user_avenox";
const SEAT_B = "user_reader";

function marking(overrides: Partial<ResourceMarking> & Pick<ResourceMarking, "audience">): ResourceMarking {
  return createResourceMarking({
    workspaceId: WORKSPACE,
    resourceKind: "memory",
    resourceId: "res_1",
    audience: overrides.audience,
    maxAudience: overrides.maxAudience,
    seatOwnerId: overrides.seatOwnerId,
    crewId: overrides.crewId,
    projectId: overrides.projectId
  });
}

function viewer(overrides: Partial<ResourceViewer>): ResourceViewer {
  return { workspaceId: WORKSPACE, ...overrides };
}

describe("audience constants + shim", () => {
  it("exposes the 4-axis audience order", () => {
    expect(resourceAudiences).toEqual(["seat-private", "seat-crew", "project-shared", "workspace-shared"]);
  });

  it("lists the shareable resource kinds", () => {
    expect(shareableResourceKinds).toContain("memory");
    expect(shareableResourceKinds).toContain("skill");
    expect(shareableResourceKinds).toContain("receipt");
    expect(shareableResourceKinds).toContain("document");
  });

  it("defaults new agent-created resources to seat-private", () => {
    expect(defaultAudienceForNewResource()).toBe("seat-private");
  });

  it("maps legacy scope to audience and back", () => {
    expect(toAudience("global")).toBe("workspace-shared");
    expect(toAudience("project")).toBe("project-shared");
    expect(toLegacyScope("workspace-shared")).toBe("global");
    expect(toLegacyScope("project-shared")).toBe("project");
    expect(toLegacyScope("seat-private")).toBe("global");
    expect(toLegacyScope("seat-private", { projectId: PROJECT })).toBe("project");
  });

  it("ranks audience breadth", () => {
    expect(audienceIsBroader("project-shared", "seat-private")).toBe(true);
    expect(audienceIsBroader("seat-private", "workspace-shared")).toBe(false);
  });

  it("orders read/use/raw-io separately from write mutation grants", () => {
    expect(permissionCovers("use", "read")).toBe(true);
    expect(permissionCovers("raw-io", "use")).toBe(true);
    expect(permissionCovers("write", "read")).toBe(true);
    expect(permissionCovers("write", "use")).toBe(true);
    expect(permissionCovers("write", "raw-io")).toBe(false);
    expect(permissionCovers("raw-io", "write")).toBe(false);
    expect(permissionCovers("read", "raw-io")).toBe(false);
  });
});

describe("resolveResourceMarking dual-read", () => {
  it("returns the explicit marking when present", () => {
    const explicit = marking({ audience: "project-shared", projectId: PROJECT });
    const resolved = resolveResourceMarking({ resourceMarkings: [explicit], resourceMarkingHorizons: [] }, { workspaceId: WORKSPACE, scope: "project", projectId: PROJECT }, "memory", "res_1");
    expect(resolved.id).toBe(explicit.id);
    expect(resolved.audience).toBe("project-shared");
  });

  it("synthesizes a marking from the legacy scope when unmarked", () => {
    const resolved = resolveResourceMarking({ resourceMarkings: [], resourceMarkingHorizons: [] }, { workspaceId: WORKSPACE, scope: "global" }, "memory", "legacy_mem");
    expect(resolved.audience).toBe("workspace-shared");
    expect(resolved.id).toContain("legacy_");
  });
});

describe("canReadResource", () => {
  it("lets the owning seat read its own seat-private resource (any surface)", () => {
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    // non-privileged same-owner viewer still reads (auto-share across the human's surfaces)
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_A, role: "editor" }) })).toBe(true);
  });

  it("hides a seat-private resource from a different non-privileged seat", () => {
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer" }) })).toBe(false);
  });

  it("lets admins/owners read cross-seat private resources (admin opt-in semantics)", () => {
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "admin" }) })).toBe(true);
  });

  it("shares workspace-shared resources with every same-workspace viewer", () => {
    const m = marking({ audience: "workspace-shared" });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer" }) })).toBe(true);
  });

  it("scopes project-shared resources to the matching project", () => {
    const m = marking({ audience: "project-shared", projectId: PROJECT });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer", projectId: PROJECT }) })).toBe(true);
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer", projectId: "proj_other" }) })).toBe(false);
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "admin", projectId: "proj_other" }) })).toBe(true);
  });

  it("blocks privileged and grant fallback through a seat-private ceiling while preserving active owner access", () => {
    const m = marking({ audience: "seat-private", maxAudience: "seat-private", seatOwnerId: SEAT_A });
    const ownedByAnotherSeat = marking({ audience: "seat-private", maxAudience: "seat-private", seatOwnerId: SEAT_B });
    const readGrant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: m.resourceId,
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "read",
      grantedBy: SEAT_A,
      now: "2026-06-21T00:00:00.000Z"
    });
    const writeGrant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: m.resourceId,
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "write",
      grantedBy: SEAT_A,
      now: "2026-06-21T00:00:00.000Z"
    });
    const checkedAt = new Date("2026-06-21T00:01:00.000Z");

    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "admin" }), now: checkedAt })).toBe(false);
    expect(canReadResource({ marking: ownedByAnotherSeat, viewer: viewer({ ownerId: SEAT_A, role: "owner" }), now: checkedAt })).toBe(true);
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_A, role: "editor" }), now: checkedAt })).toBe(true);
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer" }), grants: [readGrant], now: checkedAt })).toBe(false);

    expect(canMutateResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "admin" }), now: checkedAt })).toBe(false);
    expect(canMutateResource({ marking: ownedByAnotherSeat, viewer: viewer({ ownerId: SEAT_A, role: "owner" }), now: checkedAt })).toBe(true);
    expect(canMutateResource({ marking: m, viewer: viewer({ ownerId: SEAT_A, role: "editor" }), now: checkedAt })).toBe(true);
    expect(canMutateResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "editor" }), grants: [writeGrant], now: checkedAt })).toBe(false);
  });

  it("shares seat-crew resources with crew members", () => {
    const m = marking({ audience: "seat-crew", crewId: "crew_1", seatOwnerId: SEAT_A });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer", crewIds: ["crew_1"] }) })).toBe(true);
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer", crewIds: ["crew_other"] }) })).toBe(false);
  });

  it("requires an explicit grant for raw-io of a shared resource", () => {
    const m = marking({ audience: "workspace-shared" });
    expect(canReadResource({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "editor" }), requiredPermission: "raw-io" })).toBe(false);
  });

  it("requires ownership, privilege, or an explicit write grant for mutations", () => {
    const m = marking({ audience: "project-shared", projectId: PROJECT, seatOwnerId: SEAT_A });
    const editor = viewer({ ownerId: SEAT_B, role: "editor", projectId: PROJECT });
    const admin = viewer({ ownerId: SEAT_B, role: "admin", projectId: PROJECT });
    const rawGrant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: m.resourceId,
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "raw-io",
      grantedBy: SEAT_A
    });
    const writeGrant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: m.resourceId,
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "write",
      grantedBy: SEAT_A
    });

    expect(canMutateResource({ marking: m, viewer: viewer({ ownerId: SEAT_A, role: "editor", projectId: PROJECT }) })).toBe(true);
    expect(canMutateResource({ marking: m, viewer: admin })).toBe(true);
    expect(canMutateResource({ marking: m, viewer: editor })).toBe(false);
    expect(canMutateResource({ marking: m, viewer: editor, grants: [rawGrant] })).toBe(false);
    expect(canMutateResource({ marking: m, viewer: editor, grants: [writeGrant] })).toBe(true);
  });

  it("denies cross-workspace reads without a grant", () => {
    const m = marking({ audience: "workspace-shared" });
    expect(canReadResource({ marking: m, viewer: { workspaceId: "ws_other", ownerId: "user_x", role: "admin" } })).toBe(false);
  });
});

describe("share grants (cross-org / cross-seat TTL overlay)", () => {
  it("uses 7d TTL for read/use/write and 24h for raw-io", () => {
    expect(shareGrantTtlMs.read).toBe(7 * 24 * 60 * 60 * 1000);
    expect(shareGrantTtlMs.use).toBe(7 * 24 * 60 * 60 * 1000);
    expect(shareGrantTtlMs.write).toBe(7 * 24 * 60 * 60 * 1000);
    expect(shareGrantTtlMs["raw-io"]).toBe(24 * 60 * 60 * 1000);
  });

  it("grants cross-org read while active and denies once expired", () => {
    const t0 = new Date("2026-05-21T00:00:00.000Z");
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "res_1",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      grantedBy: SEAT_A,
      ttlMs: 60 * 60 * 1000,
      now: t0.toISOString()
    });
    const crossOrgViewer: ResourceViewer = { workspaceId: "ws_other", ownerId: "user_x", role: "viewer" };

    const active = new Date(t0.getTime() + 30 * 60 * 1000);
    expect(isShareGrantActive(grant, active)).toBe(true);
    expect(canReadResource({ marking: m, viewer: crossOrgViewer, grants: [grant], now: active })).toBe(true);

    const expired = new Date(grant.expiresAt);
    expect(canReadResource({ marking: m, viewer: crossOrgViewer, grants: [grant], now: new Date(expired.getTime() - 1) })).toBe(true);
    expect(isShareGrantActive(grant, expired)).toBe(false);
    expect(canReadResource({ marking: m, viewer: crossOrgViewer, grants: [grant], now: expired })).toBe(false);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["zero", 0],
    ["negative", -30 * 60 * 1000]
  ])("rejects a %s ttlMs instead of minting a broken or born-expired grant", (_label, ttlMs) => {
    expect(() =>
      createResourceShareGrant({
        workspaceId: WORKSPACE,
        resourceKind: "memory",
        resourceId: "res_1",
        granteeWorkspaceId: "ws_other",
        permission: "read",
        grantedBy: SEAT_A,
        ttlMs
      })
    ).toThrow(/^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/);
  });

  it("rejects an invalid store grant before appending an executed receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    expect(() => store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      ttlMs: 0
    })).toThrow(/^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/);
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.snapshot().resourceShareGrants).toEqual(before.resourceShareGrants);
  });

  it("clamps the TTL to a 30-day maximum", () => {
    const t0 = new Date("2026-05-21T00:00:00.000Z");
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "res_1",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      grantedBy: SEAT_A,
      ttlMs: 90 * 24 * 60 * 60 * 1000,
      now: t0.toISOString()
    });
    const ttl = Date.parse(grant.expiresAt) - t0.getTime();
    expect(ttl).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("treats revoked grants as inactive", () => {
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "res_1",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      grantedBy: SEAT_A
    });
    const revoked = { ...grant, status: "revoked" as const, revokedAt: new Date().toISOString() };
    expect(isShareGrantActive(revoked)).toBe(false);
  });
});

describe("receipt visibility tiers", () => {
  const baseReceipt: ToolCallReceipt = {
    id: "receipt_x",
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: "agent_codex",
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: "input_hash_secret",
    outputHash: "output_hash_secret",
    status: "executed",
    startedAt: "2026-05-21T00:00:00.000Z",
    completedAt: "2026-05-21T00:00:01.000Z",
    receiptHash: "receipt_hash"
  };

  it("gives the owning seat raw-io and others a redacted tier", () => {
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    expect(receiptVisibilityTier({ marking: m, viewer: viewer({ ownerId: SEAT_A, role: "editor" }) })).toBe("raw-io");
    expect(receiptVisibilityTier({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "viewer" }) })).toBe("envelope");
  });

  it.each([
    ["same owner in a foreign workspace", { workspaceId: "ws_foreign", ownerId: SEAT_A, role: "editor" as const }],
    ["same owner without an active role", { ownerId: SEAT_A }],
    ["another seat in the owning workspace", { ownerId: SEAT_B, role: "viewer" as const }]
  ] as const)("does not expose private receipt substance to %s", (_label, viewerInput) => {
    const m = marking({ audience: "seat-private", seatOwnerId: SEAT_A });
    const v = viewer(viewerInput);
    const tier = receiptVisibilityTier({ marking: m, viewer: v });
    expect(canReadResource({ marking: m, viewer: v })).toBe(false);
    expect(tier).toBe("envelope");
    const projected = redactReceiptForTier(baseReceipt, tier);
    expect(projected.inputHash).toBeUndefined();
    expect(projected.outputHash).toBeUndefined();
    expect(projected.actorId).toBeUndefined();
  });

  it("expires an explicitly granted raw-io projection at the exact deadline", () => {
    const m = createResourceMarking({
      workspaceId: WORKSPACE,
      resourceKind: "receipt",
      resourceId: baseReceipt.id,
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "receipt",
      resourceId: baseReceipt.id,
      granteeWorkspaceId: "ws_foreign",
      granteeOwnerId: SEAT_A,
      permission: "raw-io",
      grantedBy: SEAT_A,
      ttlMs: 1_000,
      now: baseReceipt.startedAt
    });
    // Matching owner identity outside the owning workspace still requires a live grant.
    const v = viewer({ workspaceId: "ws_foreign", ownerId: SEAT_A });
    const expires = Date.parse(grant.expiresAt);
    expect(receiptVisibilityTier({ marking: m, viewer: v, grants: [grant], now: new Date(expires - 1) })).toBe("raw-io");
    const tier = receiptVisibilityTier({ marking: m, viewer: v, grants: [grant], now: new Date(expires) });
    expect(tier).toBe("envelope");
    expect(redactReceiptForTier(baseReceipt, tier).outputHash).toBeUndefined();
    expect(receiptVisibilityTier({
      marking: m,
      viewer: { ...v, ownerId: SEAT_B },
      grants: [grant],
      now: new Date(expires - 1)
    })).toBe("envelope");
  });

  it("gives shared (non-owner) viewers a summary tier", () => {
    const m = marking({ audience: "workspace-shared" });
    expect(receiptVisibilityTier({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "editor" }) })).toBe("summary");
  });

  it("upgrades to raw-io with an explicit raw-io grant", () => {
    const m = marking({ audience: "workspace-shared" });
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "res_1",
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "raw-io",
      grantedBy: SEAT_A
    });
    expect(receiptVisibilityTier({ marking: m, viewer: viewer({ ownerId: SEAT_B, role: "editor" }), grants: [grant] })).toBe("raw-io");
  });

  it("does not let legacy raw-io grants pierce a max-audience ceiling", () => {
    const m = marking({ audience: "seat-private", maxAudience: "seat-private", seatOwnerId: SEAT_A });
    const grant = createResourceShareGrant({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "res_1",
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "raw-io",
      grantedBy: SEAT_A
    });
    const crossSeatViewer = viewer({ ownerId: SEAT_B, role: "editor" });

    expect(canReadResource({ marking: m, viewer: crossSeatViewer, grants: [grant] })).toBe(false);
    expect(receiptVisibilityTier({ marking: m, viewer: crossSeatViewer, grants: [grant] })).toBe("envelope");
  });

  it("redacts input/output hashes from the envelope but keeps them in raw-io", () => {
    const envelope = redactReceiptForTier(baseReceipt, "envelope");
    expect(envelope.inputHash).toBeUndefined();
    expect(envelope.outputHash).toBeUndefined();
    expect(envelope.toolName).toBe("github.push_branch");

    const summary = redactReceiptForTier(baseReceipt, "summary");
    expect(summary.inputHash).toBe("input_hash_secret");

    const raw = redactReceiptForTier(baseReceipt, "raw-io");
    expect(raw.outputHash).toBe("output_hash_secret");
  });
});

describe("evaluateResourcePromotion (policy-gated)", () => {
  it("allows an editor to promote a memory to project-shared", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "res_1",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
    expect(result.decision).toBe("allow");
  });

  it("blocks a viewer from promoting", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_readonly",
      actorRole: "viewer",
      resourceKind: "memory",
      resourceId: "res_1",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
    expect(result.decision).toBe("block");
  });

  it("requires approval for a non-admin promoting to workspace-shared", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "res_1",
      fromAudience: "seat-private",
      toAudience: "workspace-shared"
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.requiresApproval).toBe(true);
  });

  it("lets an admin promote straight to workspace-shared", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      actorRole: "admin",
      resourceKind: "memory",
      resourceId: "res_1",
      fromAudience: "seat-private",
      toAudience: "workspace-shared"
    });
    expect(result.decision).toBe("allow");
  });

  it("role-gates kinds without a Cedar write action (tool)", () => {
    const allowed = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      actorRole: "editor",
      resourceKind: "tool",
      resourceId: "tool_x",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
    expect(allowed.decision).toBe("allow");
    const blocked = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      actorId: "agent_readonly",
      actorRole: "viewer",
      resourceKind: "tool",
      resourceId: "tool_x",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
    expect(blocked.decision).toBe("block");
  });
});

describe("computeCanonicalKey", () => {
  it("is deterministic and order-independent for tool/compat/support lists", () => {
    const a = computeCanonicalKey({
      name: "Repo Skeleton Completion",
      triggerReason: "Repeated end-to-end setup",
      toolSequence: ["hub_get_context", "hub_request_approval"],
      compatibility: ["codex", "claude-code"],
      supportFiles: ["references/notes.md"]
    });
    const b = computeCanonicalKey({
      name: "repo-skeleton-completion",
      triggerReason: "  repeated end-to-end setup  ",
      toolSequence: ["hub_request_approval", "hub_get_context"],
      compatibility: ["claude-code", "codex"],
      supportFiles: ["references/notes.md"]
    });
    expect(a).toBe(b);
  });

  it("changes when the trigger or tool-sequence changes", () => {
    const base = computeCanonicalKey({ name: "x", triggerReason: "a", toolSequence: ["t1"] });
    const changed = computeCanonicalKey({ name: "x", triggerReason: "b", toolSequence: ["t1"] });
    expect(base).not.toBe(changed);
  });
});

describe("resolveSkillContribution (evidence-first de-dup)", () => {
  const baseInput = {
    workspaceId: WORKSPACE,
    proposedResourceId: "skill_new",
    canonicalKey: "key_1",
    contributorOwnerId: SEAT_A,
    existingContributors: [] as ResourceContributor[]
  };

  it("creates a new umbrella when no contributor matches", () => {
    const result = resolveSkillContribution({ ...baseInput, contentHash: "hash_a" });
    expect(result.action).toBe("new-umbrella");
    expect(result.targetResourceId).toBe("skill_new");
    expect(result.contributor.contributionKind).toBe("author");
  });

  it("attaches a co-author for an exact contentHash duplicate", () => {
    const existing: ResourceContributor = {
      id: "c1",
      workspaceId: WORKSPACE,
      resourceKind: "skill",
      resourceId: "skill_existing",
      canonicalKey: "key_1",
      contributorOwnerId: SEAT_A,
      contentHash: "hash_a",
      contributionKind: "author",
      sourceReceiptIds: [],
      createdAt: "2026-05-21T00:00:00.000Z"
    };
    const result = resolveSkillContribution({ ...baseInput, contentHash: "hash_a", contributorOwnerId: SEAT_B, existingContributors: [existing] });
    expect(result.action).toBe("attach");
    expect(result.targetResourceId).toBe("skill_existing");
    expect(result.contributor.contributorOwnerId).toBe(SEAT_B);
  });

  it("creates a variant for same canonicalKey + different content (no overwrite)", () => {
    const existing: ResourceContributor = {
      id: "c1",
      workspaceId: WORKSPACE,
      resourceKind: "skill",
      resourceId: "skill_existing",
      canonicalKey: "key_1",
      contributorOwnerId: SEAT_A,
      contentHash: "hash_a",
      contributionKind: "author",
      sourceReceiptIds: [],
      createdAt: "2026-05-21T00:00:00.000Z"
    };
    const result = resolveSkillContribution({ ...baseInput, contentHash: "hash_b", contributorOwnerId: SEAT_B, parentVersionId: "ver_1", existingContributors: [existing] });
    expect(result.action).toBe("variant");
    expect(result.targetResourceId).toBe("skill_existing");
    expect(result.contributor.contributionKind).toBe("variant");
    expect(result.contributor.parentVersionId).toBe("ver_1");
  });

  it("surfaces a merge-review for semantic-similar but different keys", () => {
    const result = resolveSkillContribution({
      ...baseInput,
      canonicalKey: "key_2",
      contentHash: "hash_c",
      embedding: [1, 0, 0],
      candidateEmbeddings: [{ resourceId: "skill_close", embedding: [0.9, 0.1, 0] }],
      mergeThreshold: 0.8,
      duplicateThreshold: 0.999,
      existingContributors: []
    });
    expect(result.action).toBe("merge-review");
    expect(result.targetResourceId).toBe("skill_close");
    expect(result.contributor.contributionKind).toBe("merge");
  });
});

describe("InMemoryHubStore multi-seat sharing", () => {
  let store: InMemoryHubStore;

  beforeEach(() => {
    store = new InMemoryHubStore(createDemoDataset());
  });

  it("defaults a new agent-created memory to seat-private bound to the actor owner", () => {
    const { memory } = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      namespace: "test.scope",
      subject: "private note",
      content: "seat private by default"
    });
    const mark = findResourceMarking(store.snapshot().resourceMarkings, "memory", memory.id);
    expect(mark?.audience).toBe("seat-private");
    expect(mark?.seatOwnerId).toBe(SEAT_A);
  });

  it("(A1) a seat-private receipt is visible cross-surface to the same seat but not Seat B without a grant", () => {
    const dataset = store.snapshot();
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      resourceKind: "receipt",
      resourceId: "receipt_context",
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const mark = findResourceMarking(dataset.resourceMarkings, "receipt", "receipt_context")!;

    const sameSeatOtherSurface = resolveResourceViewer(dataset, WORKSPACE, "agent_claude_code", { projectId: PROJECT });
    const seatB = resolveResourceViewer(dataset, WORKSPACE, "agent_readonly", { projectId: PROJECT });
    expect(sameSeatOtherSurface.ownerId).toBe(SEAT_A);
    expect(seatB.ownerId).toBe(SEAT_B);

    expect(canReadResource({ marking: mark, viewer: sameSeatOtherSurface })).toBe(true);
    expect(canReadResource({ marking: mark, viewer: seatB })).toBe(false);

    const { grant } = store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "receipt",
      resourceId: "receipt_context",
      granteeWorkspaceId: WORKSPACE,
      granteeOwnerId: SEAT_B,
      permission: "read"
    });
    expect(canReadResource({ marking: mark, viewer: seatB, grants: [grant] })).toBe(true);
  });

  it("(A2) promoting a memory to project-shared writes a receipt and is policy-checked", () => {
    const { memory } = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      namespace: "test.scope",
      subject: "promote me",
      content: "to project"
    });
    const before = store.snapshot().receipts.length;
    const { promotion, marking: promoted, receipt } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: memory.id,
      toAudience: "project-shared",
      reason: "share with the project"
    });
    expect(promotion.policyDecision).toBe("allow");
    expect(promotion.status).toBe("applied");
    expect(promotion.fromAudience).toBe("seat-private");
    expect(promotion.toAudience).toBe("project-shared");
    expect(receipt.toolName).toBe("hub_promote_resource");
    expect(receipt.id).toBe(promotion.receiptId);
    expect(store.snapshot().receipts.length).toBe(before + 1);
    expect(promoted?.audience).toBe("project-shared");
  });

  it("(A2b) blocks a viewer seat from promoting and records no marking change", () => {
    const dataset = store.snapshot();
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const { promotion } = store.promoteResource({
      workspaceId: WORKSPACE,
      actorId: "agent_readonly",
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      toAudience: "workspace-shared"
    });
    expect(promotion.policyDecision).toBe("block");
    expect(promotion.status).toBe("rejected");
    expect(findResourceMarking(dataset.resourceMarkings, "memory", "memory_no_agent")?.audience).toBe("seat-private");
  });

  it("(A3) two seats with the same canonicalKey do not silently overwrite — both authors retained", () => {
    const canonicalKey = computeCanonicalKey({ name: "shared-skill", triggerReason: "same workflow", toolSequence: ["t1", "t2"] });
    const first = store.recordSkillContribution({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      proposedResourceId: "skill_seat_a",
      canonicalKey,
      contentHash: "content_a"
    });
    const second = store.recordSkillContribution({
      workspaceId: WORKSPACE,
      actorId: "agent_readonly",
      proposedResourceId: "skill_seat_b",
      canonicalKey,
      contentHash: "content_b",
      parentVersionId: "ver_a"
    });

    expect(first.resolution.action).toBe("new-umbrella");
    expect(second.resolution.action).toBe("variant");
    expect(second.resolution.targetResourceId).toBe("skill_seat_a");

    const contributors = store.snapshot().resourceContributors.filter((c) => c.resourceId === "skill_seat_a");
    expect(contributors).toHaveLength(2);
    expect(new Set(contributors.map((c) => c.contributorOwnerId))).toEqual(new Set([SEAT_A, SEAT_B]));
  });

  it("(A4) an expired cross-org share grant denies the cross-org read", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-05-21T00:00:00.000Z"));
      store.markResourceAudience({
        workspaceId: WORKSPACE,
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        audience: "seat-private",
        seatOwnerId: SEAT_A
      });
      const { grant } = store.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        granteeWorkspaceId: "ws_partner",
        permission: "read",
        ttlMs: 60 * 60 * 1000
      });
      const mark = findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces")!;
      const partnerViewer: ResourceViewer = { workspaceId: "ws_partner", ownerId: "user_partner", role: "editor" };

      expect(canReadResource({ marking: mark, viewer: partnerViewer, grants: [grant], now: new Date("2026-05-21T00:30:00.000Z") })).toBe(true);
      expect(canReadResource({ marking: mark, viewer: partnerViewer, grants: [grant], now: new Date("2026-05-21T02:00:00.000Z") })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes a share grant and writes a receipt", () => {
    const { grant } = store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_partner",
      permission: "read"
    });
    const { grant: revoked, receipt } = store.revokeResourceShare({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      grantId: grant.id,
      reason: "no longer needed"
    });
    expect(revoked.status).toBe("revoked");
    expect(receipt.toolName).toBe("hub_revoke_resource_share");
    expect(isShareGrantActive(revoked)).toBe(false);
  });

  it("rejects share grants for unknown/future resource ids before writing receipts", () => {
    const before = store.snapshot().receipts.length;
    expect(() =>
      store.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_future",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      })
    ).toThrow(/Unknown share target memory:memory_future/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  // B18 regression: a bogus --resourceKind (the CLI casts String(flags.resourceKind) as a
  // ShareableResourceKind with no validator) previously fell through recordsForKind's switch,
  // returned undefined, and raised a raw "Cannot read properties of undefined (reading 'find')"
  // TypeError. It must now fail with a clean, typed, enumerated error — and write no receipt.
  it("rejects a grant with an out-of-enum resourceKind with a clean typed error (not a raw TypeError)", () => {
    const before = store.snapshot().receipts.length;
    const attempt = () =>
      store.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        // Intentionally bogus kind, mirroring the unvalidated CLI cast.
        resourceKind: "bogus-kind" as never,
        resourceId: "whatever",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      });
    // Clean, typed, enumerated message — and explicitly NOT the raw undefined.find TypeError.
    expect(attempt).toThrow(/Unknown resourceKind "bogus-kind"\. Expected one of: .*memory.*mcp-connection/);
    expect(attempt).not.toThrow(/Cannot read properties of undefined/);
    // No side effect: a rejected grant must not leave a receipt behind.
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("resolveShareTarget throws a clean typed error for an out-of-enum resourceKind (unit)", () => {
    const dataset = createDemoDataset();
    expect(() =>
      resolveShareTarget(dataset, {
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        resourceKind: "not-a-real-kind" as never,
        resourceId: "anything"
      })
    ).toThrow(/^Unknown resourceKind "not-a-real-kind"\. Expected one of: memory, skill, receipt, tool, context-source, document, fact, integration, mcp-connection\.$/);
    // Every valid enum kind still resolves through recordsForKind without throwing the kind error.
    for (const kind of shareableResourceKinds) {
      expect(() =>
        resolveShareTarget(dataset, {
          workspaceId: WORKSPACE,
          projectId: PROJECT,
          resourceKind: kind,
          resourceId: "definitely-missing-id"
        })
      ).toThrow(/Unknown share target/); // missing id, NOT unknown kind — proves the kind was accepted
    }
  });

  it("rejects share grants for targets that exist only in another workspace", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_partner_only",
      workspaceId: "ws_partner",
      projectId: "proj_partner",
      scope: "project",
      namespace: "partner.scope",
      subject: "Foreign target",
      content: "A target in another workspace must not be grantable by ws_demo.",
      source: "agent",
      confidence: 1,
      createdAt: "2026-05-21T00:00:00.000Z"
    });
    const guarded = new InMemoryHubStore(dataset);
    const before = guarded.snapshot().receipts.length;

    expect(() =>
      guarded.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_partner_only",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      })
    ).toThrow(/belongs to a different workspace/);
    expect(guarded.snapshot().receipts).toHaveLength(before);
  });

  it("allows a valid same-workspace project-shared target", () => {
    const { grant } = store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_partner",
      permission: "read"
    });

    expect(grant.resourceKind).toBe("memory");
    expect(grant.resourceId).toBe("memory_surfaces");
    expect(grant.metadata?.targetProjectId).toBe(PROJECT);
    expect(grant.metadata?.targetAudience).toBe("project-shared");
  });

  it("rejects share grants when the caller omits the target resource project", () => {
    const before = store.snapshot().receipts.length;
    expect(() =>
      store.grantResourceShare({
        workspaceId: WORKSPACE,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      })
    ).toThrow(/requires matching projectId proj_serai/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("rejects non-admin share grants for another seat's private target", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Editor Agent"
    });
    const guarded = new InMemoryHubStore(dataset, { clone: false });
    guarded.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const before = guarded.snapshot().receipts.length;
    expect(() =>
      guarded.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_editor",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      })
    ).toThrow(/requires target owner or admin authority/);
    expect(guarded.snapshot().receipts).toHaveLength(before);
  });

  it("rejects revocation by an unrelated workspace writer", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Editor Agent"
    });
    const guarded = new InMemoryHubStore(dataset, { clone: false });
    const { grant } = guarded.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_partner",
      permission: "read"
    });
    const before = guarded.snapshot().receipts.length;
    expect(() =>
      guarded.revokeResourceShare({
        workspaceId: WORKSPACE,
        actorId: "agent_editor",
        grantId: grant.id
      })
    ).toThrow(/requires grantor, target owner, grantee, admin/);
    expect(guarded.snapshot().receipts).toHaveLength(before);
  });

  it("blocks a seat-crew promotion when no crew is resolvable (keeps DB CHECK invariant)", () => {
    const { memory } = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      namespace: "test.scope",
      subject: "no crew",
      content: "cannot become seat-crew without a crew"
    });
    const { promotion, marking } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: memory.id,
      toAudience: "seat-crew"
    });
    expect(promotion.policyDecision).toBe("block");
    expect(promotion.status).toBe("rejected");
    expect(marking).toBeUndefined();
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", memory.id)?.audience).toBe("seat-private");
  });

  it("rejects a direct markResourceAudience that violates the audience invariant", () => {
    expect(() =>
      store.markResourceAudience({ workspaceId: WORKSPACE, resourceKind: "memory", resourceId: "x", audience: "project-shared" })
    ).toThrow(/project-shared marking requires a projectId/);
  });

  it("rejects markings broader than maxAudience and blocks new grants for ceilinged resources", () => {
    const { memory } = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      namespace: "test.scope",
      subject: "confidential ceiling",
      content: "admin-invisible row"
    });

    expect(() =>
      store.markResourceAudience({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        resourceKind: "memory",
        resourceId: memory.id,
        audience: "project-shared",
        maxAudience: "seat-private"
      })
    ).toThrow(/exceeds the resource ceiling/);

    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: memory.id,
      audience: "seat-private",
      seatOwnerId: SEAT_A,
      maxAudience: "seat-private"
    });

    expect(() =>
      store.grantResourceShare({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: memory.id,
        granteeWorkspaceId: WORKSPACE,
        granteeOwnerId: SEAT_B,
        permission: "read"
      })
    ).toThrow(/blocked for a ceilinged resource/);
  });

  it("redacts a seat-private receipt in the context bundle for a non-owner viewer", () => {
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      resourceKind: "receipt",
      resourceId: "receipt_context",
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const ownerBundle = store.getContext({ workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_codex", surface: "codex" });
    expect(ownerBundle.receipts.find((r) => r.id === "receipt_context")?.inputHash).toBe("demo_input_hash_context");

    const viewerBundle = store.getContext({ workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_readonly", surface: "cli" });
    const viewerReceipt = viewerBundle.receipts.find((r) => r.id === "receipt_context");
    expect(viewerReceipt).toBeDefined();
    expect(viewerReceipt?.inputHash).toBeUndefined();
    expect(viewerReceipt?.toolName).toBe("hub_get_context");
  });

  it("(A2c) approveResourcePromotion applies a pending promotion and updates the marking", () => {
    const dataset = store.snapshot();
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    dataset.resourcePromotions.push({
      id: "promo_pending",
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      fromAudience: "seat-private",
      toAudience: "workspace-shared",
      status: "pending",
      policyDecision: "needs_approval",
      requestedBy: SEAT_B,
      createdAt: new Date().toISOString()
    });
    const { promotion, marking, receipt } = store.approveResourcePromotion({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      promotionId: "promo_pending"
    });
    expect(promotion.status).toBe("applied");
    expect(promotion.policyDecision).toBe("allow");
    expect(marking?.audience).toBe("workspace-shared");
    expect(receipt.toolName).toBe("hub_approve_resource_promotion");
  });

  it("rejects approving an unknown promotion", () => {
    expect(() =>
      store.approveResourcePromotion({ workspaceId: WORKSPACE, actorId: "agent_codex", promotionId: "nope" })
    ).toThrow(/Unknown resource promotion/);
  });

  it.each([
    ["seat-private", /seat-private (?:marking|promotion) requires a seatOwnerId/],
    ["seat-crew", /seat-crew (?:marking|promotion) requires a crewId/]
  ] as const)(
    "rejects approving an unbound %s target before writing a receipt or consuming approval",
    (toAudience, expectedError) => {
      const dataset = createDemoDataset();
      dataset.actors.push({
        id: "agent_editor",
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        ownerId: "user_ayse",
        surface: "cli",
        label: "Editor Agent",
        runtimeFamily: "generic-agent",
        connectionMode: "cli",
        capabilities: ["context-read", "tool-routing", "receipt-write"],
        displayName: "Editor Agent"
      });
      const guarded = new InMemoryHubStore(dataset, { clone: false });
      const resourceId = "memory_no_agent";
      guarded.markResourceAudience({
        workspaceId: WORKSPACE,
        resourceKind: "memory",
        resourceId,
        audience: "workspace-shared"
      });
      const { promotion } = guarded.promoteResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_editor",
        resourceKind: "memory",
        resourceId,
        toAudience
      });
      expect(promotion.status).toBe("pending");

      const approvalId = `approval_unbound_${toAudience}`;
      dataset.approvals.push({
        id: approvalId,
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        toolName: "hub_promote_resource",
        reason: `approve ${toAudience} target`,
        riskLevel: "write",
        status: "approved",
        requestedAt: "2026-10-03T00:00:00.000Z",
        decidedBy: "user_ayse",
        decidedAt: "2026-10-03T00:00:00.000Z",
        metadata: { resourceKind: "memory", resourceId, toAudience }
      });
      const receiptsBeforeApproval = dataset.receipts.length;

      expect(() =>
        guarded.approveResourcePromotion({
          workspaceId: WORKSPACE,
          actorId: "agent_codex",
          promotionId: promotion.id,
          approvalId
        })
      ).toThrow(expectedError);
      expect(dataset.receipts).toHaveLength(receiptsBeforeApproval);
      expect(dataset.approvals.find((approval) => approval.id === approvalId)?.consumedAt).toBeUndefined();
    }
  );

  it("creates a resource crew and shares seat-crew resources with its members", () => {
    const { crew } = store.createResourceCrew({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Payments Pod"
    });
    store.addResourceCrewMember({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      crewId: crew.id,
      ownerId: SEAT_B
    });
    const dataset = store.snapshot();
    const seatBViewer = resolveResourceViewer(dataset, WORKSPACE, "agent_readonly", { projectId: PROJECT });
    expect(seatBViewer.crewIds).toContain(crew.id);

    const crewMarking = store.markResourceAudience({
      workspaceId: WORKSPACE,
      resourceKind: "skill",
      resourceId: "skill_candidate_skeleton",
      audience: "seat-crew",
      crewId: crew.id,
      seatOwnerId: SEAT_A
    });
    expect(canReadResource({ marking: crewMarking, viewer: seatBViewer })).toBe(true);
  });

  it("refuses a blank resource crew name and trims a padded one, like project creation", () => {
    for (const blank of ["", "   ", "\t", "\n"]) {
      expect(() =>
        store.createResourceCrew({ workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_codex", name: blank })
      ).toThrow("Creating a resource crew requires a non-empty name.");
    }
    expect(store.snapshot().resourceCrews.filter((crew) => crew.name.trim() === "")).toHaveLength(0);
    const { crew } = store.createResourceCrew({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "  Padded Pod  ",
      slug: "   "
    });
    expect(crew.name).toBe("Padded Pod");
    expect(crew.slug).toBe("padded-pod");
  });
});

describe("promotion approval gate — approvalId must reference a real approved approval", () => {
  // user_ayse is an editor member of ws_demo (write-capable, NOT admin), but the demo dataset
  // ships no editor-owned agent, so mint one. Editor → workspace-shared promotion must clear the
  // human-approval gate; the bug was that ANY non-empty approvalId string opened it.
  function editorStore(): { store: InMemoryHubStore; dataset: ReturnType<typeof createDemoDataset> } {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write"],
      displayName: "Editor Agent"
    });
    // clone:false so the returned `dataset` IS the store's live dataset — seeding approvals /
    // promotions onto it after construction is visible to the store (cloneDataset is the default).
    const store = new InMemoryHubStore(dataset, { clone: false });
    return { store, dataset };
  }

  const RES = "memory_surfaces";
  function seedSeatPrivate(store: InMemoryHubStore) {
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: RES,
      audience: "seat-private",
      seatOwnerId: "user_ayse"
    });
  }
  function approvedPromotionApproval(overrides: Record<string, unknown> = {}) {
    const now = new Date().toISOString();
    return {
      id: "appr_promote_ok",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      toolName: "hub_promote_resource",
      reason: "share to the workspace",
      riskLevel: "write" as const,
      status: "approved" as const,
      requestedAt: now,
      decidedBy: "user_avenox",
      decidedAt: now,
      metadata: { resourceKind: "memory", resourceId: RES, toAudience: "workspace-shared" },
      ...overrides
    };
  }

  it("does NOT bypass the gate with an arbitrary approvalId string (stays pending)", () => {
    const { store } = editorStore();
    seedSeatPrivate(store);
    const { promotion } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      resourceKind: "memory",
      resourceId: RES,
      toAudience: "workspace-shared",
      approvalId: "totally-made-up"
    });
    expect(promotion.policyDecision).toBe("needs_approval");
    expect(promotion.status).toBe("pending");
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", RES)?.audience).toBe("seat-private");
  });

  it("does NOT let a non-admin self-apply a pending promotion with a bogus approvalId", () => {
    const { store, dataset } = editorStore();
    seedSeatPrivate(store);
    dataset.resourcePromotions.push({
      id: "promo_pending_gate",
      workspaceId: WORKSPACE,
      resourceKind: "memory",
      resourceId: RES,
      fromAudience: "seat-private",
      toAudience: "workspace-shared",
      status: "pending",
      policyDecision: "needs_approval",
      requestedBy: "user_ayse",
      projectId: PROJECT,
      createdAt: new Date().toISOString()
    });
    expect(() =>
      store.approveResourcePromotion({
        workspaceId: WORKSPACE,
        actorId: "agent_editor",
        promotionId: "promo_pending_gate",
        approvalId: "bogus"
      })
    ).toThrow(/admin-capable seat or a satisfying/);
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", RES)?.audience).toBe("seat-private");
  });

  it("applies the promotion when approvalId references a real, scoped, approved approval", () => {
    const { store, dataset } = editorStore();
    seedSeatPrivate(store);
    dataset.approvals.push(approvedPromotionApproval());
    const { promotion, marking } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      resourceKind: "memory",
      resourceId: RES,
      toAudience: "workspace-shared",
      approvalId: "appr_promote_ok"
    });
    expect(promotion.policyDecision).toBe("allow");
    expect(promotion.status).toBe("applied");
    expect(marking?.audience).toBe("workspace-shared");
  });

  it("rejects an approval that is approved but scoped to a different resource", () => {
    const { store, dataset } = editorStore();
    seedSeatPrivate(store);
    dataset.approvals.push(approvedPromotionApproval({ metadata: { resourceKind: "memory", resourceId: "some_other_resource" } }));
    const { promotion } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      resourceKind: "memory",
      resourceId: RES,
      toAudience: "workspace-shared",
      approvalId: "appr_promote_ok"
    });
    expect(promotion.status).toBe("pending");
  });

  it.each([
    { name: "pending approval", overrides: { status: "pending" as const } },
    { name: "already-consumed approval", overrides: { consumedAt: new Date().toISOString() } },
    { name: "wrong tool", overrides: { toolName: "hub_grant_resource_share" } }
  ])("rejects a $name even when the id matches", ({ overrides }) => {
    const { store, dataset } = editorStore();
    seedSeatPrivate(store);
    dataset.approvals.push(approvedPromotionApproval(overrides));
    const { promotion } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      resourceKind: "memory",
      resourceId: RES,
      toAudience: "workspace-shared",
      approvalId: "appr_promote_ok"
    });
    expect(promotion.status).toBe("pending");
  });

  it("still lets an admin/owner promote straight to workspace-shared without any approvalId", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: RES,
      audience: "seat-private",
      seatOwnerId: SEAT_A
    });
    const { promotion, marking } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: RES,
      toAudience: "workspace-shared"
    });
    expect(promotion.policyDecision).toBe("allow");
    expect(marking?.audience).toBe("workspace-shared");
  });
});

describe("confidential ceiling recovery (break-glass + offboarding)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requires and consumes an approved break-glass approval for a ceilinged resource", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "seat-private",
      seatOwnerId: "user_ayse",
      maxAudience: "seat-private"
    });
    const unboundPlan = createApprovalPlan({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      toolName: "hub_break_glass_read",
      riskLevel: "read",
      reason: "generic recovery approval"
    });
    unboundPlan.approval.status = "approved";
    store.appendApproval(unboundPlan.approval);
    expect(() =>
      store.breakGlassReadResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        approvalId: unboundPlan.approval.id
      })
    ).toThrow(/must bind resourceKind and resourceId/);

    const plan = createApprovalPlan({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      toolName: "hub_break_glass_read",
      riskLevel: "read",
      reason: "approved confidential recovery",
      metadata: { resourceKind: "memory", resourceId: "memory_surfaces" }
    });
    plan.approval.status = "approved";
    plan.approval.decidedBy = SEAT_A;
    plan.approval.decidedAt = new Date().toISOString();
    store.appendApproval(plan.approval);

    const result = store.breakGlassReadResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      approvalId: plan.approval.id,
      reason: "offboarding recovery"
    });

    expect(result.marking.maxAudience).toBe("seat-private");
    expect(result.receipt.toolName).toBe("hub_break_glass_read");
    expect(result.receipt.approvalId).toBe(plan.approval.id);
    expect(result.receipt.metadata).toMatchObject({ breakGlass: true, targetMaxAudience: "seat-private" });
    expect(store.snapshot().approvals.find((approval) => approval.id === plan.approval.id)?.consumedReceiptId).toBe(result.receipt.id);
    expect(() =>
      store.breakGlassReadResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        approvalId: plan.approval.id
      })
    ).toThrow(/already been consumed/);
  });

  it("rehomes non-ceilinged seat-private bindings on member disable and leaves ceilinged rows owner-pierce only", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      audience: "seat-private",
      seatOwnerId: "user_ayse"
    });
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "seat-private",
      seatOwnerId: "user_ayse",
      maxAudience: "seat-private"
    });

    const result = store.disableWorkspaceMember({
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      memberId: "member_ayse",
      reason: "offboarding"
    });

    const markings = store.snapshot().resourceMarkings;
    expect(result.member.status).toBe("disabled");
    expect(findResourceMarking(markings, "memory", "memory_no_agent", { workspaceId: WORKSPACE })?.seatOwnerId).toBe(SEAT_A);
    const ceilinged = findResourceMarking(markings, "memory", "memory_surfaces", { workspaceId: WORKSPACE });
    expect(ceilinged?.seatOwnerId).toBe("user_ayse");
    const disabledViewer = resolveResourceViewerByOwner(store.snapshot(), WORKSPACE, "user_ayse", { projectId: PROJECT });
    expect(disabledViewer.role).toBeUndefined();
    expect(ceilinged && canReadResource({ marking: ceilinged, viewer: disabledViewer })).toBe(false);
    expect(ceilinged && canMutateResource({ marking: ceilinged, viewer: disabledViewer })).toBe(false);
    const rehomeReceipt = store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_offboard_seat_rehome");
    expect(rehomeReceipt?.metadata).toMatchObject({ rehomedCount: 1, skippedCeilingedCount: 1 });
  });
});

describe("resolveResourceViewerByOwner (session-owner → viewer, no actorId)", () => {
  it("resolves the workspace owner to a privileged role", () => {
    const dataset = createDemoDataset();
    const v = resolveResourceViewerByOwner(dataset, WORKSPACE, SEAT_A, { projectId: PROJECT });
    expect(v.ownerId).toBe(SEAT_A);
    expect(v.workspaceId).toBe(WORKSPACE);
    expect(v.projectId).toBe(PROJECT);
    expect(v.role).toBeDefined();
    expect(["owner", "admin"]).toContain(v.role);
  });

  it("resolves an active member to their workspace role", () => {
    const dataset = createDemoDataset();
    const v = resolveResourceViewerByOwner(dataset, WORKSPACE, SEAT_B);
    expect(v.ownerId).toBe(SEAT_B);
    expect(v.role).toBe("viewer");
  });

  it("returns no role for a non-member owner id (fails closed)", () => {
    const dataset = createDemoDataset();
    const v = resolveResourceViewerByOwner(dataset, WORKSPACE, "user_not_a_member");
    expect(v.role).toBeUndefined();
  });

  it("does not let a stale crew membership grant access to a non-member owner", () => {
    const dataset = createDemoDataset();
    dataset.resourceCrewMembers.push({
      id: "crew_member_stale_nonmember",
      workspaceId: WORKSPACE,
      crewId: "crew_stale",
      ownerId: "user_not_a_member",
      addedBy: SEAT_A,
      createdAt: "2026-05-21T00:00:00.000Z"
    });
    const v = resolveResourceViewerByOwner(dataset, WORKSPACE, "user_not_a_member");
    const m = createResourceMarking({
      workspaceId: WORKSPACE,
      resourceKind: "skill",
      resourceId: "skill_candidate_skeleton",
      audience: "seat-crew",
      crewId: "crew_stale",
      seatOwnerId: SEAT_A
    });

    expect(v.role).toBeUndefined();
    expect(v.crewIds).toEqual([]);
    expect(canReadResource({ marking: m, viewer: v })).toBe(false);
  });

  it("returns no role for an undefined owner", () => {
    const dataset = createDemoDataset();
    const v = resolveResourceViewerByOwner(dataset, WORKSPACE, undefined);
    expect(v.ownerId).toBeUndefined();
    expect(v.role).toBeUndefined();
    expect(v.crewIds).toEqual([]);
  });
});

describe("promoteResourceOnStore — constraint-safe (no partial write)", () => {
  it("rejects promoting an unknown resource before writing receipts or markings", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const resourceId = "mem_legacy_no_owner";
    const before = store.snapshot().receipts.length;
    expect(() =>
      store.promoteResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId,
        toAudience: "seat-private"
      })
    ).toThrow(/Unknown share target memory:mem_legacy_no_owner/);
    expect(store.snapshot().receipts).toHaveLength(before);
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", resourceId)).toBeUndefined();
  });

  it("rejects promoting an unmarked existing resource before writing receipts or markings", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    expect(() =>
      store.promoteResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        resourceKind: "memory",
        // memory_integrations is an existing demo memory left intentionally
        // unmarked (memory_surfaces now carries an explicit marking fixture).
        resourceId: "memory_integrations",
        toAudience: "workspace-shared"
      })
    ).toThrow(/has no explicit audience marking/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });
});

describe("sharing barrel encapsulation (god-file split guard)", () => {
  // sharing.ts was split into sharing/{audience,grants,promotion,contribution,visibility,
  // orchestrators}.ts behind a shim. Every private helper stays module-local (no `export`),
  // so the barrel's `export *` per module cannot surface them. This guard fails if a public
  // symbol is dropped from the surface, or if a private helper is ever `export`ed and leaks.
  const publicValueExports = [
    // audience
    "resourceAudiences", "shareableResourceKinds", "sharePermissions", "shareGrantTtlMs",
    "maxShareGrantTtlMs", "audienceIsBroader", "permissionCovers", "toAudience", "toLegacyScope",
    "defaultAudienceForNewResource", "createResourceMarking", "findResourceMarking",
    "resolveResourceMarking", "isShareableResourceKind",
    // modes
    "sharingModeValues", "sharingModes", "sharingModeAudiences", "isSharingMode",
    "normalizeSharingMode", "modeToAudience", "audienceToMode",
    // grants
    "createResourceShareGrant", "markShareGrantRevoked",
    // promotion
    "createDefaultSharingPolicyBundle", "evaluateResourcePromotion",
    // contribution
    "computeCanonicalKey", "resolveSkillContribution",
    // visibility
    "isShareGrantActive", "canReadResource", "canMutateResource", "isAudienceReadable",
    "isAudienceMutable", "resolveResourceViewer", "resolveResourceViewerByOwner",
    "receiptVisibilityTier", "redactReceiptForTier",
    // targets
    "resolveShareTarget", "assertShareTargetMutableByActor",
    // orchestrators
    "markResourceAudienceOnStore", "autoMarkSeatPrivateOnStore", "promoteResourceOnStore",
    "approveResourcePromotionOnStore", "grantResourceShareOnStore", "revokeResourceShareOnStore",
    "recordSkillContributionOnStore", "createResourceCrewOnStore", "addResourceCrewMemberOnStore"
  ];

  // Module-local privates that must NEVER reach @serai/core.
  const mustStayPrivate = [
    "normalizeText", "DAY_MS", "audienceRank", "permissionCoverage", "sharingPolicyResourceKinds",
    "viewerIsPrivileged", "grantCoversViewer", "activeGrantForViewer", "buildContributor",
    "writeCapableRoles", "adminCapableRoles"
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((sharingBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(sharingBarrel, name)).toBe(false);
  });
});

describe("evaluateResourcePromotion fail-closed", () => {
  it.each([
    ["array", ["block"]],
    ["boxed", new String("block")],
    ["coercible", { toString: (): string => "block" }],
    ["missing", undefined]
  ])("fails closed when the promotion engine returns a malformed %s decision", (_label, decision) => {
    const original = getDefaultPolicyEngine();
    setDefaultPolicyEngine({
      ...original,
      evaluate: (input) => ({ ...original.evaluate(input), decision }) as never
    });
    try {
      const result = evaluateResourcePromotion({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        actorRole: "editor",
        resourceKind: "memory",
        resourceId: "res_malformed_policy",
        fromAudience: "seat-private",
        toAudience: "project-shared"
      });
      expect(result.decision).toBe("block");
      expect(result.policy.decision).toBe("block");
      expect(result.reason).toMatch(/failing closed/i);
    } finally {
      setDefaultPolicyEngine(original);
    }
  });

  it("fails closed to block when the promotion policy engine throws", () => {
    const original = getDefaultPolicyEngine();
    const throwingEngine: PolicyEngine = {
      evaluate() {
        throw new Error("simulated WASM failure");
      },
      explain: (input) => original.explain(input),
      validateDraft: (text) => original.validateDraft(text),
      simulate: (cases) => original.simulate(cases)
    };
    setDefaultPolicyEngine(throwingEngine);
    try {
      const result = evaluateResourcePromotion({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex",
        actorRole: "editor", // write-capable, so evaluation reaches the engine
        resourceKind: "memory", // maps to a Cedar policy kind (the engine path)
        resourceId: "res_1",
        fromAudience: "seat-private",
        toAudience: "project-shared"
      });
      expect(result.decision).toBe("block");
      expect(result.reason).toMatch(/failing closed/i);
      expect(result.policy.decision).toBe("block");
    } finally {
      setDefaultPolicyEngine(original);
    }
  });
});

// Adversarial follow-ups to the share-TTL and receipt-ownership fixes (PR #273).
describe("share grant TTL — adversarial inputs", () => {
  const base = {
    workspaceId: WORKSPACE,
    resourceKind: "memory" as const,
    resourceId: "res_1",
    granteeWorkspaceId: "ws_other",
    permission: "read" as const,
    grantedBy: SEAT_A
  };

  it.each([
    ["negative zero", -0],
    ["sub-millisecond positive", 0.5],
    ["just under one millisecond", 0.999],
    ["smallest positive double", Number.MIN_VALUE],
    ["negative fraction", -0.5],
    ["negative infinity", Number.NEGATIVE_INFINITY],
    ["numeric string", "60000"],
    ["empty string", ""],
    ["null", null],
    ["boolean", true],
    ["array", [60000]],
    ["object", { ms: 60000 }]
  ])("refuses a %s ttlMs instead of coercing it or falling back to the default", (_label, ttlMs) => {
    expect(() => createResourceShareGrant({ ...base, ttlMs: ttlMs as unknown as number }))
      .toThrow(/^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/);
  });

  it.each([
    ["Number.MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
    ["Number.MAX_VALUE", Number.MAX_VALUE],
    ["one millisecond past the cap", 30 * 24 * 60 * 60 * 1000 + 1]
  ])("clamps a huge ttlMs (%s) to the 30-day cap, never past it", (_label, ttlMs) => {
    const now = "2026-05-21T00:00:00.000Z";
    const grant = createResourceShareGrant({ ...base, ttlMs, now });
    expect(Date.parse(grant.expiresAt) - Date.parse(now)).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it.each([
    ["exactly one millisecond", 1, 1],
    ["a fraction above one millisecond", 1.5, 1]
  ])("mints a grant that outlives its grant instant for %s", (_label, ttlMs, expectedMs) => {
    const now = "2026-05-21T00:00:00.000Z";
    const grant = createResourceShareGrant({ ...base, ttlMs, now });
    expect(Date.parse(grant.expiresAt) - Date.parse(now)).toBe(expectedMs);
    expect(isShareGrantActive(grant, new Date(now))).toBe(true);
  });

  it("keeps a fractional ttlMs bounded by its own deadline rather than the default", () => {
    const now = "2026-05-21T00:00:00.000Z";
    const grant = createResourceShareGrant({ ...base, ttlMs: 1500.5, now });
    expect(Date.parse(grant.expiresAt) - Date.parse(now)).toBeLessThanOrEqual(1501);
    expect(isShareGrantActive(grant, new Date(Date.parse(now) + 1502))).toBe(false);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["numeric string", "60000"],
    ["null", null]
  ])("store.grantResourceShare leaves no receipt and no grant for a %s ttlMs", (_label, ttlMs) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    expect(() => store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      ttlMs: ttlMs as unknown as number
    })).toThrow(/^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/);
    const after = store.snapshot();
    expect(after.receipts).toEqual(before.receipts);
    expect(after.resourceShareGrants).toEqual(before.resourceShareGrants);
  });

  it("links the success receipt to the grant it describes when the TTL is valid", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const { grant, receipt } = store.grantResourceShare({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_other",
      permission: "read",
      ttlMs: 60_000
    });
    const after = store.snapshot();
    expect(after.receipts).toHaveLength(receiptsBefore + 1);
    expect(grant.sourceReceiptIds).toEqual([receipt.id]);
    expect(after.resourceShareGrants.find((item) => item.id === grant.id)?.sourceReceiptIds).toEqual([receipt.id]);
  });
});

describe("receipt raw-io ownership — adversarial viewers", () => {
  const receipt: ToolCallReceipt = {
    id: "receipt_adv",
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: "agent_codex",
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: "input_hash_secret",
    outputHash: "output_hash_secret",
    status: "executed",
    startedAt: "2026-05-21T00:00:00.000Z",
    completedAt: "2026-05-21T00:00:01.000Z",
    receiptHash: "receipt_hash"
  };
  const privateMarking = () => createResourceMarking({
    workspaceId: WORKSPACE,
    resourceKind: "receipt",
    resourceId: receipt.id,
    audience: "seat-private",
    seatOwnerId: SEAT_A
  });
  const rawGrant = (overrides: Partial<Parameters<typeof createResourceShareGrant>[0]> = {}) => createResourceShareGrant({
    workspaceId: WORKSPACE,
    resourceKind: "receipt",
    resourceId: receipt.id,
    granteeWorkspaceId: "ws_foreign",
    granteeOwnerId: SEAT_A,
    permission: "raw-io",
    grantedBy: SEAT_A,
    ...overrides
  });

  it.each([
    ["an owner-role seat of another workspace with the same owner id", { workspaceId: "ws_foreign", ownerId: SEAT_A, role: "owner" as const }],
    ["an admin opt-in of another workspace with the same owner id", { workspaceId: "ws_foreign", ownerId: SEAT_A, role: "admin" as const, adminOptIn: true }],
    ["the same owner id with an empty workspace", { workspaceId: "", ownerId: SEAT_A, role: "owner" as const }],
    ["the same owner id with no workspace at all", { workspaceId: undefined as unknown as string, ownerId: SEAT_A, role: "owner" as const }],
    ["a roleless viewer in the owning workspace", { ownerId: SEAT_A }],
    ["a viewer with no owner id", { role: "editor" as const }],
    ["an empty owner id", { ownerId: "", role: "editor" as const }]
  ])("gives %s only the envelope of a seat-private receipt", (_label, viewerInput) => {
    const v = viewer(viewerInput);
    const tier = receiptVisibilityTier({ marking: privateMarking(), viewer: v });
    expect(tier).toBe("envelope");
    const projected = redactReceiptForTier(receipt, tier);
    expect(projected.inputHash).toBeUndefined();
    expect(projected.outputHash).toBeUndefined();
    expect(projected.actorId).toBeUndefined();
  });

  it("never treats two absent owner ids as the same seat", () => {
    const unowned = createResourceMarking({
      workspaceId: WORKSPACE,
      resourceKind: "receipt",
      resourceId: receipt.id,
      audience: "seat-private"
    });
    expect(receiptVisibilityTier({ marking: unowned, viewer: viewer({ role: "editor" }) })).toBe("envelope");
    expect(receiptVisibilityTier({ marking: unowned, viewer: viewer({ ownerId: SEAT_B, role: "editor" }) })).toBe("envelope");
  });

  it("caps a same-workspace privileged non-owner at summary, never raw-io", () => {
    const tier = receiptVisibilityTier({ marking: privateMarking(), viewer: viewer({ ownerId: SEAT_B, role: "owner" }) });
    expect(tier).toBe("summary");
  });

  it("still gives the owning seat in the owning workspace raw-io", () => {
    expect(receiptVisibilityTier({ marking: privateMarking(), viewer: viewer({ ownerId: SEAT_A, role: "viewer" }) })).toBe("raw-io");
  });

  it.each([
    ["addressed to another owner", rawGrant({ granteeOwnerId: SEAT_B })],
    ["addressed to another workspace", rawGrant({ granteeWorkspaceId: "ws_third" })],
    ["issued for another receipt", rawGrant({ resourceId: "receipt_other" })],
    ["issued for another resource kind", rawGrant({ resourceKind: "memory" })],
    ["issued by another workspace", rawGrant({ workspaceId: "ws_foreign" })],
    ["that was revoked", { ...rawGrant(), status: "revoked" as const, revokedAt: "2026-05-21T00:00:00.000Z" }]
  ])("does not let a raw-io grant %s restore raw-io for a foreign same-owner viewer", (_label, grant) => {
    const v = viewer({ workspaceId: "ws_foreign", ownerId: SEAT_A, role: "owner" });
    expect(receiptVisibilityTier({ marking: privateMarking(), viewer: v, grants: [grant] })).toBe("envelope");
  });

  it("gives a foreign same-owner viewer summary, not raw-io, for a read-only grant", () => {
    const v = viewer({ workspaceId: "ws_foreign", ownerId: SEAT_A, role: "owner" });
    const tier = receiptVisibilityTier({ marking: privateMarking(), viewer: v, grants: [rawGrant({ permission: "read" })] });
    expect(tier).toBe("summary");
  });
});
