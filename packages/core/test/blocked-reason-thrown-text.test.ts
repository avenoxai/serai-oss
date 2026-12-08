import { describe, expect, it } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import {
  THROWN_TEXT_FALLBACK,
  THROWN_TEXT_MAX_LENGTH,
  redactThrownText
} from "../src/diagnostics-redaction.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  POLICY_ENGINE_FAILURE_REASON_PREFIX,
  evaluateToolPolicy,
  getDefaultPolicyEngine,
  type PolicyEngine
} from "../src/policy.js";
import "../src/policy-cedar.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { blockCheckpoint, persistAutoCheckpoint } from "../src/tool-router/checkpoint.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";
import type { ToolCatalogEntry, ToolEnrichmentFacet, ToolInvocationEnrichment } from "../src/types.js";

// A thrown error's text used to be appended verbatim to the blocked reason a caller gets back and
// to the output the blocked receipt hashes and summarises. These cases throw text that carries a
// credential-shaped token and filesystem paths and assert that neither leaves the gate, while the
// decision (block stays block) and the fixed sentence prefix stay exactly as they were.

const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const POSIX_PATH = "/Users/operator/.serai/agent.codex.json";
const QUOTED_PATH = "/srv/serai data/policies/bundle.cedar";
const WINDOWS_PATH = "C:\\Users\\operator\\AppData\\serai\\store.jsonl";
const HOSTILE = `engine exploded with key ${FAKE_SECRET} while reading ${POSIX_PATH} and '${QUOTED_PATH}' and ${WINDOWS_PATH}`;
const LEAK_MARKERS = ["FAKE_TEST_TOKEN", "/Users/operator", ".serai/agent", "/srv/serai", "bundle.cedar", "AppData", "store.jsonl"];

function expectNoLeak(label: string, value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of LEAK_MARKERS) {
    expect(text, `${label} must not carry ${marker}`).not.toContain(marker);
  }
}

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_blocked_reason"
  };
}

function toolFixture(riskLevel: ToolCatalogEntry["riskLevel"]): ToolCatalogEntry {
  return {
    id: "tool_blocked_reason",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "danger.blocked_reason_probe",
    namespace: "danger",
    description: "Probe tool for the blocked-reason redaction cases.",
    riskLevel,
    requiresApproval: false,
    inputSchema: { projectId: "string" }
  };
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

function policyInput(overrides: Partial<Parameters<typeof evaluateToolPolicy>[0]> = {}): Parameters<typeof evaluateToolPolicy>[0] {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    actorRole: "owner",
    surface: "codex",
    tool: toolFixture("read"),
    ...overrides
  };
}

describe("redactThrownText", () => {
  it("replaces secret spans and absolute paths and keeps the surrounding prose", () => {
    const text = redactThrownText(new Error(HOSTILE));
    expectNoLeak("redacted text", text);
    expect(text).toContain("engine exploded with key");
    expect(text).toContain("[REDACTED:");
    expect(text).toContain("[redacted-path]");
  });

  it.each([
    ["an Error", new Error("overlay failed"), "overlay failed"],
    ["a thrown string", "plain string failure", "plain string failure"],
    ["an error-like object", { message: "object failure" }, "object failure"],
    ["a number", 42, "42"],
    ["multi-line text", new Error("line one\n   line two\ttabbed"), "line one line two tabbed"]
  ])("keeps the readable text of %s", (_label, thrown, expected) => {
    expect(redactThrownText(thrown)).toBe(expected);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty Error message", new Error("")],
    ["a whitespace-only message", new Error("   \n ")],
    ["an object without a string message", { message: { nested: FAKE_SECRET } }],
    ["an object with no message", { secret: FAKE_SECRET }]
  ])("falls back to fixed copy for %s and never serialises the value", (_label, thrown) => {
    expect(redactThrownText(thrown)).toBe(THROWN_TEXT_FALLBACK);
  });

  it("does not throw when reading the message throws", () => {
    const hostile = new Proxy({}, {
      get() {
        throw new Error(HOSTILE);
      }
    });
    expect(redactThrownText(hostile)).toBe(THROWN_TEXT_FALLBACK);
    expect(redactThrownText(Symbol("thrown symbol"))).toBe("Symbol(thrown symbol)");
  });

  it("caps the text at the limit with an ellipsis", () => {
    const text = redactThrownText(new Error("a".repeat(THROWN_TEXT_MAX_LENGTH * 3)));
    expect(text).toHaveLength(THROWN_TEXT_MAX_LENGTH);
    expect(text.endsWith("...")).toBe(true);
    expect(redactThrownText(new Error("b".repeat(THROWN_TEXT_MAX_LENGTH)))).toBe("b".repeat(THROWN_TEXT_MAX_LENGTH));
    expect(redactThrownText(new Error("c".repeat(50)), 20)).toBe(`${"c".repeat(17)}...`);
  });

  it("is stable when applied to its own output", () => {
    const once = redactThrownText(new Error(HOSTILE));
    expect(redactThrownText(once)).toBe(once);
  });

  it("does not let a secret straddle the cap", () => {
    const text = redactThrownText(new Error(`${"x".repeat(THROWN_TEXT_MAX_LENGTH - 10)} ${FAKE_SECRET}`));
    expectNoLeak("capped text", text);
    expect(text).not.toContain("sk-FAKE");
  });
});

describe("evaluateToolPolicy fail-closed reason", () => {
  it("exports the fixed sentence prefix surfaces match on", () => {
    expect(POLICY_ENGINE_FAILURE_REASON_PREFIX).toBe("Policy engine evaluation failed; failing closed to block:");
  });

  it.each([
    ["a throwing engine", (thrown: unknown) => policyInput({ engine: throwingEngine(thrown), tool: toolFixture("write") })],
    ["a throwing authored overlay", (thrown: unknown) => policyInput({
      authoredDenyOverride() {
        throw thrown;
      }
    })]
  ])("blocks on %s and redacts the thrown text behind the fixed prefix", (_label, build) => {
    const result = evaluateToolPolicy(build(new Error(HOSTILE)));

    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
    expect(result.matchedPolicyIds).toEqual([]);
    expect(result.reason.startsWith(`${POLICY_ENGINE_FAILURE_REASON_PREFIX} `)).toBe(true);
    expect(result.reason).toContain("engine exploded with key");
    expectNoLeak("policy reason", result.reason);
  });

  it("keeps a harmless thrown message byte-for-byte after the prefix", () => {
    const result = evaluateToolPolicy(policyInput({ engine: throwingEngine(new Error("simulated WASM failure")) }));
    expect(result.reason).toBe("Policy engine evaluation failed; failing closed to block: simulated WASM failure");
  });

  it.each([
    ["a thrown string", HOSTILE],
    ["undefined", undefined],
    ["null", null],
    ["a secret-bearing object", { token: FAKE_SECRET }]
  ])("still blocks with the fixed prefix when the engine throws %s", (_label, thrown) => {
    const result = evaluateToolPolicy(policyInput({ engine: throwingEngine(thrown) }));
    expect(result.decision).toBe("block");
    expect(result.executeAllowed).toBe(false);
    expect(result.reason.startsWith(`${POLICY_ENGINE_FAILURE_REASON_PREFIX} `)).toBe(true);
    expectNoLeak("policy reason", result.reason);
  });
});

describe("invokeToolThroughHub blocked exits carrying thrown text", () => {
  it("returns and stores a redacted reason when the policy engine throws", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(toolFixture("write"));
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.blocked_reason_probe",
      toolInput: { projectId: "proj_serai" },
      policyEngine: throwingEngine(new Error(HOSTILE))
    });

    expect(result.decision).toBe("blocked");
    expect(result.policyReasonCode).toBe("engine_failure");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata).toMatchObject({ policyDecision: "block" });
    expect(result.reason.startsWith(`${POLICY_ENGINE_FAILURE_REASON_PREFIX} `)).toBe(true);
    expect((result.output as { reason: string }).reason).toBe(result.reason);
    expectNoLeak("returned reason", result.reason);
    expectNoLeak("returned output", result.output);
    expectNoLeak("returned receipt", result.receipt);
    expectNoLeak("stored receipts", store.snapshot().receipts);
  });

  class HostileCheckpointStore extends InMemoryHubStore {
    override createFeatureCheckpoint(): never {
      throw new Error(HOSTILE);
    }
  }

  it("returns and stores a fixed reason when the destructive checkpoint throws, with the redacted detail on the omission", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(toolFixture("destructive"));
    const store = new HostileCheckpointStore(dataset);
    const toolInput = { projectId: "proj_serai" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "danger.blocked_reason_probe",
      reason: "approved destructive probe",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.blocked_reason_probe",
      toolInput,
      approvalId: approval.approval.id
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    expect(result.reason).toBe("Destructive checkpoint failed: the required checkpoint could not be created.");
    expect(result.reason).not.toContain("engine exploded");
    expect((result.output as { reason: string }).reason).toBe(result.reason);
    expect(result.enrichment.components.checkpoint.reason).toBe(result.reason);
    // What was thrown is kept, redacted, for the audit trail only.
    const omission = result.enrichment.omissions.find((item) => item.facet === "checkpoint");
    expect(omission).toMatchObject({ code: "provider_error", failOpen: false });
    expect(omission?.message).toContain("engine exploded with key");
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
    expectNoLeak("returned reason", result.reason);
    expectNoLeak("returned output", result.output);
    expectNoLeak("returned enrichment", result.enrichment);
    expectNoLeak("returned receipt", result.receipt);
    expectNoLeak("stored receipts", store.snapshot().receipts);
  });
});

describe("checkpoint block text", () => {
  const FACETS: ToolEnrichmentFacet[] = ["skill", "context", "prewarm", "checkpoint", "pattern", "approver", "tone", "provenance"];

  function enrichment(checkpoint: { status: "ready" | "blocked"; reason: string; data?: unknown }): ToolInvocationEnrichment {
    const components = Object.fromEntries(
      FACETS.map((facet) => [
        facet,
        facet === "checkpoint"
          ? { facet, ...checkpoint }
          : { facet, status: "skipped", reason: "not requested" }
      ])
    ) as ToolInvocationEnrichment["components"];
    return {
      traceId: "trace_blocked_reason",
      status: "ready",
      components,
      omissions: [],
      steps: [],
      startedAt: "2026-10-04T00:00:00.000Z",
      completedAt: "2026-10-04T00:00:00.000Z",
      elapsedMs: 0
    } as unknown as ToolInvocationEnrichment;
  }

  it("returns a fixed message and facet reason, and redacts the omission", () => {
    const value = enrichment({ status: "ready", reason: "ready", data: { name: "cp" } });
    const returned = blockCheckpoint(value, HOSTILE, "provider_error");

    expect(returned).toBe("the required checkpoint could not be created.");
    expect(value.status).toBe("blocked");
    expect(value.components.checkpoint.status).toBe("blocked");
    expect(value.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${returned}`);
    expect(value.omissions).toHaveLength(1);
    expect(value.omissions[0]).toMatchObject({ facet: "checkpoint", code: "provider_error", failOpen: false });
    expect(value.omissions[0]!.message).toContain("engine exploded with key");
    expectNoLeak("returned message", returned);
    expectNoLeak("enrichment", value);
  });

  it("redacts a facet reason that already carried provider text", () => {
    const value = enrichment({ status: "blocked", reason: `Destructive checkpoint failed: ${HOSTILE}` });
    const input = { ...baseInvocation(), store: new InMemoryHubStore(createDemoDataset()), toolName: "danger.blocked_reason_probe", toolInput: {} } as ToolInvocationInput;

    const returned = persistAutoCheckpoint(input, value, true);

    expect(returned).toBe("checkpoint facet was blocked.");
    expect(value.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${returned}`);
    expect(value.omissions[0]!.message.startsWith("checkpoint facet was blocked: Destructive checkpoint failed: ")).toBe(true);
    expect(value.omissions[0]!.message).toContain("engine exploded with key");
    expectNoLeak("returned message", returned);
    expectNoLeak("facet reason", value.components.checkpoint.reason);
    expectNoLeak("omissions", value.omissions);
  });

  it("leaves fixed hub copy unchanged", () => {
    const value = enrichment({ status: "ready", reason: "ready", data: {} });
    expect(persistAutoCheckpoint({ ...baseInvocation(), store: new InMemoryHubStore(createDemoDataset()), toolName: "x", toolInput: {} } as ToolInvocationInput, value, true))
      .toBe("checkpoint payload did not include a checkpoint name");
    expect(persistAutoCheckpoint({} as ToolInvocationInput, value, false)).toBeUndefined();
  });
});
