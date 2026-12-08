import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  OWNER_ALWAYS_APPROVE_CAPABILITIES,
  actorHasElevationCapability,
  ownerAlwaysApproveForTool,
  ownerLevelCapabilityForTool,
  requiresElevationApproval
} from "../src/owner-elevation.js";
import { evaluateToolPolicy } from "../src/policy-cedar.js";
import { evaluateGovernedToolPolicy } from "../src/tool-router/governed-policy.js";
import { effectiveToolTrustPolicyBundle } from "../src/trust-presets.js";
import { InMemoryHubStore } from "../src/store.js";

const WS = "ws_demo";
const OWNER = "user_avenox";
const ACTOR = "agent_codex";

describe("M37 — owner-elevation always-approve invariant is enforceable from a tool name", () => {
  describe("ownerLevelCapabilityForTool", () => {
    it("resolves both installed dotted tool names and legacy underscored hook names", () => {
      expect(ownerLevelCapabilityForTool("hub.create_project")).toBe("project.create");
      expect(ownerLevelCapabilityForTool("hub_create_project")).toBe("project.create");
      expect(ownerLevelCapabilityForTool("hub.rename_project")).toBe("project.rename");
      expect(ownerLevelCapabilityForTool("hub_rename_project")).toBe("project.rename");
    });
  });

  describe("ownerAlwaysApproveForTool", () => {
    it.each([
      // Always-approve set: destructive / identity-minting, per-action approval even under root.
      ["hub_delete_workspace", true],
      ["hub_delete_project", true],
      ["hub_mint_agent", true],
      // Owner-level but NOT always-approve: a live grant lets these run without a per-action tap.
      ["hub_create_workspace", false],
      ["hub_rename_workspace", false],
      ["hub_create_project", false],
      ["hub_rename_project", false],
      ["hub_manage_member", false],
      ["hub_manage_seat", false],
      ["hub_manage_connector", false],
      ["hub_manage_policy", false],
      // Grant-lifecycle tools are intentionally not facet-mapped (owner-only by their own chokepoint).
      ["hub_grant_owner_elevation", false],
      ["hub_revoke_owner_elevation", false],
      // Ordinary / unknown tools never touch the elevation gate.
      ["github.push_branch", false],
      ["totally_unknown_tool", false]
    ] as Array<[string, boolean]>)("%s → always-approve=%s", (toolName, expected) => {
      expect(ownerAlwaysApproveForTool(toolName)).toBe(expected);
    });
  });

  describe("OWNER_ALWAYS_APPROVE_CAPABILITIES", () => {
    it("is exactly the destructive/identity-minting set, in root order", () => {
      expect(OWNER_ALWAYS_APPROVE_CAPABILITIES).toEqual(["workspace.delete", "project.delete", "agent.mint"]);
    });

    it("every listed capability requires a per-action approval", () => {
      for (const capability of OWNER_ALWAYS_APPROVE_CAPABILITIES) {
        expect(requiresElevationApproval(capability)).toBe(true);
      }
    });
  });

  it("still demands per-action approval for delete/mint even under an active ROOT grant", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: OWNER });

    // The root grant covers workspace.delete — the actor is allowed to ACT…
    expect(actorHasElevationCapability(store.snapshot(), WS, ACTOR, "workspace.delete")).toBe(true);
    // …but the always-approve invariant is grant-independent: delete/mint STILL require a per-action tap.
    expect(ownerAlwaysApproveForTool("hub_delete_workspace")).toBe(true);
    expect(ownerAlwaysApproveForTool("hub_mint_agent")).toBe(true);
    expect(requiresElevationApproval("workspace.delete")).toBe(true);
  });
});

describe("evaluateToolPolicy owner always-approve gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["hub_delete_workspace", false, "needs_approval"],
    ["hub_delete_workspace", true, "allow"],
    ["hub_delete_project", false, "needs_approval"],
    ["hub_delete_project", true, "allow"],
    ["hub_mint_agent", false, "needs_approval"],
    ["hub_mint_agent", true, "allow"]
  ] as const)("root plus always_allow for %s with approval=%s yields %s", (name, approvalPresent, expected) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: OWNER });
    const tool = {
      id: `tool_${name}`, workspaceId: WS, scope: "global" as const, provider: "native" as const,
      name, namespace: "hub", description: "Synthetic owner delete/mint operation.",
      riskLevel: "destructive" as const, requiresApproval: true, inputSchema: {}
    };
    const scope = { workspaceId: WS, actorId: ACTOR, actorRole: "owner" as const, surface: "codex" as const };
    store.upsertToolTrustPreset({
      dataset: store.snapshot(), ...scope, toolPattern: name, riskLevel: tool.riskLevel,
      decision: "always_allow", adminOwnerConfirmation: true, reason: "Owner preset cannot waive a per-action tap."
    });
    const capability = ownerLevelCapabilityForTool(name);
    if (!capability) throw new Error("missing synthetic owner capability");
    const result = evaluateToolPolicy({
      ...scope, tool, approvalPresent, ownerLevelAction: true,
      ownerElevationGranted: actorHasElevationCapability(store.snapshot(), WS, ACTOR, capability),
      ownerAlwaysApprove: ownerAlwaysApproveForTool(name),
      bundle: effectiveToolTrustPolicyBundle({ dataset: store.snapshot(), ...scope, tool })
    });
    expect(result.decision).toBe(expected);
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    if (!approvalPresent) {
      expect(result.reason).toMatch(/Owner-level delete\/mint capabilities require a per-action approval even under an elevation grant\./);
      const governedInput = { dataset: store.snapshot(), ...scope, tool, context: {} };
      const binding = evaluateGovernedToolPolicy({ ...governedInput, activeYolo: false });
      expect(binding.policy.decision).toBe("needs_approval");
      const yolo = evaluateGovernedToolPolicy({ ...governedInput, activeYolo: true });
      expect(yolo.policy.decision).toBe("allow");
      expect(yolo.yoloRecommendedDecision).toBe("needs_approval");
    }
  });
});
