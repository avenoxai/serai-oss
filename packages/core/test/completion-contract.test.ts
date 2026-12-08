import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { FleetCompletionContractViolationError } from "../src/fleet-lanes.js";
import { InMemoryHubStore } from "../src/store.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function executorTask() {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...scope,
    instructions: "Exercise aggregate completion-contract validation.",
    laneRole: "executor",
    laneClaims: ["packages/core/src/fleet-lanes.ts"],
    idempotencyKey: "completion-contract-regression"
  });
  return { store, taskId: delegated.task.id };
}

function codeReviewerTask(idempotencyKey: string) {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...scope,
    instructions: "Review a non-git operational result.",
    laneRole: "code-reviewer",
    idempotencyKey
  });
  return { store, taskId: delegated.task.id };
}

describe("fleet completion contract", () => {
  it("reports every executor problem and a validator-derived required shape in one error", () => {
    const { store, taskId } = executorTask();

    let thrown: unknown;
    try {
      store.completeWorkflowTask({
        ...scope,
        taskId,
        status: "succeeded",
        safeResult: {
          summary: "implemented",
          // Problem 1: commands is absent.
          touchedFiles: ["packages/core/src/fleet-lanes.ts"],
          // Problem 2: no passed diagnostic carries evidence.
          diagnostics: [{ status: "failed", command: "pnpm test", scope: "apps/cli" }],
          evidenceRefs: ["packages/core/test/completion-contract.test.ts"],
          verificationStatus: "passed"
          // Problem 3: no qualifying diagnostic scope covers the touched file.
        }
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(FleetCompletionContractViolationError);
    const violation = thrown as FleetCompletionContractViolationError;
    expect(violation.code).toBe("completion_contract_violation");
    expect(violation.problems).toEqual([
      "result.commands is required for executor lanes",
      "diagnostics must include at least one passed entry with command, scope, and evidenceRef",
      "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
    ]);
    expect(violation.requiredShape).toEqual({
      summary: "done",
      commands: ["pnpm test"],
      touchedFiles: ["path/to/file.ts"],
      diagnostics: [{
        status: "passed",
        command: "pnpm test",
        scope: "path/to/file.ts",
        evidenceRef: "path/to/test.ts"
      }],
      evidenceRefs: ["path/to/test.ts"],
      verificationStatus: "passed"
    });
    expect(violation.message).toMatch(/requires result fields: commands.*passed diagnostic.*cover every touched file/s);
  });

  it("accepts a minimal valid executor result", () => {
    const { store, taskId } = executorTask();
    const completed = store.completeWorkflowTask({
      ...scope,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/core test"],
        touchedFiles: ["packages/core/src/fleet-lanes.ts"],
        diagnostics: [{
          status: "passed",
          command: "pnpm --filter @serai/core test",
          scope: "packages/core",
          evidenceRef: "packages/core/test/completion-contract.test.ts"
        }],
        evidenceRefs: ["packages/core/test/completion-contract.test.ts"],
        verificationStatus: "passed"
      }
    });

    expect(completed.task.status).toBe("succeeded");
  });

  it("does not require success evidence for an honestly failed executor result", () => {
    const { store, taskId } = executorTask();
    const completed = store.completeWorkflowTask({
      ...scope,
      taskId,
      status: "failed",
      error: "targeted gate failed",
      safeResult: { summary: "could not complete" }
    });

    expect(completed.task.status).toBe("failed");
  });

  it("keeps reviewedHeads optional for an ordinary non-git code review", () => {
    const { store, taskId } = codeReviewerTask("ordinary-code-review");
    const completed = store.completeWorkflowTask({
      ...scope,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issue"],
        evidenceRefs: ["receipt:ordinary-review"],
        reviewedTaskIds: ["task_non_git"]
      }
    });

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.safeResult).not.toHaveProperty("reviewedHeads");
  });

  it("validates immutable reviewedHeads when a code reviewer supplies them", () => {
    const { store, taskId } = codeReviewerTask("malformed-reviewed-head");

    expect(() => store.completeWorkflowTask({
      ...scope,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issue"],
        evidenceRefs: ["receipt:head-review"],
        reviewedTaskIds: ["task_executor"],
        reviewedHeads: { task_executor: "short-sha" }
      }
    })).toThrow(/reviewedHeads.*full commit SHAs/i);
  });

  it("requires supplied reviewedHeads to match reviewedTaskIds exactly", () => {
    const { store, taskId } = codeReviewerTask("extra-reviewed-head");

    expect(() => store.completeWorkflowTask({
      ...scope,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issue"],
        evidenceRefs: ["receipt:head-review"],
        reviewedTaskIds: ["task_executor"],
        reviewedHeads: {
          task_executor: "a".repeat(40),
          task_unbound: "b".repeat(40)
        }
      }
    })).toThrow(/reviewedHeads keys must exactly match result.reviewedTaskIds/i);
  });
});
