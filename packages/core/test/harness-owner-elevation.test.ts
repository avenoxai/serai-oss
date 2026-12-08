import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { createOwnerElevationGrant } from "../src/owner-elevation.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import type { HubDataset, OwnerElevationTier, ToolCatalogEntry } from "../src/types.js";

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex";
const OWNER = "user_avenox";

// Register an owner-level hub tool in the demo catalog so the harness can resolve it. The NAME is
// what `ownerLevelCapabilityForTool` keys on; the riskLevel drives whether the post-grant decision
// is a clean allow (write) or falls through to a per-action approval (destructive).
function registerOwnerTool(
  dataset: HubDataset,
  name: string,
  riskLevel: ToolCatalogEntry["riskLevel"],
  requiresApproval = riskLevel !== "read"
): void {
  dataset.tools.push({
    id: `tool_${name}`,
    workspaceId: WS,
    scope: "global",
    provider: "native",
    name,
    namespace: "hub",
    description: `Owner-level operation ${name}.`,
    riskLevel,
    requiresApproval,
    inputSchema: { workspaceId: "string", name: "string?" }
  });
}

function grant(dataset: HubDataset, tier: OwnerElevationTier): void {
  const { grant } = createOwnerElevationGrant({ dataset, workspaceId: WS, actorId: ACTOR, tier, principalId: OWNER });
  dataset.ownerElevationGrants.push(grant);
}

function preTool(dataset: HubDataset, toolName: string) {
  return evaluateHookEvent(dataset, {
    workspaceId: WS,
    projectId: PROJ,
    actorId: ACTOR,
    surface: "codex",
    eventName: "PreToolUse",
    toolName
  });
}

describe("harness PreToolUse — owner-elevation facet (live wiring)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-07T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hard-blocks an owner-level tool when the actor holds no elevation grant", () => {
    const dataset = createDemoDataset();
    registerOwnerTool(dataset, "hub_create_project", "write");

    const result = preTool(dataset, "hub_create_project");

    expect(result.decision).toBe("block");
    expect(result.reason).toMatch(/blocked by policy/);
    expect(result.receipt?.status).toBe("blocked");
  });

  it("unblocks an owner-level tool once a covering grant is active (the grant is what flips it)", () => {
    // The invariant the facet owns: WITHOUT a grant the call is a hard elevation block; WITH a
    // covering grant the same call passes the facet and flows into the ordinary risk pipeline. We
    // prove the grant is the sole differentiator by evaluating both on identical inputs.
    const ungranted = createDemoDataset();
    registerOwnerTool(ungranted, "hub_create_project", "write", false);
    expect(preTool(ungranted, "hub_create_project").decision).toBe("block");

    const granted = createDemoDataset();
    registerOwnerTool(granted, "hub_create_project", "write", false);
    grant(granted, "build");
    const result = preTool(granted, "hub_create_project");

    // No longer an elevation block — the grant carried it past the facet.
    expect(result.decision).not.toBe("block");
    expect(result.reason).not.toMatch(/blocked by policy/);
  });

  it("still demands per-action approval for an always-approve capability even under root", () => {
    const dataset = createDemoDataset();
    // project.delete is destructive and in the always-approve set: a root grant lets the agent ACT
    // but the risk machinery still requires a human tap before the delete executes.
    registerOwnerTool(dataset, "hub_delete_project", "destructive");
    grant(dataset, "root");

    const result = preTool(dataset, "hub_delete_project");

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
  });

  it("requires approval for a dotted delete tool under root despite always_allow", () => {
    const dataset = createDemoDataset();
    registerOwnerTool(dataset, "hub.delete_project", "destructive");
    grant(dataset, "root");
    const { preset } = createToolTrustPreset({
      dataset, workspaceId: WS, projectId: PROJ, actorId: ACTOR, actorRole: "owner",
      toolPattern: "hub.delete_project", riskLevel: "destructive", decision: "always_allow",
      adminOwnerConfirmation: true, reason: "Root preset cannot waive delete approval."
    });
    dataset.toolTrustPresets.push(preset);

    const result = preTool(dataset, "hub.delete_project");

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
    expect(result.receipt?.status).toBe("blocked");
  });

  it("blocks a delete-tier owner action when only a build grant is held (tier does not cover it)", () => {
    const dataset = createDemoDataset();
    registerOwnerTool(dataset, "hub_delete_project", "destructive");
    grant(dataset, "build");

    const result = preTool(dataset, "hub_delete_project");

    expect(result.decision).toBe("block");
  });

  it("leaves ordinary (non-owner-level) tools untouched by the facet", () => {
    const dataset = createDemoDataset();
    // github.push_branch is a normal write tool — not in the owner-level map. Without a grant it
    // still resolves through the ordinary risk path (needs_approval), NOT an elevation block.
    const result = preTool(dataset, "github.push_branch");

    expect(result.decision).toBe("needs_approval");
  });

  it("does not gate the grant-lifecycle tools through the facet (owner-only by their own chokepoint)", () => {
    const dataset = createDemoDataset();
    registerOwnerTool(dataset, "hub_grant_owner_elevation", "destructive");

    // No grant present; if this were facet-gated it would block on ownerLevelAction. Instead it
    // flows through the ordinary destructive-risk path → needs_approval.
    const result = preTool(dataset, "hub_grant_owner_elevation");

    expect(result.decision).toBe("needs_approval");
  });
});
