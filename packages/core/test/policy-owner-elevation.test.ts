import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import { describe, expect, it } from "vitest";

import { CedarPolicyEngine, VEGRUN_CEDAR_SCHEMA } from "../src/policy-cedar.js";
import { createDefaultPolicyBundle, type PolicyEvaluationInput } from "../src/policy.js";

function ownerLevelToolInput(input?: Partial<PolicyEvaluationInput>): PolicyEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    actorRole: "owner",
    surface: "codex",
    resource: {
      kind: "Tool",
      id: "hub_create_workspace",
      riskLevel: "write",
      requiresApproval: false,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    },
    ownerLevelAction: true,
    ...input
  };
}

describe("owner-elevation policy facet", () => {
  it("declares the facet attributes in the Cedar schema (all actions parse)", () => {
    expect(cedar.checkParseSchema(VEGRUN_CEDAR_SCHEMA).type).toBe("success");
  });

  it("validates the default bundle including the new owner-elevation forbid rule", () => {
    const engine = new CedarPolicyEngine();
    const bundle = createDefaultPolicyBundle();
    expect(bundle.rules.some((rule) => rule.id === "default.tool.execute.owner_level_requires_elevation")).toBe(true);
    const validation = engine.validateDraft(bundle.rules.map((rule) => rule.policyText).join("\n\n"));
    expect(validation).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("BLOCKS an owner-level action when no live grant is present (sudo disabled)", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(ownerLevelToolInput({ ownerElevationGranted: false }));
    expect(result.decision).toBe("block");
  });

  it("ALLOWS a non-destructive owner-level action once a grant covers it (receipt-only)", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(
      ownerLevelToolInput({ ownerElevationGranted: true, resource: {
        kind: "Tool",
        id: "hub_create_workspace",
        riskLevel: "write",
        requiresApproval: false,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      } })
    );
    expect(result.decision).toBe("allow");
  });

  it("still requires per-action approval for a destructive owner-level action even when granted", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(
      ownerLevelToolInput({
        ownerElevationGranted: true,
        resource: {
          kind: "Tool",
          id: "hub_delete_workspace",
          riskLevel: "destructive",
          requiresApproval: true,
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        }
      })
    );
    expect(result.decision).toBe("needs_approval");
  });

  it("does not gate ordinary (non-owner-level) tool calls", () => {
    const engine = new CedarPolicyEngine();
    const allow = engine.evaluate(
      ownerLevelToolInput({
        ownerLevelAction: false,
        ownerElevationGranted: false,
        resource: {
          kind: "Tool",
          id: "hub_get_context",
          riskLevel: "read",
          requiresApproval: false,
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        }
      })
    );
    expect(allow.decision).toBe("allow");
  });

  it("blocks owner-level actions regardless of inherited owner role (role alone is not enough)", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(ownerLevelToolInput({ actorRole: "owner", ownerElevationGranted: false }));
    expect(result.decision).toBe("block");
  });
});
