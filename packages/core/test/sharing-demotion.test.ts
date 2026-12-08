import { beforeEach, describe, expect, it, vi } from "vitest";

import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  audienceIsBroader,
  audienceIsNarrower,
  audienceIsShared,
  evaluateResourcePromotion,
  findResourceMarking
} from "../src/sharing.js";
import type { ResourceShareGrant } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const OWNER = "user_avenox"; // workspace owner (admin-capable)
const EDITOR = "user_ayse"; // editor member (write-capable, NOT admin)
const PARTNER_WS = "ws_partner";

// Mint a real editor-owned agent so a non-admin (write-capable) seat can drive the demotion path;
// the demo dataset ships no editor-owned agent. clone:false so seeded approvals/grants on the
// returned dataset are visible to the store.
function editorStore(): { store: InMemoryHubStore; dataset: ReturnType<typeof createDemoDataset> } {
  const dataset = createDemoDataset();
  dataset.actors.push({
    id: "agent_editor",
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    ownerId: EDITOR,
    surface: "cli",
    label: "Editor Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write"],
    displayName: "Editor Agent"
  });
  const store = new InMemoryHubStore(dataset, { clone: false });
  return { store, dataset };
}

// A live, unexpired CROSS-workspace grant that keeps reading memory_surfaces after a demotion.
function liveCrossWorkspaceGrant(overrides: Partial<ResourceShareGrant> = {}): ResourceShareGrant {
  return {
    id: "grant_live_partner",
    workspaceId: WORKSPACE,
    resourceKind: "memory",
    resourceId: "memory_surfaces",
    granteeWorkspaceId: PARTNER_WS,
    permission: "read",
    status: "active",
    grantedBy: OWNER,
    grantedAt: "2026-06-20T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z", // far future → unexpired
    sourceReceiptIds: [],
    ...overrides
  };
}

describe("audience direction helpers (demotion-safety primitives, §C3)", () => {
  it("audienceIsNarrower is true only for a strict rank decrease", () => {
    expect(audienceIsNarrower("seat-private", "workspace-shared")).toBe(true);
    expect(audienceIsNarrower("project-shared", "workspace-shared")).toBe(true);
    expect(audienceIsNarrower("workspace-shared", "project-shared")).toBe(false); // a broadening
    expect(audienceIsNarrower("project-shared", "project-shared")).toBe(false); // a no-op
  });

  it("audienceIsNarrower is the strict inverse of audienceIsBroader on distinct audiences", () => {
    const all = ["seat-private", "seat-crew", "project-shared", "workspace-shared"] as const;
    for (const a of all) {
      for (const b of all) {
        if (a === b) {
          expect(audienceIsNarrower(a, b)).toBe(false);
          expect(audienceIsBroader(a, b)).toBe(false);
        } else {
          // exactly one direction is true for any ordered distinct pair
          expect(audienceIsNarrower(a, b)).toBe(!audienceIsBroader(a, b));
        }
      }
    }
  });

  it("audienceIsShared flags project/workspace-shared and not the personal floor", () => {
    expect(audienceIsShared("project-shared")).toBe(true);
    expect(audienceIsShared("workspace-shared")).toBe(true);
    expect(audienceIsShared("seat-private")).toBe(false);
    expect(audienceIsShared("seat-crew")).toBe(false);
  });
});

describe("evaluateResourcePromotion — demotion gate (§C3 / O6)", () => {
  it("routes a NON-admin demoting a shared resource to needs_approval (not silent allow)", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: EDITOR,
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "workspace-shared",
      toAudience: "project-shared",
      currentCreatedBy: OWNER
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.requiresApproval).toBe(true);
    expect(result.affectedAudienceLostAccess).toBe("workspace-shared");
  });

  it("routes ANY non-admin shared-demotion to approval even when the editor created the row (safe default)", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: EDITOR,
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "project-shared",
      toAudience: "seat-crew",
      currentCreatedBy: EDITOR // same actor — still gated by the safe default
    });
    expect(result.decision).toBe("needs_approval");
  });

  it("gates a demotion with a LIVE cross-workspace grant and surfaces survivingGrantIds", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER,
      actorRole: "owner", // admin-capable — would otherwise be allowed
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "workspace-shared",
      toAudience: "seat-private",
      liveCrossWorkspaceGrantIds: ["grant_live_partner"]
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.survivingGrantIds).toEqual(["grant_live_partner"]);
    expect(result.affectedAudienceLostAccess).toBe("workspace-shared");
  });

  it("allows an admin/owner demotion of a shared resource with no live grants (and discloses none)", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER,
      actorRole: "owner",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "workspace-shared",
      toAudience: "project-shared"
    });
    expect(result.decision).toBe("allow");
    expect(result.survivingGrantIds).toEqual([]);
    expect(result.affectedAudienceLostAccess).toBe("workspace-shared");
  });

  it("does NOT gate a broadening (promotion) through the demotion branch", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER,
      actorRole: "owner",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
    expect(result.decision).toBe("allow");
    expect(result.survivingGrantIds).toBeUndefined();
    expect(result.affectedAudienceLostAccess).toBeUndefined();
  });

  it("lets a satisfying approval clear the demotion gate", () => {
    const result = evaluateResourcePromotion({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: EDITOR,
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      fromAudience: "workspace-shared",
      toAudience: "project-shared",
      currentCreatedBy: OWNER,
      liveCrossWorkspaceGrantIds: ["grant_live_partner"],
      approvalPresent: true
    });
    expect(result.decision).toBe("allow");
    expect(result.survivingGrantIds).toEqual(["grant_live_partner"]);
  });
});

describe("promoteResourceOnStore — demotion gate end-to-end (§C3 / O6)", () => {
  it("(D1) a non-owner editor demoting a shared resource is routed to needs_approval, not silently applied", () => {
    const { store } = editorStore();
    // Make memory_surfaces workspace-shared (created by the owner).
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "workspace-shared",
      createdBy: OWNER
    });
    const { promotion, marking } = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_editor",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "project-shared",
      reason: "pull back to the project"
    });
    expect(promotion.policyDecision).toBe("needs_approval");
    expect(promotion.status).toBe("pending");
    // The marking is NOT applied — the resource stays workspace-shared until approved.
    expect(marking).toBeUndefined();
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces")?.audience).toBe(
      "workspace-shared"
    );
  });

  it("(D2) demoting a resource WITH a live cross-workspace grant is gated and populates survivingGrantIds", () => {
    const { store, dataset } = editorStore();
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "workspace-shared",
      createdBy: OWNER
    });
    dataset.resourceShareGrants.push(liveCrossWorkspaceGrant());

    // Even the owner (admin-capable) is gated when a live cross-workspace grant survives.
    const result = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex", // owner-owned
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "seat-private",
      reason: "make it private again"
    });
    expect(result.promotion.policyDecision).toBe("needs_approval");
    expect(result.promotion.status).toBe("pending");
    expect(result.survivingGrantIds).toEqual(["grant_live_partner"]);
    expect(result.affectedAudienceLostAccess).toBe("workspace-shared");
    // The gated demotion writes a BLOCKED receipt (not executed) so the attempt is auditable;
    // the surviving-grant disclosure is bound into that receipt's inputHash and surfaced on the
    // returned result (createReceipt hashes its input rather than persisting it raw).
    expect(result.receipt.toolName).toBe("hub_promote_resource");
    expect(result.receipt.status).toBe("blocked");
    // Marking untouched — still workspace-shared.
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces")?.audience).toBe(
      "workspace-shared"
    );
  });

  it("(D2b) an EXPIRED cross-workspace grant does not gate the demotion (admin owner allowed)", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-20T00:00:00.000Z"));
      const { store, dataset } = editorStore();
      store.markResourceAudience({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        audience: "workspace-shared",
        createdBy: OWNER
      });
      dataset.resourceShareGrants.push(
        liveCrossWorkspaceGrant({ id: "grant_expired", expiresAt: "2026-06-19T00:00:00.000Z" })
      );
      const result = store.promoteResource({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: "agent_codex", // owner
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        toAudience: "project-shared"
      });
      expect(result.promotion.policyDecision).toBe("allow");
      expect(result.survivingGrantIds).toEqual([]); // the expired grant is not surfaced
    } finally {
      vi.useRealTimers();
    }
  });

  it("(D3) the owner demoting their OWN seat-private→seat-private no-op... an owner broadening then narrowing back is allowed with no live grants", () => {
    const { store } = editorStore();
    // Owner-created project-shared resource, no live grants.
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "workspace-shared",
      createdBy: OWNER
    });
    const result = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex", // owner
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "project-shared"
    });
    expect(result.promotion.policyDecision).toBe("allow");
    expect(result.promotion.status).toBe("applied");
    expect(result.marking?.audience).toBe("project-shared");
  });

  it("(D4) demoting away from seat-crew CLEARS the crewId (stale-crew regression)", () => {
    const { store } = editorStore();
    // Build a crew + a seat-crew marking on a memory.
    const { crew } = store.createResourceCrew({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Payments Pod"
    });
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "seat-crew",
      crewId: crew.id,
      seatOwnerId: OWNER,
      createdBy: OWNER
    });
    expect(findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces")?.crewId).toBe(crew.id);

    // Owner demotes seat-crew → seat-private. The crew binding must be DROPPED, not retained.
    const result = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex", // owner — no live grants → allowed
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "seat-private"
    });
    expect(result.promotion.policyDecision).toBe("allow");
    const after = findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces");
    expect(after?.audience).toBe("seat-private");
    expect(after?.crewId).toBeUndefined();
  });

  it("(D5) demote-from-seat-crew then re-promote to seat-crew with NO crewId does not silently reattach the prior crew", () => {
    const { store } = editorStore();
    const { crew } = store.createResourceCrew({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Payments Pod"
    });
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "seat-crew",
      crewId: crew.id,
      seatOwnerId: OWNER,
      createdBy: OWNER
    });
    // Demote to seat-private (clears the crew).
    store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "seat-private"
    });
    // Re-promote to seat-crew with NO crewId supplied. The prior crew must NOT reattach —
    // the promotion is blocked for missing crew rather than silently re-binding the old crew.
    const rePromote = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "seat-crew"
      // crewId intentionally omitted
    });
    expect(rePromote.promotion.policyDecision).toBe("block");
    expect(rePromote.promotion.status).toBe("rejected");
    expect(rePromote.marking).toBeUndefined();
    // The resource is still seat-private; no stale crew was resurrected.
    const after = findResourceMarking(store.snapshot().resourceMarkings, "memory", "memory_surfaces");
    expect(after?.audience).toBe("seat-private");
    expect(after?.crewId).toBeUndefined();
  });

  it("(D6) demote-then-re-promote round-trip: owner narrows workspace→project, then broadens back to workspace", () => {
    const { store } = editorStore();
    store.markResourceAudience({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      audience: "workspace-shared",
      createdBy: OWNER
    });
    // Demote (owner, no grants) → applied.
    const down = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "project-shared"
    });
    expect(down.promotion.policyDecision).toBe("allow");
    expect(down.marking?.audience).toBe("project-shared");

    // Re-promote (broaden) back to workspace-shared → admin owner allowed, no demotion disclosure.
    const up = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_codex",
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "workspace-shared"
    });
    expect(up.promotion.policyDecision).toBe("allow");
    expect(up.marking?.audience).toBe("workspace-shared");
    expect(up.survivingGrantIds).toBeUndefined();
  });
});
