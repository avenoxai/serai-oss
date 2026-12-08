import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { planHookEvaluation } from "../src/harness.js";
import {
  createHookExecutionContext,
  hookExecutionTuning,
  ownResolvedTuningSnapshot
} from "../src/harness-plan.js";
import { createReceipt } from "../src/receipt.js";
import { applyTuningOverrides, DEFAULT_TUNING, knobNumber } from "../src/tuning/index.js";
import type { HookEvaluationInput } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function hookInput(eventName: HookEvaluationInput["eventName"], extra: Partial<HookEvaluationInput> = {}): HookEvaluationInput {
  return { ...scope, eventName, ...extra };
}

describe("owned hook tuning snapshot", () => {
  it("deeply owns and freezes a clone without freezing or retaining the resolver object", () => {
    const resolverValue = applyTuningOverrides(DEFAULT_TUNING, {
      "retrieval.lowBudgetMaxItems": 1
    }, 71);
    const owned = ownResolvedTuningSnapshot(resolverValue);

    expect(owned.value).not.toBe(resolverValue);
    expect(owned.value.knobs).not.toBe(resolverValue.knobs);
    expect(Object.isFrozen(owned.value)).toBe(true);
    expect(Object.isFrozen(owned.value.knobs)).toBe(true);
    expect(Object.isFrozen(owned.value.knobs["retrieval.lowBudgetMaxItems"])).toBe(true);
    expect(Object.isFrozen(resolverValue)).toBe(false);
    expect(Object.isFrozen(resolverValue.knobs)).toBe(false);

    resolverValue.tuningVersion = "mutated-after-assembly";
    resolverValue.knobs["retrieval.lowBudgetMaxItems"] = {
      ...resolverValue.knobs["retrieval.lowBudgetMaxItems"]!,
      value: 99
    };
    expect(owned.value.tuningVersion).toBe("1.0.0+ws.71");
    expect(knobNumber("retrieval.lowBudgetMaxItems", owned.value)).toBe(1);
    expect(owned.identity.tuningVersion).toBe("1.0.0+ws.71");
  });

  it("requires a resolved value only for a consumer plan", () => {
    const dataset = createDemoDataset();
    const consumer = planHookEvaluation(dataset, hookInput("SessionStart"));
    expect(() => createHookExecutionContext(consumer)).toThrow(/requires a resolved tuning snapshot/);
    const context = createHookExecutionContext(consumer, DEFAULT_TUNING);
    expect(hookExecutionTuning(context)?.tuningVersion).toBe(DEFAULT_TUNING.tuningVersion);

    const none = planHookEvaluation(dataset, hookInput("SubagentStart"));
    expect(createHookExecutionContext(none).tuning.kind).toBe("not-consumed");
  });
});

describe("hook evaluation plan", () => {
  it("suppresses advisory retrieval for PermissionRequest decision-only parity", () => {
    const dataset = createDemoDataset();
    dataset.receipts.push(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "failed",
      input: {}
    }));
    const input = hookInput("PreToolUse", { toolName: "github.push_branch" });

    expect(planHookEvaluation(dataset, input).failurePrecedent?.canonicalToolName).toBe("github.push_branch");
    expect(planHookEvaluation(dataset, input, { mode: "decision-only" })).toMatchObject({
      mode: "decision-only",
      tuningNeed: { kind: "none" }
    });
  });

  it("keeps real early/nonconsumer branches at zero tuning need", () => {
    const dataset = createDemoDataset();
    expect(planHookEvaluation(dataset, hookInput("PostToolUse", {
      toolName: "github.push_branch",
      toolOutput: { ok: false, exitCode: 1 }
    })).tuningNeed.kind).toBe("none");
    expect(planHookEvaluation(dataset, hookInput("SubagentStop")).tuningNeed.kind).toBe("none");

    for (const profile of dataset.harnessProfiles) profile.rules.skillReviewMode = "off";
    expect(planHookEvaluation(dataset, hookInput("PreCompact")).tuningNeed.kind).toBe("none");
  });
});
