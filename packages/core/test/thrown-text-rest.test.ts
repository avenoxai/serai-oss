import { afterEach, describe, expect, it } from "vitest";
import { THROWN_TEXT_FALLBACK, THROWN_TEXT_MAX_LENGTH } from "../src/diagnostics-redaction.js";
import { buildToolInvocationEnrichment, toolEnrichmentFacets, type ToolEnrichmentProviders } from "../src/enrichment.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  POLICY_ENGINE_FAILURE_REASON_PREFIX,
  getDefaultPolicyEngine,
  setDefaultPolicyEngine,
  type PolicyBundle,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyRule
} from "../src/policy.js";
import { CedarPolicyEngine } from "../src/policy-cedar.js";
import { evaluateResourcePromotion } from "../src/sharing/promotion.js";

// Follow-ups to blocked-reason-thrown-text.test.ts: the three remaining places where text that was
// thrown (or produced by the Cedar evaluator) is appended to a reason a caller gets back. Each
// case feeds text carrying a credential-shaped token and absolute paths and asserts that neither
// leaves the gate, while the decision and the fixed sentence prefix stay exactly as they were.

const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const POSIX_PATH = "/Users/operator/.serai/agent.codex.json";
const WINDOWS_PATH = "C:\\Users\\operator\\AppData\\serai\\store.jsonl";
const HOSTILE = `engine exploded with key ${FAKE_SECRET} while reading ${POSIX_PATH} and ${WINDOWS_PATH}`;
const LEAK_MARKERS = ["FAKE_TEST_TOKEN", "/Users/operator", ".serai/agent", "agent.codex.json", "AppData", "store.jsonl"];

function expectNoLeak(label: string, value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of LEAK_MARKERS) {
    expect(text, `${label} must not carry ${marker}`).not.toContain(marker);
  }
}

function throwingEngine(thrown: unknown): PolicyEngine {
  const original = getDefaultPolicyEngine();
  return {
    evaluate() {
      throw thrown;
    },
    explain: (input) => original.explain(input),
    validateDraft: (text) => original.validateDraft(text),
    simulate: (cases) => original.simulate(cases)
  };
}

describe("evaluateResourcePromotion fail-closed reason", () => {
  const original = getDefaultPolicyEngine();
  afterEach(() => setDefaultPolicyEngine(original));

  function promote(thrown: unknown) {
    setDefaultPolicyEngine(throwingEngine(thrown));
    return evaluateResourcePromotion({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: "res_1",
      fromAudience: "seat-private",
      toAudience: "project-shared"
    });
  }

  it("blocks and redacts the thrown text behind the fixed prefix", () => {
    const result = promote(new Error(HOSTILE));

    expect(result.decision).toBe("block");
    expect(result.requiresApproval).toBe(false);
    expect(result.policy.decision).toBe("block");
    expect(result.policy.executeAllowed).toBe(false);
    expect(result.policy.executeWithoutApprovalAllowed).toBe(false);
    expect(result.reason).toBe(result.policy.reason);
    expect(result.reason.startsWith(`${POLICY_ENGINE_FAILURE_REASON_PREFIX} `)).toBe(true);
    expect(result.reason).toContain("engine exploded with key");
    expectNoLeak("promotion result", result);
  });

  it("keeps a harmless thrown message byte-for-byte after the prefix", () => {
    expect(promote(new Error("simulated WASM failure")).reason)
      .toBe("Policy engine evaluation failed; failing closed to block: simulated WASM failure");
  });

  it.each([
    ["a thrown string", HOSTILE],
    ["undefined", undefined],
    ["null", null],
    ["a secret-bearing object", { token: FAKE_SECRET }]
  ])("still blocks with the fixed prefix when the engine throws %s", (_label, thrown) => {
    const result = promote(thrown);
    expect(result.decision).toBe("block");
    expect(result.policy.decision).toBe("block");
    expect(result.reason.startsWith(`${POLICY_ENGINE_FAILURE_REASON_PREFIX} `)).toBe(true);
    expectNoLeak("promotion result", result);
  });
});

describe("buildToolInvocationEnrichment provider failure text", () => {
  function baseInvocation() {
    return {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      sessionId: "session_thrown_text_rest"
    };
  }

  async function enrich(facet: "checkpoint" | "context", destructive: boolean, thrown: unknown) {
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((candidate) => [candidate, () => ({ reason: "Facet available." })])
    );
    providers[facet] = () => {
      throw thrown;
    };
    return buildToolInvocationEnrichment({
      dataset: createDemoDataset(),
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInputHash: `thrown-text-rest-${facet}-${destructive}`,
      request: { mode: "lean", forceRefresh: true, destructiveChain: destructive },
      providers
    });
  }

  it("redacts the facet reason and the omission when a destructive checkpoint provider throws", async () => {
    const result = await enrich("checkpoint", true, new Error(HOSTILE));

    expect(result.status).toBe("blocked");
    expect(result.components.checkpoint.status).toBe("blocked");
    expect(result.components.checkpoint.reason.startsWith("Destructive checkpoint failed: ")).toBe(true);
    expect(result.components.checkpoint.reason).toContain("engine exploded with key");
    expect(result.omissions).toHaveLength(1);
    expect(result.omissions[0]).toMatchObject({ facet: "checkpoint", code: "provider_error", failOpen: false });
    expect(result.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${result.omissions[0]!.message}`);
    expectNoLeak("enrichment", result);
  });

  it.each([
    ["checkpoint", false],
    ["context", true],
    ["context", false]
  ] as const)("redacts the fail-open reason and omission when the %s provider throws (destructive=%s)", async (facet, destructive) => {
    const result = await enrich(facet, destructive, new Error(HOSTILE));

    expect(result.status).toBe("degraded");
    expect(result.components[facet].status).toBe("omitted");
    expect(result.components[facet].reason.startsWith("Enrichment provider failed open: ")).toBe(true);
    expect(result.components[facet].reason).toContain("engine exploded with key");
    expect(result.omissions).toHaveLength(1);
    expect(result.omissions[0]).toMatchObject({ facet, code: "provider_error", failOpen: true });
    expect(result.components[facet].reason).toBe(`Enrichment provider failed open: ${result.omissions[0]!.message}`);
    expectNoLeak("enrichment", result);
  });

  it.each([
    ["an Error", new Error("checkpoint service unavailable"), "checkpoint service unavailable"],
    ["a thrown string", "plain provider failure", "plain provider failure"],
    ["a number", 42, "42"],
    ["undefined", undefined, "undefined"],
    ["an empty Error message", new Error(""), THROWN_TEXT_FALLBACK]
  ])("keeps readable text for %s", async (_label, thrown, expected) => {
    const result = await enrich("checkpoint", true, thrown);
    expect(result.status).toBe("blocked");
    expect(result.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${expected}`);
    expect(result.omissions).toStrictEqual([{ facet: "checkpoint", code: "provider_error", message: expected, failOpen: false }]);
  });

  it("returns a string message for a thrown value whose message is an object", async () => {
    const error = new Error("original");
    Object.defineProperty(error, "message", { value: { toString: () => HOSTILE } });
    const result = await enrich("checkpoint", true, error);

    expect(result.status).toBe("blocked");
    expect(typeof result.omissions[0]!.message).toBe("string");
    expect(result.omissions[0]!.message).toContain("engine exploded with key");
    expectNoLeak("enrichment", result);
  });

  it("still records the block when the thrown message cannot be converted", async () => {
    const error = new Error("original");
    Object.defineProperty(error, "message", {
      value: {
        toString() {
          throw new Error(HOSTILE);
        }
      }
    });
    const result = await enrich("checkpoint", true, error);

    expect(result.status).toBe("blocked");
    expect(result.components.checkpoint).toStrictEqual({
      facet: "checkpoint",
      status: "blocked",
      reason: `Destructive checkpoint failed: ${THROWN_TEXT_FALLBACK}`
    });
    expect(result.omissions).toStrictEqual([
      { facet: "checkpoint", code: "provider_error", message: THROWN_TEXT_FALLBACK, failOpen: false }
    ]);
  });

  it("caps a long provider message", async () => {
    const result = await enrich("context", false, new Error("a".repeat(THROWN_TEXT_MAX_LENGTH * 3)));
    expect(result.omissions[0]!.message).toHaveLength(THROWN_TEXT_MAX_LENGTH);
    expect(result.omissions[0]!.message.endsWith("...")).toBe(true);
  });
});

describe("Cedar evaluation diagnostics kept off the denial reason", () => {
  // A rule whose condition reads an attribute the entity does not carry: Cedar reports an
  // evaluation error that names the entity uid, and the uid is built from the caller-supplied
  // actor / resource id.
  function erroringBundle(policyText: string, actionFamilies: PolicyRule["actionFamilies"], resourceKind: "Tool" | "Memory"): PolicyBundle {
    return {
      id: "bundle_thrown_text_rest",
      version: "test",
      namespace: "Vegrun",
      description: "One rule that errors during evaluation.",
      rules: [{
        id: "erroring.rule",
        description: "Reads an attribute that is not present.",
        effect: "permit",
        resourceKinds: [resourceKind],
        actionFamilies,
        policyText
      }]
    };
  }

  function toolInput(resourceId: string, actorId = "agent_codex"): PolicyEvaluationInput {
    return {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId,
      actorRole: "editor",
      surface: "codex",
      resource: { kind: "Tool", id: resourceId, workspaceId: "ws_demo", projectId: "proj_serai" }
    };
  }

  const RESOURCE_ATTR_RULE = "permit(principal, action == Vegrun::Action::\"execute\", resource)\nwhen { resource.riskLevel == \"read\" };";
  const ACTOR_ATTR_RULE = "permit(principal, action == Vegrun::Action::\"execute\", resource)\nwhen { principal.seatId == \"seat_x\" };";
  const EXECUTE_PREFIX = "action.execute is denied by the Cedar policy bundle.";

  it("keeps a harmless diagnostic readable on the diagnostics field, not in the reason", () => {
    const result = new CedarPolicyEngine().evaluate({
      ...toolInput("tool_plain"),
      bundle: erroringBundle(RESOURCE_ATTR_RULE, ["execute"], "Tool")
    });

    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.reason).toBe(EXECUTE_PREFIX);
    expect(result.diagnostics?.join(" ")).toContain("tool_plain");
    expect(result.diagnostics?.join(" ")).toContain("riskLevel");
  });

  it.each([
    ["a secret-shaped resource id", toolInput(`tool_${FAKE_SECRET}`), RESOURCE_ATTR_RULE],
    ["a path-shaped resource id", toolInput(POSIX_PATH), RESOURCE_ATTR_RULE],
    ["a Windows-path resource id", toolInput(WINDOWS_PATH), RESOURCE_ATTR_RULE],
    ["a secret-shaped actor id", toolInput("tool_plain", `agent_${FAKE_SECRET}`), ACTOR_ATTR_RULE]
  ])("does not return %s inside the execute denial", (_label, input, policyText) => {
    const engine = new CedarPolicyEngine();
    const bundle = erroringBundle(policyText, ["execute"], "Tool");
    const result = engine.evaluate({ ...input, bundle });

    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.slicedPolicyIds).toEqual(["erroring.rule"]);
    expect(result.reason).toBe(EXECUTE_PREFIX);
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expect(result.diagnostics?.join(" ").length).toBeGreaterThan(1);
    expectNoLeak("cedar result", result);
    // The cached pass must be as clean as the first one.
    const cached = engine.evaluate({ ...input, bundle });
    expect(cached.reason).toBe(EXECUTE_PREFIX);
    expect(cached.diagnostics).toEqual(result.diagnostics);
    expectNoLeak("cached cedar result", cached);
    expectNoLeak("explain", engine.explain({ ...input, bundle }));
  });

  it("does not return caller text inside a needs_approval reason", () => {
    const bundle = erroringBundle(RESOURCE_ATTR_RULE.replace("\"execute\"", "\"execute_without_approval\""), ["execute_without_approval"], "Tool");
    bundle.rules.unshift({
      id: "permit.execute",
      description: "Execute is allowed.",
      effect: "permit",
      resourceKinds: ["Tool"],
      actionFamilies: ["execute"],
      policyText: "permit(principal, action == Vegrun::Action::\"execute\", resource);"
    });
    const result = new CedarPolicyEngine().evaluate({ ...toolInput(`tool_${FAKE_SECRET}`), bundle });

    expect(result.decision).toBe("needs_approval");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.reason).toBe("action.execute is allowed, but action.execute_without_approval is denied.");
    expect(result.diagnostics?.length).toBeGreaterThan(0);
    expectNoLeak("cedar result", result);
  });

  it("does not return caller text inside a non-execute denial or a promotion block", () => {
    const bundle = erroringBundle(
      "permit(principal, action == Vegrun::Action::\"write\", resource)\nwhen { resource.riskLevel == \"read\" };",
      ["write"],
      "Memory"
    );
    const direct = new CedarPolicyEngine().evaluate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      resource: { kind: "Memory", id: POSIX_PATH, workspaceId: "ws_demo", projectId: "proj_serai" },
      actionFamily: "write",
      bundle
    });
    expect(direct.decision).toBe("block");
    expect(direct.reason).toBe("write is denied by the Cedar policy bundle.");
    expect(direct.diagnostics?.length).toBeGreaterThan(0);
    expectNoLeak("cedar write result", direct);

    const promotion = evaluateResourcePromotion({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      resourceKind: "memory",
      resourceId: `mem_${FAKE_SECRET}`,
      fromAudience: "seat-private",
      toAudience: "project-shared",
      bundle
    });
    expect(promotion.decision).toBe("block");
    expect(promotion.reason).toBe("write is denied by the Cedar policy bundle.");
    expectNoLeak("promotion reason", promotion);
  });

  it("adds nothing after the prefix when there is no diagnostic", () => {
    const bundle = erroringBundle("permit(principal, action == Vegrun::Action::\"execute\", resource)\nwhen { context.knownTool == true };", ["execute"], "Tool");
    const result = new CedarPolicyEngine().evaluate({ ...toolInput("tool_plain"), bundle });
    expect(result.decision).toBe("block");
    expect(result.reason).toBe(EXECUTE_PREFIX);
    expect("diagnostics" in result).toBe(false);

    const unsliced = new CedarPolicyEngine().evaluate({ ...toolInput("tool_plain"), bundle: { ...bundle, rules: [] } });
    expect(unsliced.reason).toBe(`${EXECUTE_PREFIX} No sliced policy matched the workspace/project/resource/action scope.`);
  });
});
