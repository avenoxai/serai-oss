import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  OWNER_LEVEL_CAPABILITIES,
  actorHasElevationCapability,
  capabilitiesForTier,
  createOwnerElevationGrant,
  isOwnerElevationGrantActive,
  ownerElevationTierRank,
  requiresElevationApproval,
  resolveOwnerElevation,
  revokeOwnerElevationGrant
} from "../src/owner-elevation.js";
import type { HubActor, HubDataset, OwnerElevationCapability, OwnerElevationGrant, OwnerElevationTier } from "../src/types.js";

const WS = "ws_demo";
const OWNER = "user_avenox";
const ACTOR = "agent_codex";

function pushGrant(dataset: HubDataset, overrides: Partial<OwnerElevationGrant> = {}): OwnerElevationGrant {
  const grant: OwnerElevationGrant = {
    id: `grant_${dataset.ownerElevationGrants.length + 1}`,
    workspaceId: WS,
    actorId: ACTOR,
    ownerId: OWNER,
    tier: "build",
    status: "active",
    grantedBy: OWNER,
    grantedAt: "2026-06-01T00:00:00.000Z",
    sourceReceiptIds: [],
    ...overrides
  };
  dataset.ownerElevationGrants.push(grant);
  return grant;
}

describe("owner-elevation capability tiers", () => {
  it("materialises an inclusive ladder: build ⊂ admin ⊂ root", () => {
    const build = new Set(capabilitiesForTier("build"));
    const admin = new Set(capabilitiesForTier("admin"));
    const root = new Set(capabilitiesForTier("root"));

    for (const cap of build) expect(admin.has(cap)).toBe(true);
    for (const cap of admin) expect(root.has(cap)).toBe(true);
    expect(admin.size).toBeGreaterThan(build.size);
    expect(root.size).toBeGreaterThan(admin.size);
  });

  it("ranks tiers strictly ascending", () => {
    expect(ownerElevationTierRank.build).toBeLessThan(ownerElevationTierRank.admin);
    expect(ownerElevationTierRank.admin).toBeLessThan(ownerElevationTierRank.root);
  });

  it("returns a fresh array so callers cannot mutate the canonical ladder", () => {
    const first = capabilitiesForTier("root");
    const originalLength = first.length;
    first.push("workspace.create");
    first.push("workspace.create");
    expect(capabilitiesForTier("root")).toHaveLength(originalLength);
  });

  it("exposes every root capability as the owner-level gate set", () => {
    expect(new Set(OWNER_LEVEL_CAPABILITIES)).toEqual(new Set(capabilitiesForTier("root")));
  });

  const tierMatrix: Array<{ tier: OwnerElevationTier; cap: OwnerElevationCapability; granted: boolean }> = [
    { tier: "build", cap: "workspace.create", granted: true },
    { tier: "build", cap: "project.create", granted: true },
    { tier: "build", cap: "member.manage", granted: false },
    { tier: "build", cap: "workspace.delete", granted: false },
    { tier: "admin", cap: "member.manage", granted: true },
    { tier: "admin", cap: "workspace.rename", granted: true },
    { tier: "admin", cap: "agent.mint", granted: false },
    { tier: "admin", cap: "workspace.delete", granted: false },
    { tier: "root", cap: "agent.mint", granted: true },
    { tier: "root", cap: "workspace.delete", granted: true },
    { tier: "root", cap: "policy.manage", granted: true }
  ];

  it.each(tierMatrix)("tier $tier %s $cap → granted=$granted", ({ tier, cap, granted }) => {
    expect(capabilitiesForTier(tier).includes(cap)).toBe(granted);
  });
});

describe("requiresElevationApproval", () => {
  it.each([
    ["workspace.delete", true],
    ["project.delete", true],
    ["agent.mint", true],
    ["workspace.create", false],
    ["project.create", false],
    ["member.manage", false],
    ["workspace.rename", false]
  ] as Array<[OwnerElevationCapability, boolean]>)(
    "%s always-approve=%s even under root",
    (cap, expected) => {
      expect(requiresElevationApproval(cap)).toBe(expected);
    }
  );
});

describe("isOwnerElevationGrantActive", () => {
  afterEach(() => vi.useRealTimers());

  it("treats a persistent active grant (no expiry) as live", () => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset);
    expect(isOwnerElevationGrantActive(grant)).toBe(true);
  });

  it("treats a revoked grant as inactive", () => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset, { status: "revoked", revokedAt: "2026-06-02T00:00:00.000Z" });
    expect(isOwnerElevationGrantActive(grant)).toBe(false);
  });

  it("treats an expired grant as inactive at/after expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T00:00:00.000Z"));
    const dataset = createDemoDataset();
    const expired = pushGrant(dataset, { expiresAt: "2026-06-09T23:59:59.000Z" });
    const future = pushGrant(dataset, { expiresAt: "2026-06-11T00:00:00.000Z" });
    expect(isOwnerElevationGrantActive(expired)).toBe(false);
    expect(isOwnerElevationGrantActive(future)).toBe(true);
  });
});

describe("resolveOwnerElevation", () => {
  it("returns empty when no grant exists", () => {
    const dataset = createDemoDataset();
    const resolved = resolveOwnerElevation(dataset, WS, ACTOR);
    expect(resolved.grant).toBeUndefined();
    expect(resolved.tier).toBeUndefined();
    expect(resolved.capabilities).toEqual([]);
  });

  it("resolves the only active grant", () => {
    const dataset = createDemoDataset();
    pushGrant(dataset, { tier: "admin" });
    const resolved = resolveOwnerElevation(dataset, WS, ACTOR);
    expect(resolved.tier).toBe("admin");
    expect(resolved.capabilities).toEqual(capabilitiesForTier("admin"));
  });

  it("collapses multiple active grants to the strongest tier", () => {
    const dataset = createDemoDataset();
    pushGrant(dataset, { id: "grant_build", tier: "build" });
    pushGrant(dataset, { id: "grant_root", tier: "root" });
    const resolved = resolveOwnerElevation(dataset, WS, ACTOR);
    expect(resolved.tier).toBe("root");
  });

  it("ignores revoked and expired grants when resolving", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T00:00:00.000Z"));
    const dataset = createDemoDataset();
    pushGrant(dataset, { id: "grant_revoked_root", tier: "root", status: "revoked" });
    pushGrant(dataset, { id: "grant_expired_admin", tier: "admin", expiresAt: "2026-06-01T00:00:00.000Z" });
    pushGrant(dataset, { id: "grant_active_build", tier: "build" });
    const resolved = resolveOwnerElevation(dataset, WS, ACTOR);
    expect(resolved.tier).toBe("build");
    vi.useRealTimers();
  });

  it("scopes by workspace and actor", () => {
    const dataset = createDemoDataset();
    pushGrant(dataset, { actorId: "agent_claude_code", tier: "root" });
    const resolved = resolveOwnerElevation(dataset, WS, ACTOR);
    expect(resolved.tier).toBeUndefined();
  });
});

describe("actorHasElevationCapability", () => {
  it("is true only when the resolved tier covers the capability", () => {
    const dataset = createDemoDataset();
    pushGrant(dataset, { tier: "admin" });
    expect(actorHasElevationCapability(dataset, WS, ACTOR, "member.manage")).toBe(true);
    expect(actorHasElevationCapability(dataset, WS, ACTOR, "agent.mint")).toBe(false);
  });

  it("is false with no grant", () => {
    const dataset = createDemoDataset();
    expect(actorHasElevationCapability(dataset, WS, ACTOR, "workspace.create")).toBe(false);
  });
});

describe("createOwnerElevationGrant", () => {
  it("mints a grant + receipt when the workspace owner authorizes it", () => {
    const dataset = createDemoDataset();
    const { grant, receipt } = createOwnerElevationGrant({
      dataset,
      workspaceId: WS,
      actorId: ACTOR,
      tier: "root",
      principalId: OWNER,
      reason: "trusted automation"
    });
    expect(grant.status).toBe("active");
    expect(grant.tier).toBe("root");
    expect(grant.ownerId).toBe(OWNER);
    expect(grant.grantedBy).toBe(OWNER);
    expect(receipt.toolName).toBe("hub_grant_owner_elevation");
    expect(receipt.riskLevel).toBe("destructive");
  });

  it("rejects a non-owner grantor (no self-grant)", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: ACTOR, tier: "root", principalId: "user_intruder" })
    ).toThrow(/workspace owner; an agent cannot self-grant/);
  });

  it.each([
    ["an empty string", ""],
    ["a blank string", "  "],
    ["another user", "user_intruder"]
  ])("refuses a supplied grantedBy that is %s, and writes nothing", (_label, grantedBy) => {
    const dataset = createDemoDataset();
    const before = JSON.stringify(dataset);
    for (const principalId of [OWNER, ACTOR]) {
      expect(() =>
        createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: ACTOR, tier: "root", principalId, grantedBy })
      ).toThrow(/^Granting owner elevation does not accept a caller-supplied authorizer \(grantedBy\)/);
    }
    expect(JSON.stringify(dataset)).toBe(before);
  });

  it("accepts an absent grantedBy and one that confirms the derived owner", () => {
    for (const grantedBy of [undefined, OWNER]) {
      const dataset = createDemoDataset();
      const { grant } = createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER, grantedBy });
      expect(grant.grantedBy).toBe(OWNER);
    }
  });

  it("tells a non-owner only that the owner is required, even with an empty grantedBy", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: ACTOR, tier: "root", principalId: "user_intruder", grantedBy: "" })
    ).toThrow(/workspace owner; an agent cannot self-grant/);
  });

  it("rejects an unknown workspace", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createOwnerElevationGrant({ dataset, workspaceId: "ws_missing", actorId: ACTOR, tier: "build", principalId: OWNER })
    ).toThrow(/known workspace/);
  });

  it("rejects an unknown actor", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: "agent_ghost", tier: "build", principalId: OWNER })
    ).toThrow(/known agent identity/);
  });

  it("rejects an actor that does not belong to the workspace owner", () => {
    const dataset = createDemoDataset();
    const foreign: HubActor = {
      id: "agent_foreign",
      workspaceId: WS,
      ownerId: "user_someone_else",
      surface: "codex",
      label: "foreign",
      displayName: "Foreign agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"]
    };
    dataset.actors.push(foreign);
    expect(() =>
      createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: "agent_foreign", tier: "build", principalId: OWNER })
    ).toThrow(/belong to the workspace owner/);
  });
});

describe("revokeOwnerElevationGrant", () => {
  it("revokes a live grant and emits a receipt", () => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset, { tier: "root" });
    const { grant: revoked, receipt } = revokeOwnerElevationGrant({
      dataset,
      workspaceId: WS,
      grant,
      principalId: OWNER,
      reason: "no longer trusted"
    });
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedBy).toBe(OWNER);
    expect(revoked.revokedAt).toBeTruthy();
    expect(receipt.toolName).toBe("hub_revoke_owner_elevation");
    expect(isOwnerElevationGrantActive(revoked)).toBe(false);
  });

  it("rejects a non-owner revoker", () => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset);
    expect(() =>
      revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId: "user_intruder" })
    ).toThrow(/requires the workspace owner/);
  });

  it.each([
    ["an empty string", ""],
    ["a blank string", "  "],
    ["another user", "user_intruder"]
  ])("refuses a supplied revokedBy that is %s, and leaves the grant live", (_label, revokedBy) => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset, { tier: "root" });
    const before = JSON.stringify(dataset);
    for (const principalId of [OWNER, ACTOR]) {
      expect(() =>
        revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId, revokedBy })
      ).toThrow(/^Revoking owner elevation does not accept a caller-supplied authorizer \(revokedBy\)/);
    }
    expect(JSON.stringify(dataset)).toBe(before);
    expect(grant.status).toBe("active");
  });

  it("accepts an absent revokedBy and one that confirms the derived owner", () => {
    for (const revokedBy of [undefined, OWNER]) {
      const dataset = createDemoDataset();
      const grant = pushGrant(dataset);
      expect(revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId: OWNER, revokedBy }).grant.revokedBy).toBe(OWNER);
    }
  });

  it("rejects a grant from another workspace", () => {
    const dataset = createDemoDataset();
    const grant = pushGrant(dataset, { workspaceId: "ws_other" });
    expect(() =>
      revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId: OWNER })
    ).toThrow(/does not belong to this workspace/);
  });
});
