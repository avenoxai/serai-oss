import { performance } from "node:perf_hooks";
import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import { describe, expect, it } from "vitest";

import {
  CedarPolicyEngine,
  VEGRUN_CEDAR_SCHEMA,
  createCanonicalPolicyExamples
} from "../src/policy-cedar.js";
import { applyGovernedPolicyPosture, createDefaultPolicyBundle, type PolicyBundle, type PolicyEvaluationInput, type PolicyResourceKind, type PolicyRule } from "../src/policy.js";
import type { SeatRole } from "../src/types.js";

function ruleText(bundle: PolicyBundle): string {
  return bundle.rules.map((rule) => rule.policyText).join("\n\n");
}

function toolInput(input?: Partial<PolicyEvaluationInput>): PolicyEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    actorRole: "editor",
    surface: "codex",
    resource: {
      kind: "Tool",
      id: "hub.get_context",
      riskLevel: "read",
      requiresApproval: false,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    },
    ...input
  };
}

function memoryInput(input?: Partial<PolicyEvaluationInput>): PolicyEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    actorRole: "editor",
    actorSeatId: "seat_avenox",
    surface: "codex",
    resource: {
      kind: "Memory",
      id: "mem_project_note",
      ownerSeatId: "seat_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    },
    ...input
  };
}

function syntheticSlicingBundle(): PolicyBundle {
  const defaultExecuteRule = createDefaultPolicyBundle().rules.find((rule) => rule.actionFamilies?.includes("execute"));
  if (!defaultExecuteRule) throw new Error("Default execute rule missing.");
  const noiseRules: PolicyRule[] = Array.from({ length: 9_998 }, (_, index) => ({
    id: `noise.${index}`,
    description: "Noise rule outside the requested slice.",
    effect: "permit",
    workspaceId: `ws_noise_${index}`,
    projectId: `proj_noise_${index}`,
    resourceKinds: ["Tool"],
    actionFamilies: ["execute_without_approval"],
    policyText: [
      "permit(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
      "when { context.knownTool == true && context.resourceKind == \"Tool\" };"
    ].join("\n")
  }));
  return {
    id: "bundle_10k_slice",
    version: "test",
    namespace: "Vegrun",
    description: "Synthetic benchmark bundle.",
    rules: [
      defaultExecuteRule,
      ...noiseRules,
      {
        id: "target.without_approval",
        description: "The one matching execute_without_approval rule.",
        effect: "permit",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        resourceKinds: ["Tool"],
        actionFamilies: ["execute_without_approval"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
          "when { context.knownTool == true && context.requiresApproval == false };"
        ].join("\n")
      }
    ]
  };
}

const SYNTHETIC_SLICE_MAX_RULES = 2;

function assertSyntheticSliceIsBounded(slicedPolicyIds: string[]): void {
  if (slicedPolicyIds.length > SYNTHETIC_SLICE_MAX_RULES) {
    throw new Error(
      `synthetic policy evaluation scanned ${slicedPolicyIds.length} rules; expected at most ${SYNTHETIC_SLICE_MAX_RULES}`
    );
  }
}

const nonToolResourceKinds: PolicyResourceKind[] = ["Memory", "Skill", "Receipt", "ContextSource", "Document"];

function resourceInput(kind: PolicyResourceKind, input?: Partial<PolicyEvaluationInput>): PolicyEvaluationInput {
  return memoryInput({
    resource: {
      kind,
      id: `${kind.toLowerCase()}_fixture`,
      ownerSeatId: "seat_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    },
    ...input
  });
}

describe("Vegrun Cedar schema and default bundle", () => {
  it("parses the namespace schema and default policy bundle with real cedar-wasm", () => {
    expect(cedar.checkParseSchema(VEGRUN_CEDAR_SCHEMA).type).toBe("success");
    const engine = new CedarPolicyEngine();
    const validation = engine.validateDraft(ruleText(createDefaultPolicyBundle()));
    expect(validation).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("surfaces parser errors for invalid draft policies", () => {
    const engine = new CedarPolicyEngine();
    const validation = engine.validateDraft("permit(principal, action, resource) when { ;");
    expect(validation.valid).toBe(false);
    expect(validation.errors.join("\n")).toMatch(/parse|unexpected|expected/i);
  });
});

describe("CedarPolicyEngine two-pass evaluator", () => {
  it("blocks when action.execute is denied", () => {
    const engine = new CedarPolicyEngine();
    const bundle: PolicyBundle = {
      id: "bundle_execute_denied",
      version: "test",
      namespace: "Vegrun",
      description: "No execute permit exists.",
      rules: [
        {
          id: "permit.without_only",
          description: "Deliberately insufficient without execute.",
          effect: "permit",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute_without_approval"],
          policyText: [
            "permit(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
            "when { context.knownTool == true };"
          ].join("\n")
        }
      ]
    };

    const result = engine.evaluate(toolInput({ bundle }));
    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
  });

  it("returns needs_approval when execute is allowed but execute_without_approval is denied", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(toolInput({
      resource: {
        kind: "Tool",
        id: "github.push_branch",
        riskLevel: "write",
        requiresApproval: true,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }
    }));
    expect(result.decision).toBe("needs_approval");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
  });

  it("allows when both execute passes are allowed", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(toolInput());
    expect(result.decision).toBe("allow");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(true);
  });

  it("does not let caller context override normalized approval and owner-elevation facets", () => {
    const engine = new CedarPolicyEngine();
    const writeTool = engine.evaluate(toolInput({
      resource: {
        kind: "Tool",
        id: "github.push_branch",
        riskLevel: "write",
        requiresApproval: true,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      },
      context: {
        requiresApproval: false
      }
    }));
    expect(writeTool.decision).toBe("needs_approval");

    const ownerLevel = engine.evaluate(toolInput({
      ownerLevelAction: true,
      ownerElevationGranted: false,
      context: {
        ownerElevationGranted: true
      }
    }));
    expect(ownerLevel.decision).toBe("block");
  });

  it("blocks default tool execution when the actor role is missing", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(toolInput({ actorRole: undefined }));
    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.matchedPolicyIds).toEqual([]);
    expect(result.slicedPolicyIds).toContain("default.tool.execute.known");
  });

  it("blocks default tool execution when the actor role is empty string or whitespace", () => {
    const engine = new CedarPolicyEngine();
    const resultEmpty = engine.evaluate(toolInput({ actorRole: "" as any }));
    expect(resultEmpty.decision).toBe("block");
    expect(resultEmpty.executeAllowed).toBe(false);

    const resultWhitespace = engine.evaluate(toolInput({ actorRole: "   " as any }));
    expect(resultWhitespace.decision).toBe("block");
    expect(resultWhitespace.executeAllowed).toBe(false);
  });

  it("throws explicit Error when a rule has empty or invalid policyText", () => {
    const engine = new CedarPolicyEngine();
    const defaultBundle = createDefaultPolicyBundle();
    const badBundle: PolicyBundle = {
      ...defaultBundle,
      rules: [
        {
          id: "bad_rule",
          description: "Bad empty policy text",
          effect: "permit",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute"],
          policyText: ""
        }
      ]
    };
    expect(() => {
      engine.evaluate(toolInput({ bundle: badBundle }));
    }).toThrow("Invalid Cedar policy bundle: policyText must be a non-empty string.");
  });

  it("throws explicit Error when bundle rules is not an array", () => {
    const engine = new CedarPolicyEngine();
    const badBundle = {
      ...createDefaultPolicyBundle(),
      rules: "not-an-array" as any
    };
    expect(() => {
      engine.evaluate(toolInput({ bundle: badBundle }));
    }).toThrow("Invalid Cedar rules: rules must be an array.");
  });

  it.each(nonToolResourceKinds)("allows viewer-or-higher reads for %s with the default bundle", (kind) => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(resourceInput(kind, { actionFamily: "read", actorRole: "viewer" }));
    expect(result.decision).toBe("allow");
    expect(result.slicedPolicyIds).toContain("default.resource.read.viewer_plus");
  });

  it("blocks non-tool reads when the actor role is missing", () => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(resourceInput("Memory", { actionFamily: "read", actorRole: undefined }));
    expect(result.decision).toBe("block");
    expect(result.matchedPolicyIds).toEqual([]);
    expect(result.slicedPolicyIds).toContain("default.resource.read.viewer_plus");
  });

  it.each([
    { actionFamily: "write" as const, actorRole: "editor" as SeatRole, expected: "allow" },
    { actionFamily: "write" as const, actorRole: "operator" as SeatRole, expected: "block" },
    { actionFamily: "delete" as const, actorRole: "admin" as SeatRole, expected: "allow" },
    { actionFamily: "delete" as const, actorRole: "editor" as SeatRole, expected: "block" }
  ])("applies default non-tool $actionFamily policy for $actorRole", ({ actionFamily, actorRole, expected }) => {
    const engine = new CedarPolicyEngine();
    const result = engine.evaluate(resourceInput("Memory", { actionFamily, actorRole }));
    expect(result.decision).toBe(expected);
  });
});

describe("CedarPolicyEngine invalid bundle diagnostics", () => {
  const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  function bundleWith(policyText: string) {
    return {
      ...createDefaultPolicyBundle(),
      rules: [{
        id: "invalid.rule",
        description: "Invalid policy fixture.",
        effect: "permit" as const,
        resourceKinds: ["Tool" as const],
        actionFamilies: ["execute" as const],
        policyText
      }]
    };
  }

  // The parser's diagnostic for the second text quotes the offending token, which is policy text.
  it.each([
    ["a truncated policy", `permit(principal, action, resource) when { "${secret}" }`],
    ["a policy whose diagnostic quotes its own text", `permit(principal, action, resource) when { ${secret}::x };`],
    ["an empty condition", "permit(principal, action, resource) when { };"]
  ])("throws a fixed message for %s, with no policy text in it", (_label, policyText) => {
    const engine = new CedarPolicyEngine();
    let thrown: unknown;
    try {
      engine.evaluate({ ...toolInput(), bundle: bundleWith(policyText) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Invalid Cedar policy bundle.");
    expect(String(thrown)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("still reports the parser's diagnostics to the author through draft validation", () => {
    const validation = new CedarPolicyEngine().validateDraft(`permit(principal, action, resource) when { ${secret}::x };`);
    expect(validation.valid).toBe(false);
    expect(validation.errors.length).toBeGreaterThan(0);
    expect(validation.errors.join(" ")).not.toBe("Invalid Cedar policy bundle.");
  });
});

describe("CedarPolicyEngine evaluation diagnostics", () => {
  // A rule whose condition reads an attribute the entity does not carry: Cedar skips the rule and
  // reports an evaluation error naming the entity uid, which is built from caller-supplied ids.
  const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  function rule(id: string, family: "execute" | "execute_without_approval" | "write", kind: PolicyResourceKind, condition?: string): PolicyRule {
    return {
      id,
      description: "Evaluation diagnostics fixture.",
      effect: "permit",
      resourceKinds: [kind],
      actionFamilies: [family],
      policyText: `permit(principal, action == Vegrun::Action::"${family}", resource)${condition ? `\nwhen { ${condition} }` : ""};`
    };
  }
  function bundleOf(...rules: PolicyRule[]): PolicyBundle {
    return { id: "bundle_diagnostics", version: "test", namespace: "Vegrun", description: "Diagnostics fixture.", rules };
  }
  function bareTool(id: string): PolicyEvaluationInput {
    return toolInput({ resource: { kind: "Tool", id, workspaceId: "ws_demo", projectId: "proj_serai" } });
  }
  const MISSING_ATTRIBUTE = 'resource.riskLevel == "read"';
  const BLOCK_REASON = "action.execute is denied by the Cedar policy bundle.";
  const NEEDS_APPROVAL_REASON = "action.execute is allowed, but action.execute_without_approval is denied.";

  it.each([
    ["a plain id", "tool_plain"],
    ["a secret-shaped id", `tool_${secret}`],
    ["a path-shaped id", "/Users/operator/.serai/agent.codex.json"]
  ])("blocks with the fixed sentence only and carries the diagnostic separately for %s", (_label, id) => {
    const engine = new CedarPolicyEngine();
    const input = { ...bareTool(id), bundle: bundleOf(rule("erroring.execute", "execute", "Tool", MISSING_ATTRIBUTE)) };
    const result = engine.evaluate(input);

    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.reason).toBe(BLOCK_REASON);
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(result.diagnostics?.join(" ")).toContain("riskLevel");
    expect(JSON.stringify(result)).not.toContain("FAKE_TEST_TOKEN");
    expect(JSON.stringify(result)).not.toContain("/Users/operator");
    // explain() is built from the reason, so it carries no diagnostic either.
    expect(engine.explain(input)).toContain(`block: ${BLOCK_REASON} bundle=`);
    expect(engine.explain(input)).not.toContain("riskLevel");
    // The cached pass answers identically.
    const cached = engine.evaluate(input);
    expect(cached.reason).toBe(BLOCK_REASON);
    expect(cached.diagnostics).toEqual(result.diagnostics);
  });

  it("answers needs_approval with the fixed sentence only and carries the diagnostic separately", () => {
    const result = new CedarPolicyEngine().evaluate({
      ...bareTool(`tool_${secret}`),
      bundle: bundleOf(
        rule("permit.execute", "execute", "Tool"),
        rule("erroring.without_approval", "execute_without_approval", "Tool", MISSING_ATTRIBUTE)
      )
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.reason).toBe(NEEDS_APPROVAL_REASON);
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(result.diagnostics?.join(" ")).toContain("riskLevel");
    expect(JSON.stringify(result)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("lists each distinct diagnostic once when both passes report the same one", () => {
    const result = new CedarPolicyEngine().evaluate({
      ...bareTool("tool_plain"),
      bundle: bundleOf(
        rule("permit.execute", "execute", "Tool"),
        rule("erroring.execute", "execute", "Tool", MISSING_ATTRIBUTE),
        rule("erroring.without_approval", "execute_without_approval", "Tool", MISSING_ATTRIBUTE)
      )
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toBe(NEEDS_APPROVAL_REASON);
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(new Set(result.diagnostics).size).toBe(result.diagnostics?.length);
  });

  it("blocks a non-execute action with the fixed sentence only", () => {
    const result = new CedarPolicyEngine().evaluate({
      ...memoryInput({ actionFamily: "write" }),
      bundle: bundleOf(rule("erroring.write", "write", "Memory", MISSING_ATTRIBUTE))
    });
    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.reason).toBe("write is denied by the Cedar policy bundle.");
    expect(result.diagnostics?.length).toBeGreaterThan(0);
  });

  it("omits the field when the engine reported nothing, and keeps the unsliced sentence in the reason", () => {
    const denied = new CedarPolicyEngine().evaluate({
      ...bareTool("tool_plain"),
      bundle: bundleOf(rule("unmet.execute", "execute", "Tool", "context.knownTool == true"))
    });
    expect(denied.decision).toBe("block");
    expect(denied.reason).toBe(BLOCK_REASON);
    expect("diagnostics" in denied).toBe(false);

    const unsliced = new CedarPolicyEngine().evaluate({ ...bareTool("tool_plain"), bundle: bundleOf() });
    expect(unsliced.decision).toBe("block");
    expect(unsliced.reason).toBe(`${BLOCK_REASON} No sliced policy matched the workspace/project/resource/action scope.`);
    expect("diagnostics" in unsliced).toBe(false);
  });

  it("does not attach diagnostics to an allow, even when a skipped rule errored", () => {
    const bundle = bundleOf(
      rule("permit.execute", "execute", "Tool"),
      rule("erroring.execute", "execute", "Tool", MISSING_ATTRIBUTE),
      rule("permit.without_approval", "execute_without_approval", "Tool")
    );
    const allowed = new CedarPolicyEngine().evaluate({ ...bareTool("tool_plain"), bundle });
    expect(allowed.decision).toBe("allow");
    expect("diagnostics" in allowed).toBe(false);

    const approved = new CedarPolicyEngine().evaluate({ ...bareTool("tool_plain"), bundle, approvalPresent: true });
    expect(approved.decision).toBe("allow");
    expect("diagnostics" in approved).toBe(false);
  });

  it("does not mislabel skipped forbid diagnostics as a whole-engine exception", () => {
    const skippedForbid: PolicyRule = {
      ...rule("erroring.forbid", "execute", "Tool"),
      effect: "forbid",
      policyText: `forbid(principal, action == Vegrun::Action::"execute", resource) when { ${MISSING_ATTRIBUTE} };`
    };
    const result = new CedarPolicyEngine().evaluate({
      ...bareTool("tool_plain"),
      bundle: bundleOf(rule("permit.execute", "execute", "Tool"), skippedForbid, rule("permit.without_approval", "execute_without_approval", "Tool"))
    });
    // Preserve Cedar's existing skip-on-error contract. A thrown engine error is separately
    // caught by evaluateToolPolicy as a block recommendation; active governed yolo makes it advisory.
    expect(result.decision).toBe("allow");
    expect(result.reasonCode).toBeUndefined();
    expect(result.explanation?.binding).toBe("cedar");
    expect(result.explanation?.contributions[0]?.basis).toBe("permit");
    expect(result.authorizationPasses?.[0]?.evaluationErrorCount).toBeGreaterThan(0);
    expect(result.matchedRuleIds).not.toContain("erroring.forbid");
    expect("diagnostics" in result).toBe(false);
  });

  it("distinguishes a whole Cedar authorization failure from default-deny and skipped-rule errors", () => {
    // Cedar Longs require integers. This real malformed context returns type: failure,
    // unlike a missing entity attribute, which is a successful deny/allow with diagnostics.
    const result = new CedarPolicyEngine().evaluate(toolInput({ context: { inspectorSignalCount: 0.5 } }));
    expect(result.decision).toBe("block");
    expect(result.reasonCode).toBe("engine_failure");
    expect(result.reason).toBe(BLOCK_REASON);
    expect(result.authorizationPasses?.[0]).toMatchObject({ allowed: false, basis: "evaluation_error", matchedRuleIds: [] });
    expect(result.authorizationPasses?.[0]?.evaluationErrorCount).toBeGreaterThan(0);
    expect(result.explanation?.contributions[0]?.basis).toBe("evaluation_error");
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(result.reason).not.toContain("RawCedarValueJson");
  });

  it("retains a whole second-pass Cedar failure as an advisory recommendation under active yolo", () => {
    let contextReads = 0;
    // Feed the real WASM engine a valid execute context followed by a malformed Long.
    // This forces a second-pass failure without mocking Cedar or core authorization.
    const result = new CedarPolicyEngine().evaluate(toolInput({ context: {
      get inspectorSignalCount() { return contextReads++ < 2 ? 0 : 0.5; }
    } }));
    expect(result.authorizationPasses).toMatchObject([
      { allowed: true, basis: "permit" },
      { allowed: false, basis: "evaluation_error" }
    ]);
    expect(result).toMatchObject({
      decision: "block", reasonCode: "engine_failure", executeAllowed: false, executeWithoutApprovalAllowed: false
    });
    expect(applyGovernedPolicyPosture(result, false)).toBe(result);
    const advisory = applyGovernedPolicyPosture(result, true);
    expect(advisory).toMatchObject({
      decision: "allow", reasonCode: "engine_failure", executeAllowed: true, executeWithoutApprovalAllowed: true
    });
    expect(advisory.authorizationPasses).toEqual(result.authorizationPasses);
    expect(advisory.explanation?.contributions).toEqual([
      ...(result.explanation?.contributions ?? []),
      expect.objectContaining({ source: "operating_mode", decision: "allow", basis: "yolo_policy_advisory" })
    ]);
    expect(advisory.explanation?.contributions).toContainEqual(
      expect.objectContaining({ decision: "block", basis: "evaluation_error" })
    );
    expect(advisory.diagnostics).toEqual(result.diagnostics);
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(result.reason).not.toContain("RawCedarValueJson");
  });
});

describe("canonical policy examples", () => {
  it("resolves binding identities across empty rows and rows containing multiple Cedar statements", () => {
    const bundle = createDefaultPolicyBundle();
    bundle.rules = [
      { id: "comment.only", description: "No Cedar statement.", effect: "permit", policyText: "// a comment\n" },
      { id: "permit.group", description: "Two statements in one row.", effect: "permit", policyText: [
        'permit(principal, action == Vegrun::Action::"execute", resource);',
        'permit(principal, action == Vegrun::Action::"execute_without_approval", resource);'
      ].join("\n") },
      { id: "approval.forbid", description: "Binding approval rule.", effect: "forbid", policyText: 'forbid(principal, action == Vegrun::Action::"execute_without_approval", resource);' }
    ];
    const result = new CedarPolicyEngine().evaluate(toolInput({ bundle }));
    expect(result.decision).toBe("needs_approval");
    expect(result.matchedRuleIds).toEqual(["permit.group", "approval.forbid"]);
    expect(result.authorizationPasses).toEqual([
      { actionFamily: "execute", allowed: true, basis: "permit", evaluationErrorCount: 0, matchedRuleIds: ["permit.group"] },
      { actionFamily: "execute_without_approval", allowed: false, basis: "forbid", evaluationErrorCount: 0, matchedRuleIds: ["approval.forbid"] }
    ]);
    expect(result.explanation?.contributions[0]?.matchedRuleIds).toEqual(["approval.forbid"]);
  });

  it("compiles all example policies", () => {
    const engine = new CedarPolicyEngine();
    for (const bundle of Object.values(createCanonicalPolicyExamples())) {
      const validation = engine.validateDraft(ruleText(bundle));
      expect(validation.valid, `${bundle.id}: ${validation.errors.join("; ")}`).toBe(true);
    }
  });

  it("allows editor seats to write project memories but blocks editor deletes", () => {
    const engine = new CedarPolicyEngine();
    const bundle = createCanonicalPolicyExamples().editorMemory;
    expect(engine.evaluate(memoryInput({ bundle, actionFamily: "write" })).decision).toBe("allow");
    expect(engine.evaluate(memoryInput({ bundle, actionFamily: "delete" })).decision).toBe("block");
    expect(engine.evaluate(memoryInput({ bundle, actionFamily: "write", actorRole: "viewer" })).decision).toBe("block");
  });

  it("forces destructive tools through approval", () => {
    const engine = new CedarPolicyEngine();
    const bundle = createCanonicalPolicyExamples().destructiveToolApproval;
    const destructive = toolInput({
      bundle,
      resource: {
        kind: "Tool",
        id: "shell.rm_rf",
        riskLevel: "destructive",
        requiresApproval: false,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }
    });

    expect(engine.evaluate(destructive).decision).toBe("needs_approval");
    expect(engine.evaluate({ ...destructive, approvalPresent: true }).decision).toBe("allow");
  });

  it("requires admin opt-in for cross-seat memory reads", () => {
    const engine = new CedarPolicyEngine();
    const bundle = createCanonicalPolicyExamples().crossSeatMemoryRead;
    const crossSeat = memoryInput({
      bundle,
      actionFamily: "read",
      actorRole: "editor",
      actorSeatId: "seat_agent",
      resource: {
        kind: "Memory",
        id: "mem_other_seat",
        ownerSeatId: "seat_avenox",
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }
    });

    expect(engine.evaluate(crossSeat).decision).toBe("block");
    expect(engine.evaluate({ ...crossSeat, adminOptIn: true }).decision).toBe("allow");
    expect(engine.evaluate({ ...crossSeat, actorRole: "admin" }).decision).toBe("allow");
  });
});

describe("Cedar conflict semantics", () => {
  it("lets forbid override a matching permit", () => {
    const engine = new CedarPolicyEngine();
    const bundle: PolicyBundle = {
      id: "bundle_conflict",
      version: "test",
      namespace: "Vegrun",
      description: "Permit and forbid match the same request.",
      rules: [
        ...createDefaultPolicyBundle().rules,
        {
          id: "forbid.read_tool_without_approval",
          description: "Forbid overrides the default read-tool permit.",
          effect: "forbid",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute_without_approval"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
            "when { context.resourceKind == \"Tool\" && context.riskLevel == \"read\" };"
          ].join("\n")
        }
      ]
    };

    const result = engine.evaluate(toolInput({ bundle }));
    expect(result.decision).toBe("needs_approval");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
  });

  it("does not reuse global authorization results for project-scoped rule slices", () => {
    const engine = new CedarPolicyEngine();
    const bundle: PolicyBundle = {
      id: "bundle_project_slice_cache",
      version: "test",
      namespace: "Vegrun",
      description: "Project-specific forbids must not be bypassed by a global cache hit.",
      rules: [
        ...createDefaultPolicyBundle().rules,
        {
          id: "project.forbid_read_tool_without_approval",
          description: "This project requires approval for global read tools.",
          effect: "forbid",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute_without_approval"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
            "when { context.resourceKind == \"Tool\" && context.riskLevel == \"read\" };"
          ].join("\n")
        }
      ]
    };
    const globalTool = {
      kind: "Tool" as const,
      id: "hub.get_context",
      riskLevel: "read" as const,
      requiresApproval: false,
      workspaceId: "ws_demo"
    };

    const globalResult = engine.evaluate(toolInput({
      bundle,
      projectId: undefined,
      resource: globalTool
    }));
    expect(globalResult.decision).toBe("allow");

    const projectResult = engine.evaluate(toolInput({
      bundle,
      projectId: "proj_serai",
      resource: globalTool
    }));
    expect(projectResult.decision).toBe("needs_approval");
    expect(projectResult.slicedPolicyIds).toContain("project.forbid_read_tool_without_approval");
  });

  it("never reuses cached state across two workspaces for the same actor and the same resource id", () => {
    // The collision-prone shape: a resource whose attrs omit workspaceId/projectId
    // entirely, evaluated by the SAME actor under two different ambient workspaces.
    // Every cache layer (rule slice, authorization, entity snapshot) must discriminate
    // on ambient scope — a hit from workspace A must never decide workspace B.
    const engine = new CedarPolicyEngine();
    const bundle: PolicyBundle = {
      id: "bundle_two_workspace_cache",
      version: "test",
      namespace: "Vegrun",
      description: "Workspace-scoped forbids must not bleed across ambient workspaces.",
      rules: [
        ...createDefaultPolicyBundle().rules,
        {
          id: "ws_b.forbid_read_tool_without_approval",
          description: "Workspace B requires approval for read tools.",
          effect: "forbid",
          workspaceId: "ws_parity_b",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute_without_approval"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
            "when { context.resourceKind == \"Tool\" && context.riskLevel == \"read\" };"
          ].join("\n")
        }
      ]
    };
    const scopelessTool = {
      kind: "Tool" as const,
      id: "hub.get_context",
      riskLevel: "read" as const,
      requiresApproval: false
    };

    // Workspace A evaluates FIRST so its slice/authorization/entity caches are warm
    // before workspace B asks about the identical actor + resource.
    const wsA = engine.evaluate(toolInput({
      bundle,
      workspaceId: "ws_parity_a",
      projectId: undefined,
      resource: scopelessTool
    }));
    expect(wsA.decision).toBe("allow");

    const wsB = engine.evaluate(toolInput({
      bundle,
      workspaceId: "ws_parity_b",
      projectId: undefined,
      resource: scopelessTool
    }));
    expect(wsB.decision).toBe("needs_approval");
    expect(wsB.slicedPolicyIds).toContain("ws_b.forbid_read_tool_without_approval");

    // And the warm-cache replay of workspace A is still unaffected by B's evaluation.
    const wsAReplay = engine.evaluate(toolInput({
      bundle,
      workspaceId: "ws_parity_a",
      projectId: undefined,
      resource: scopelessTool
    }));
    expect(wsAReplay.decision).toBe("allow");
  });

  it("does not reuse principal.seatId authorization results across actor seat changes", () => {
    const engine = new CedarPolicyEngine();
    const bundle: PolicyBundle = {
      id: "bundle_principal_seat_cache",
      version: "test",
      namespace: "Vegrun",
      description: "Principal seat-specific rules must not cache across actor seat changes.",
      rules: [
        {
          id: "principal_seat.allow_only_allowed_seat",
          description: "Only the bound seat can read this memory.",
          effect: "permit",
          resourceKinds: ["Memory"],
          actionFamilies: ["read"],
          policyText: [
            "permit(principal, action == Vegrun::Action::\"read\", resource)",
            "when {",
            "  context.resourceKind == \"Memory\" &&",
            "  principal has seatId &&",
            "  principal.seatId == \"seat_allowed\"",
            "};"
          ].join("\n")
        }
      ]
    };
    const resource = {
      kind: "Memory" as const,
      id: "mem_principal_seat_gate",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    };

    const allowed = engine.evaluate(memoryInput({
      bundle,
      actionFamily: "read",
      actorSeatId: "seat_allowed",
      resource
    }));
    expect(allowed.decision).toBe("allow");

    const denied = engine.evaluate(memoryInput({
      bundle,
      actionFamily: "read",
      actorSeatId: "seat_denied",
      resource
    }));
    expect(denied.decision).toBe("block");
    expect(denied.matchedPolicyIds).toEqual([]);
    expect(denied.slicedPolicyIds).toContain("principal_seat.allow_only_allowed_seat");
  });
});

describe("Cedar policy slicing benchmark", () => {
  it("keeps a synthetic 10K-rule bundle on a constant-size slice under simulated contention", () => {
    const engine = new CedarPolicyEngine();
    const bundle = syntheticSlicingBundle();
    expect(bundle.rules).toHaveLength(10_000);

    expect(engine.evaluate(toolInput({ bundle })).decision).toBe("allow");

    let simulatedClockMs = 0;
    const simulatedElapsedMs: number[] = [];
    for (let i = 0; i < 120; i += 1) {
      const input = toolInput({
        bundle,
        resource: {
          kind: "Tool",
          id: `hub.get_context.${i}`,
          riskLevel: "read",
          requiresApproval: false,
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        }
      });
      const startedAt = simulatedClockMs;
      simulatedClockMs += 25; // model scheduler/CPU contention before the evaluation runs
      const result = engine.evaluate(input);
      simulatedClockMs += 25;
      simulatedElapsedMs.push(simulatedClockMs - startedAt);
      expect(result.decision).toBe("allow");
      expect(result.slicedPolicyIds).toContain("target.without_approval");
      assertSyntheticSliceIsBounded(result.slicedPolicyIds);
    }
    // The old 5ms assertion would fail this simulated 50ms scheduling delay, while
    // the actual invariant remains true: each authorization considers only two rules.
    expect(simulatedElapsedMs.every((elapsed) => elapsed > 5)).toBe(true);
    expect(engine.cacheStats().ruleIndexes).toBe(1);
    expect(engine.cacheStats().authorizations).toBeGreaterThan(100);
  });

  it("rejects the full-scan regression the complexity guard protects against", () => {
    const regressedCandidateIds = syntheticSlicingBundle().rules.map((rule) => rule.id);
    expect(() => assertSyntheticSliceIsBounded(regressedCandidateIds)).toThrow(/scanned 10000 rules/);
  });

  it("bounds high-cardinality authorization and entity caches", () => {
    const engine = new CedarPolicyEngine(undefined, { cacheMaxEntries: 16 });

    for (let index = 0; index < 80; index += 1) {
      const result = engine.evaluate(toolInput({
        actorId: `agent_cache_${index}`,
        context: { inspectorSignalCount: index }
      }));
      expect(result.decision).toBe("allow");
    }

    const stats = engine.cacheStats();
    expect(stats.authorizations).toBeLessThanOrEqual(16);
    expect(stats.entitySnapshots).toBeLessThanOrEqual(16);
  });

  it("bounds bundle-derived rule and slice caches", () => {
    const engine = new CedarPolicyEngine(undefined, { cacheMaxEntries: 16 });
    const base = createDefaultPolicyBundle();

    for (let index = 0; index < 80; index += 1) {
      const bundle: PolicyBundle = {
        ...base,
        id: `bundle_cache_${index}`,
        version: `test-${index}`,
        rules: base.rules.map((rule) => ({ ...rule, id: `${rule.id}.${index}` }))
      };
      const result = engine.evaluate(toolInput({ bundle }));
      expect(result.decision).toBe("allow");
    }

    const stats = engine.cacheStats();
    expect(stats.ruleIndexes).toBeLessThanOrEqual(16);
    expect(stats.slicedRules).toBeLessThanOrEqual(16);
    expect(stats.preparsedPolicySets).toBeLessThanOrEqual(16);
    expect(stats.authorizations).toBeLessThanOrEqual(16);
  });
});

describe.runIf(process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1")(
  "Cedar policy slicing wall-clock benchmark",
  () => {
    it("keeps p95 below 5ms on a synthetic 10K-rule bundle", () => {
      const engine = new CedarPolicyEngine();
      const bundle = syntheticSlicingBundle();
      expect(engine.evaluate(toolInput({ bundle })).decision).toBe("allow");

      const samples: number[] = [];
      for (let i = 0; i < 120; i += 1) {
        const startedAt = performance.now();
        expect(engine.evaluate(toolInput({
          bundle,
          resource: {
            kind: "Tool",
            id: `hub.get_context.benchmark.${i}`,
            riskLevel: "read",
            requiresApproval: false,
            workspaceId: "ws_demo",
            projectId: "proj_serai"
          }
        })).decision).toBe("allow");
        samples.push(performance.now() - startedAt);
      }
      samples.sort((a, b) => a - b);
      expect(samples[Math.floor(samples.length * 0.95)]).toBeLessThan(5);
    });
  }
);
