import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { planToolRoute } from "../src/context.js";
import { buildToolInvocationEnrichment } from "../src/enrichment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createBufferingLatencyTracer, runWithLatencyTracer } from "../src/latency/index.js";
import { InMemoryHubStore } from "../src/store.js";
import { inspectToolInvocation } from "../src/tool-inspectors.js";
import {
  resolveDeferredPassthroughIdentity,
  type DeferredPassthroughContext,
  type DeferredPassthroughState
} from "../src/tool-router/deferred-passthrough.js";
import { receiptForInvocation } from "../src/tool-router/recovery.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";
import type { ToolCatalogEntry } from "../src/types.js";

async function fixture(error: unknown) {
  const dataset = createDemoDataset();
  const store = new InMemoryHubStore(dataset);
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  const tool: ToolCatalogEntry = {
    id: "deferred-policy-tool", ...scope, scope: "project", name: "mcp.fixture.read",
    namespace: "mcp", provider: "mcp", description: "Resolved fixture tool", riskLevel: "read",
    requiresApproval: false, inputSchema: { type: "object" }, executorBackend: "local-mcp", status: "active"
  };
  const inputHash = "fixture-input-hash";
  const approval = store.requestApproval({ ...scope, toolName: tool.name, reason: "Fixture approval", riskLevel: tool.riskLevel, inputHash }).approval;
  approval.status = "approved";
  const reservationId = randomUUID();
  expect(await store.reserveApprovalConsumption(approval.id, reservationId)).toBeDefined();
  const input: ToolInvocationInput = {
    ...scope, store, toolName: tool.name, toolInput: {}, approvalId: approval.id,
    passthrough: { connectionRef: "fixture-connection", connectionId: "fixture-connection", providerToolName: "read", schemaHash: "fixture-schema", schemaVerified: true, tool }
  };
  const attemptReceipt = store.appendReceipt(receiptForInvocation(input, tool.riskLevel, "planned", {}, {}));
  let policyCalls = 0;
  const ctx: DeferredPassthroughContext = {
    input, dataset, inputHash, invocationId: randomUUID(),
    inspection: inspectToolInvocation({ ...scope, dataset, tool, toolName: tool.name, toolInput: {}, inputHash }),
    enrichment: await buildToolInvocationEnrichment({ ...scope, dataset, tool, toolName: tool.name, toolInput: {}, toolInputHash: inputHash, request: false }),
    attemptReceipt, activeYolo: false, provisionalBudgetCountedApproval: false,
    provisionalPolicyDecision: "allow", provisionalTargetToolName: tool.name,
    evaluatePolicyForToolIdentity: (resolvedTool) => {
      expect(resolvedTool).toBe(tool);
      policyCalls += 1;
      throw error;
    }
  };
  const state: DeferredPassthroughState = {
    tool, plan: planToolRoute(tool),
    policy: { decision: "allow", reason: "Fixture provisional policy", bundleId: "fixture", bundleVersion: "1", matchedPolicyIds: [], slicedPolicyIds: [], evaluationMs: 0 },
    yoloRecommendedPolicyDecision: undefined, authoredRuleIds: [], identityPolicyEvidence: {},
    gated: false, approvalAdmittedThisInvocation: false, approvalReservationReceiptId: reservationId
  };
  return { ctx, state, store, policyCalls: () => policyCalls };
}

const errors: Array<{ name: string; make: () => unknown; message: string }> = [
  { name: "prototype-less value", make: () => Object.create(null), message: "Unknown error" },
  { name: "throwing coercion", make: () => ({ [Symbol.toPrimitive]() { throw new Error("coercion trap"); } }), message: "Unknown error" },
  { name: "throwing Error.message getter", make: () => Object.defineProperty(new Error(), "message", { get() { throw new Error("message trap"); } }), message: "Unknown error" },
  { name: "throwing prototype trap", make: () => new Proxy({}, { getPrototypeOf() { throw new Error("prototype trap"); } }), message: "Unknown error" },
  { name: "non-string Error.message", make: () => Object.defineProperty(new Error(), "message", { value: Object.create(null) }), message: "Unknown error" },
  { name: "ordinary Error", make: () => new Error("policy evaluation failed"), message: "policy evaluation failed" },
  { name: "primitive throw", make: () => "policy string failure", message: "policy string failure" }
];

describe("deferred resolved-identity policy error tracing", () => {
  it("does not read error details when no tracer is active", async () => {
    let reads = 0;
    const error = Object.defineProperty(new Error(), "message", { get() {
      reads += 1;
      throw new Error("message getter must stay unevaluated");
    } });
    const { ctx, state } = await fixture(error);
    let caught: unknown;
    try {
      await runWithLatencyTracer(undefined, () => resolveDeferredPassthroughIdentity(ctx, state));
    } catch (failure) {
      caught = failure;
    }
    expect(caught === error).toBe(true);
    expect(reads).toBe(0);
  });

  for (const traced of [true, false]) {
    it.each(errors)(`preserves $name and governance state with tracing ${traced ? "on" : "off"}`, async ({ make, message }) => {
      const error = make();
      const { ctx, state, store, policyCalls } = await fixture(error);
      const before = structuredClone(store.snapshot());
      const tracer = traced ? createBufferingLatencyTracer({ workspaceId: ctx.input.workspaceId }) : undefined;
      // This is the exported phase and real tracer: without a span the old optional chain
      // never evaluates error rendering, so a tracer-free test cannot reproduce the defect.
      let caught: unknown;
      let resolved = false;
      try {
        await runWithLatencyTracer(tracer, () => resolveDeferredPassthroughIdentity(ctx, state));
        resolved = true;
      } catch (failure) {
        caught = failure;
      }
      expect(resolved).toBe(false);
      expect(caught === error).toBe(true);
      expect(policyCalls()).toBe(1);
      // No fake success/final receipt, approval consume/release, or other store mutation.
      expect(store.snapshot()).toEqual(before);
      expect(state.approvalReservationReceiptId).toBe(before.approvals.find(row => row.id === ctx.input.approvalId)?.consumptionReservationId);
      if (tracer) {
        const spans = tracer.drain().filter(span => span.unitName === "tool.policy.resolved_identity");
        expect(spans).toHaveLength(1);
        expect(spans[0]).toMatchObject({ status: "error", metadata: { error: message } });
        expect(spans[0]?.metadata?.unfinished).toBeUndefined();
      }
    });
  }
});
