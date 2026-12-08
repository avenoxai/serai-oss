import { describe, expect, it } from "vitest";
import {
  approvalRequiredByDefault,
  applyGovernedPolicyPosture,
  auditRouteForPolicyDecision,
  createPolicyDecisionEvent,
  POLICY_ENGINE_FAILURE_REASON_PREFIX,
  getDefaultPolicyEngine,
  hasSeatPermission,
  minimumRoleForPermission,
  mostRestrictiveDecision,
  permissionsForSeatRole,
  requiresApproval,
  riskRank,
  seatRoleRank,
  setDefaultPolicyEngine,
  toolToPolicyResource,
  type PolicyDecision,
  type PolicyEngine,
  type PolicyEvaluationResult
} from "../src/policy.js";
import { evaluateToolPolicy } from "../src/policy-cedar.js";
import type { PermissionLevel, RiskLevel, SeatRole, ToolCatalogEntry } from "../src/types.js";

const ALL_ROLES: SeatRole[] = ["owner", "admin", "editor", "operator", "viewer"];
const ALL_PERMISSIONS: PermissionLevel[] = ["read", "write", "admin"];
const ALL_RISK_LEVELS: RiskLevel[] = ["read", "write", "external", "destructive"];

describe("policy decision algebra", () => {
  const decisions: PolicyDecision[] = ["allow", "needs_approval", "block"];

  it("is associative, commutative and idempotent for every combination of restrictions", () => {
    for (const left of decisions) {
      expect(mostRestrictiveDecision(left, left)).toBe(left);
      for (const right of decisions) {
        expect(mostRestrictiveDecision(left, right)).toBe(mostRestrictiveDecision(right, left));
        expect(decisions.indexOf(mostRestrictiveDecision(left, right))).toBe(Math.max(decisions.indexOf(left), decisions.indexOf(right)));
        for (const third of decisions) {
          expect(mostRestrictiveDecision(mostRestrictiveDecision(left, right), third))
            .toBe(mostRestrictiveDecision(left, mostRestrictiveDecision(right, third)));
        }
      }
    }
  });

  it.each(decisions)("governed yolo records %s without enforcing a policy gate", (decision) => {
    const policy: PolicyEvaluationResult = {
      decision, reason: "An injected engine verdict.", bundleId: "test", bundleVersion: "1",
      matchedPolicyIds: [], slicedPolicyIds: [], evaluationMs: 0,
      executeAllowed: decision !== "block", executeWithoutApprovalAllowed: decision === "allow"
    };
    expect(applyGovernedPolicyPosture(policy, false)).toBe(policy);
    const projected = applyGovernedPolicyPosture(policy, true);
    expect(projected.decision).toBe("allow");
    if (decision !== "allow") {
      expect(projected.executeAllowed).toBe(true);
      expect(projected.executeWithoutApprovalAllowed).toBe(true);
      expect(projected.explanation).toEqual({ binding: "operating_mode", contributions: [
        { source: "engine", decision, basis: "policy_result" },
        { source: "operating_mode", decision: "allow", basis: "yolo_policy_advisory" }
      ] });
    } else {
      expect(projected).toBe(policy);
    }
  });

  const malformedDecisions = [
    { label: "unknown", invalid: "unknown" },
    { label: "constructor", invalid: "constructor" },
    { label: "__proto__", invalid: "__proto__" },
    { label: "undefined", invalid: undefined },
    { label: "null", invalid: null },
    ...["allow", "needs_approval", "block"].flatMap((decision) => [
      { label: `array ${decision}`, invalid: [decision] },
      { label: `boxed ${decision}`, invalid: new String(decision) },
      { label: `coercible ${decision}`, invalid: { toString: () => decision } }
    ])
  ];

  it.each(malformedDecisions)("rejects malformed runtime decisions in the join: $label", ({ invalid }) => {
    expect(() => mostRestrictiveDecision("allow", invalid as PolicyDecision)).toThrow("Invalid policy decision.");
  });

  it.each(malformedDecisions)("rejects malformed runtime decisions from an overlay: $label", ({ invalid }) => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", actorRole: "owner",
      tool: toolFixture({ riskLevel: "read" }), authoredDenyOverride: () => invalid as PolicyDecision
    });
    expect(result).toMatchObject({ decision: "block", reasonCode: "engine_failure", executeAllowed: false, executeWithoutApprovalAllowed: false });
    expect(result.explanation?.binding).toBe("engine_failure");
  });

  it.each(malformedDecisions)("rejects malformed runtime decisions from an engine: $label", ({ invalid }) => {
    const engine = getDefaultPolicyEngine();
    const malformedEngine: PolicyEngine = {
      evaluate: (input) => ({ ...engine.evaluate(input), decision: invalid as PolicyDecision }),
      explain: (input) => engine.explain(input),
      validateDraft: (text) => engine.validateDraft(text),
      simulate: (cases) => engine.simulate(cases)
    };
    expect(evaluateToolPolicy({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", actorRole: "owner",
      tool: toolFixture({ riskLevel: "read" }), engine: malformedEngine
    })).toMatchObject({ decision: "block", reasonCode: "engine_failure" });
  });
});

function toolFixture(input: { riskLevel: RiskLevel; requiresApproval?: boolean }): ToolCatalogEntry {
  return {
    id: `tool_${input.riskLevel}_${input.requiresApproval ? "explicit" : "default"}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: `test.${input.riskLevel}`,
    namespace: "test",
    description: "Policy test fixture",
    riskLevel: input.riskLevel,
    requiresApproval: input.requiresApproval ?? false,
    inputSchema: {}
  };
}

describe("approvalRequiredByDefault", () => {
  it("contains exactly the four canonical risk levels", () => {
    expect(Object.keys(approvalRequiredByDefault).sort()).toEqual(
      [...ALL_RISK_LEVELS].sort()
    );
  });

  it("treats read as non-blocking by default", () => {
    expect(approvalRequiredByDefault.read).toBe(false);
  });

  it("treats write as approval-required by default", () => {
    expect(approvalRequiredByDefault.write).toBe(true);
  });

  it("treats external as approval-required by default", () => {
    expect(approvalRequiredByDefault.external).toBe(true);
  });

  it("treats destructive as approval-required by default", () => {
    expect(approvalRequiredByDefault.destructive).toBe(true);
  });
});

describe("requiresApproval", () => {
  describe("when requiresApproval flag is true on the entry", () => {
    it.each(ALL_RISK_LEVELS)(
      "returns true regardless of riskLevel=%s",
      (riskLevel) => {
        expect(requiresApproval({ riskLevel, requiresApproval: true })).toBe(true);
      }
    );
  });

  describe("when requiresApproval flag is false on the entry", () => {
    it("falls back to default false for read", () => {
      expect(requiresApproval({ riskLevel: "read", requiresApproval: false })).toBe(false);
    });

    it("falls back to default true for write", () => {
      expect(requiresApproval({ riskLevel: "write", requiresApproval: false })).toBe(true);
    });

    it("falls back to default true for external", () => {
      expect(requiresApproval({ riskLevel: "external", requiresApproval: false })).toBe(true);
    });

    it("falls back to default true for destructive", () => {
      expect(requiresApproval({ riskLevel: "destructive", requiresApproval: false })).toBe(true);
    });
  });
});

describe("toolToPolicyResource", () => {
  it("maps a read tool into a policy Tool resource without forcing approval", () => {
    expect(toolToPolicyResource(toolFixture({ riskLevel: "read" }))).toEqual({
      kind: "Tool",
      id: "test.read",
      riskLevel: "read",
      requiresApproval: false,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
  });

  it.each([
    ["write", true],
    ["external", true],
    ["destructive", true]
  ] as const)("marks default-gated %s tools as requiring approval", (riskLevel, expected) => {
    expect(toolToPolicyResource(toolFixture({ riskLevel })).requiresApproval).toBe(expected);
  });

  it("preserves an explicit approval requirement on an otherwise ungated read tool", () => {
    expect(toolToPolicyResource(toolFixture({ riskLevel: "read", requiresApproval: true }))).toMatchObject({
      riskLevel: "read",
      requiresApproval: true
    });
  });

  it("omits projectId for global tools while preserving workspace scope", () => {
    const tool = toolFixture({ riskLevel: "read" });
    delete tool.projectId;
    tool.scope = "global";

    expect(toolToPolicyResource(tool)).toEqual({
      kind: "Tool",
      id: "test.read",
      riskLevel: "read",
      requiresApproval: false,
      workspaceId: "ws_demo",
      projectId: undefined
    });
  });
});

describe("evaluateToolPolicy default Cedar bundle parity", () => {
  it.each(
    ALL_RISK_LEVELS.flatMap((riskLevel) =>
      ALL_ROLES.map((role) => ({ riskLevel, role, explicitRequiresApproval: false }))
    )
  )(
    "matches legacy requiresApproval for riskLevel=$riskLevel role=$role",
    ({ riskLevel, role }) => {
      const tool = toolFixture({ riskLevel });
      const legacyRequiresApproval = requiresApproval(tool);
      const result = evaluateToolPolicy({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: `agent_${role}`,
        actorRole: role,
        surface: "codex",
        tool
      });
      expect(result.decision).toBe(legacyRequiresApproval ? "needs_approval" : "allow");
      expect(result.executeAllowed).toBe(true);
    }
  );

  it.each(ALL_ROLES)(
    "preserves explicit requiresApproval=true even for read tools, role=%s",
    (role) => {
      const tool = toolFixture({ riskLevel: "read", requiresApproval: true });
      const result = evaluateToolPolicy({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: `agent_${role}`,
        actorRole: role,
        surface: "codex",
        tool
      });
      expect(requiresApproval(tool)).toBe(true);
      expect(result.decision).toBe("needs_approval");
    }
  );

  it("blocks an unknown tool before approval evaluation", () => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
  });

  it("blocks known tools when the actor has no active workspace role", () => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_missing",
      surface: "codex",
      tool: toolFixture({ riskLevel: "read" })
    });

    expect(result.decision).toBe("block");
    expect(result.reason).toMatch(/active workspace role/);
    expect(result.executeAllowed).toBe(false);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
  });

  it("allows a gated tool when a valid approval is already present", () => {
    const tool = toolFixture({ riskLevel: "write" });
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool,
      approvalPresent: true
    });
    expect(requiresApproval(tool)).toBe(true);
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/approval receipt is present/);
  });
});

describe("auditRouteForPolicyDecision", () => {
  it("routes pure allow policy decisions into 90-day policy_decision_events", () => {
    const route = auditRouteForPolicyDecision({
      decision: "allow",
      now: new Date("2026-05-20T00:00:00.000Z")
    });
    expect(route.route).toBe("policy_decision_event");
    expect(route.expiresAt).toBe("2026-08-18T00:00:00.000Z");
  });

  it.each([
    { decision: "block" as const },
    { decision: "needs_approval" as const },
    { decision: "allow" as const, approvalPresent: true },
    { decision: "allow" as const, eventKind: "policy_change" as const },
    { decision: "allow" as const, eventKind: "execution" as const }
  ])("keeps receipt-ledger events as receipts: %j", (input) => {
    expect(auditRouteForPolicyDecision(input).route).toBe("receipt");
  });
});

describe("createPolicyDecisionEvent", () => {
  it("reserves provenance metadata fields even when caller metadata tries to override them", () => {
    const event = createPolicyDecisionEvent({
      evaluationInput: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        actorRole: "owner",
        surface: "codex",
        now: new Date("2026-05-20T00:00:00.000Z"),
        resource: {
          kind: "Tool",
          id: "hub.get_context",
          riskLevel: "read",
          requiresApproval: false,
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        }
      },
      result: {
        decision: "allow",
        reason: "system policy reason",
        bundleId: "bundle_test",
        bundleVersion: "v1",
        matchedPolicyIds: ["policy.allow"],
        slicedPolicyIds: ["policy.allow"],
        evaluationMs: 1
      },
      metadata: {
        reason: "caller spoofed reason",
        auditRoute: "caller spoofed route",
        inspectorRecommendedAction: "allow"
      }
    });

    expect(event).toBeDefined();
    expect(event?.metadata).toMatchObject({
      reason: "system policy reason",
      auditRoute: "Pure allow policy decisions are retained as lightweight 90-day policy_decision_events.",
      inspectorRecommendedAction: "allow"
    });
  });
});

describe("riskRank", () => {
  it("places read at the lowest rank (0)", () => {
    expect(riskRank("read")).toBe(0);
  });

  it("places write above read", () => {
    expect(riskRank("write")).toBe(1);
  });

  it("places external above write", () => {
    expect(riskRank("external")).toBe(2);
  });

  it("places destructive at the highest rank", () => {
    expect(riskRank("destructive")).toBe(3);
  });

  it("produces a strictly increasing sequence across the canonical risk ladder", () => {
    expect(riskRank("read")).toBeLessThan(riskRank("write"));
    expect(riskRank("write")).toBeLessThan(riskRank("external"));
    expect(riskRank("external")).toBeLessThan(riskRank("destructive"));
  });

  it("returns -1 for an unknown risk level (Array.indexOf sentinel)", () => {
    // Documenting current behavior: implementation uses Array.indexOf, which
    // returns -1 for values not present in the canonical ladder.
    expect(riskRank("nonexistent" as RiskLevel)).toBe(-1);
  });
});

describe("seatRoleRank", () => {
  it("ranks owner highest at 50", () => {
    expect(seatRoleRank.owner).toBe(50);
  });

  it("ranks admin second at 40", () => {
    expect(seatRoleRank.admin).toBe(40);
  });

  it("ranks editor middle at 30", () => {
    expect(seatRoleRank.editor).toBe(30);
  });

  it("ranks operator at 20 (intentionally below editor)", () => {
    expect(seatRoleRank.operator).toBe(20);
  });

  it("ranks viewer lowest at 10", () => {
    expect(seatRoleRank.viewer).toBe(10);
  });

  it("enforces strict ordering owner > admin > editor > operator > viewer", () => {
    expect(seatRoleRank.owner).toBeGreaterThan(seatRoleRank.admin);
    expect(seatRoleRank.admin).toBeGreaterThan(seatRoleRank.editor);
    expect(seatRoleRank.editor).toBeGreaterThan(seatRoleRank.operator);
    expect(seatRoleRank.operator).toBeGreaterThan(seatRoleRank.viewer);
  });

  it("covers exactly the five canonical seat roles", () => {
    expect(Object.keys(seatRoleRank).sort()).toEqual([...ALL_ROLES].sort());
  });
});

describe("minimumRoleForPermission", () => {
  it("requires viewer for read", () => {
    expect(minimumRoleForPermission.read).toBe("viewer");
  });

  it("requires editor for write", () => {
    expect(minimumRoleForPermission.write).toBe("editor");
  });

  it("requires admin for admin", () => {
    expect(minimumRoleForPermission.admin).toBe("admin");
  });

  it("covers exactly the three canonical permission levels", () => {
    expect(Object.keys(minimumRoleForPermission).sort()).toEqual(
      [...ALL_PERMISSIONS].sort()
    );
  });
});

describe("hasSeatPermission (full 5x3 matrix)", () => {
  // Expected matrix per source:
  //   permission rank required: read=viewer(10), write=editor(30), admin=admin(40)
  //   role ranks: owner=50, admin=40, editor=30, operator=20, viewer=10
  // So permission allowed if role rank >= required rank.
  type Cell = { role: SeatRole; permission: PermissionLevel; expected: boolean };
  const cells: Cell[] = [
    // owner (50) >= all
    { role: "owner", permission: "read", expected: true },
    { role: "owner", permission: "write", expected: true },
    { role: "owner", permission: "admin", expected: true },
    // admin (40) >= read(10), write(30), admin(40)
    { role: "admin", permission: "read", expected: true },
    { role: "admin", permission: "write", expected: true },
    { role: "admin", permission: "admin", expected: true },
    // editor (30) >= read, write; but 30 < 40 so NOT admin
    { role: "editor", permission: "read", expected: true },
    { role: "editor", permission: "write", expected: true },
    { role: "editor", permission: "admin", expected: false },
    // operator (20) >= read(10); but 20 < 30 so NOT write or admin
    { role: "operator", permission: "read", expected: true },
    { role: "operator", permission: "write", expected: false },
    { role: "operator", permission: "admin", expected: false },
    // viewer (10) >= read(10) only
    { role: "viewer", permission: "read", expected: true },
    { role: "viewer", permission: "write", expected: false },
    { role: "viewer", permission: "admin", expected: false }
  ];

  it.each(cells)(
    "$role × $permission => $expected",
    ({ role, permission, expected }) => {
      expect(hasSeatPermission(role, permission)).toBe(expected);
    }
  );

  it("owner has every canonical permission", () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(hasSeatPermission("owner", permission)).toBe(true);
    }
  });

  it("viewer has read but neither write nor admin", () => {
    expect(hasSeatPermission("viewer", "read")).toBe(true);
    expect(hasSeatPermission("viewer", "write")).toBe(false);
    expect(hasSeatPermission("viewer", "admin")).toBe(false);
  });

  it("editor has read+write but not admin (boundary at admin rank)", () => {
    expect(hasSeatPermission("editor", "read")).toBe(true);
    expect(hasSeatPermission("editor", "write")).toBe(true);
    expect(hasSeatPermission("editor", "admin")).toBe(false);
  });

  it("operator (rank 20) lacks write because operator < editor (rank 30)", () => {
    expect(seatRoleRank.operator).toBeLessThan(seatRoleRank.editor);
    expect(hasSeatPermission("operator", "write")).toBe(false);
  });
});

describe("permissionsForSeatRole", () => {
  it("returns [] when role is undefined", () => {
    expect(permissionsForSeatRole(undefined)).toEqual([]);
  });

  it("returns [] when no role is passed (default omitted argument)", () => {
    expect(permissionsForSeatRole()).toEqual([]);
  });

  it("returns ['read'] for viewer", () => {
    expect(permissionsForSeatRole("viewer")).toEqual(["read"]);
  });

  it("returns ['read'] for operator (operator < editor so no write)", () => {
    expect(permissionsForSeatRole("operator")).toEqual(["read"]);
  });

  it("returns ['read','write'] for editor", () => {
    expect(permissionsForSeatRole("editor")).toEqual(["read", "write"]);
  });

  it("returns ['read','write','admin'] for admin", () => {
    expect(permissionsForSeatRole("admin")).toEqual(["read", "write", "admin"]);
  });

  it("returns ['read','write','admin'] for owner", () => {
    expect(permissionsForSeatRole("owner")).toEqual(["read", "write", "admin"]);
  });

  it("preserves canonical ['read','write','admin'] ordering for fully-permissioned roles", () => {
    expect(permissionsForSeatRole("owner")).toEqual(["read", "write", "admin"]);
    expect(permissionsForSeatRole("admin")).toEqual(["read", "write", "admin"]);
  });
});

describe("evaluateToolPolicy fail-closed", () => {
  it("maps a thrown authored deny overlay to a deterministic block", () => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool: toolFixture({ riskLevel: "read" }),
      authoredDenyOverride() {
        throw new Error("overlay failed");
      }
    });

    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.reason).toMatch(/Policy engine evaluation failed; failing closed to block: overlay failed/);
    expect(result.reasonCode).toBe("engine_failure");
  });

  it("carries the engine_failure code however the thrown text reads, and keeps the exported prefix on the reason", () => {
    // The code is the contract a surface branches on: it must not depend on what was thrown,
    // including a non-Error value and text that itself imitates the fixed prefix.
    for (const thrown of [new Error(""), "plain string", undefined, new Error(POLICY_ENGINE_FAILURE_REASON_PREFIX)]) {
      const result = evaluateToolPolicy({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        actorRole: "owner",
        surface: "codex",
        tool: toolFixture({ riskLevel: "read" }),
        engine: {
          ...getDefaultPolicyEngine(),
          evaluate() {
            throw thrown;
          }
        }
      });
      expect(result.decision).toBe("block");
      expect(result.executeAllowed).toBe(false);
      expect(result.executeWithoutApprovalAllowed).toBe(false);
      expect(result.reasonCode).toBe("engine_failure");
      expect(result.reason.startsWith(POLICY_ENGINE_FAILURE_REASON_PREFIX)).toBe(true);
    }
  });

  it.each([
    ["an unregistered tool", { tool: undefined, actorRole: "owner" as const }],
    ["a caller with no workspace role", { tool: toolFixture({ riskLevel: "read" }), actorRole: undefined }],
    ["an allowed read", { tool: toolFixture({ riskLevel: "read" }), actorRole: "owner" as const }],
    ["a write that needs approval", { tool: toolFixture({ riskLevel: "write" }), actorRole: "owner" as const }],
    ["a role the bundle blocks", { tool: toolFixture({ riskLevel: "write" }), actorRole: "viewer" as const }]
  ])("leaves the code absent on %s", (_label, overrides) => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      ...overrides
    });
    expect("reasonCode" in result).toBe(false);
    expect(result.reason.startsWith(POLICY_ENGINE_FAILURE_REASON_PREFIX)).toBe(false);
  });

  it("keeps the code absent when an authored overlay tightens a healthy verdict", () => {
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool: toolFixture({ riskLevel: "read" }),
      authoredDenyOverride: () => "block"
    });
    expect(result.decision).toBe("block");
    expect("reasonCode" in result).toBe(false);
  });

  it("maps a thrown policy-engine error to a deterministic block instead of propagating", () => {
    // Importing policy-cedar.js registers the real Cedar engine; swap in an engine whose evaluate
    // throws (mirrors a WASM/runtime failure) via the public registration API — no internal mocking.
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
      const result = evaluateToolPolicy({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        actorRole: "owner",
        surface: "codex",
        tool: toolFixture({ riskLevel: "write" })
      });
      expect(result.decision).toBe("block");
      expect(result.executeAllowed).toBe(false);
      expect(result.executeWithoutApprovalAllowed).toBe(false);
      expect(result.reason).toMatch(/failing closed/i);
      expect(result.reason).toContain("simulated WASM failure");
      expect(result.reasonCode).toBe("engine_failure");
    } finally {
      setDefaultPolicyEngine(original);
    }
  });

  it("restores normal evaluation after the engine is healthy again", () => {
    // Guards against test-order leakage: the real engine must still allow/needs_approval normally.
    const result = evaluateToolPolicy({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool: toolFixture({ riskLevel: "write" })
    });
    expect(result.decision).not.toBe("block");
  });
});
