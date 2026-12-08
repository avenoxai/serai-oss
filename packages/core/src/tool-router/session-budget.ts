import type { HubStore } from "../store.js";
import type { RiskLevel, UUID } from "../types.js";

export function checkSessionBudget(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  riskLevel: RiskLevel;
  consumingApproval: boolean;
}): { ok: boolean; code?: "budget_exhausted"; reason?: string } {
  if (input.riskLevel === "read") return { ok: true };
  const run = findBudgetedRun(input.store, input);
  if (!run || !run.sessionBudget) return { ok: true };
  const budget = run.sessionBudget;
  const spend = run.sessionBudgetSpend ?? { writesUsed: 0, externalUsed: 0, approvalsAutoConsumed: 0 };
  const isWrite = input.riskLevel === "write" || input.riskLevel === "destructive";
  const isExternal = input.riskLevel === "external";

  if (input.riskLevel === "destructive" && budget.allowDestructive === false) {
    return { ok: false, code: "budget_exhausted", reason: "Session budget forbids destructive tool calls." };
  }
  // Check the auto-consume cap BEFORE reserving/consuming so a gated call that hits the cap
  // blocks WITHOUT spending the human-granted approval (consumedAt stays undefined).
  if (input.consumingApproval && budget.maxApprovalsAutoConsumed !== undefined && spend.approvalsAutoConsumed >= budget.maxApprovalsAutoConsumed) {
    return { ok: false, code: "budget_exhausted", reason: "Session auto-approval budget exhausted." };
  }
  if (isWrite && budget.maxWrites !== undefined && spend.writesUsed >= budget.maxWrites) {
    return { ok: false, code: "budget_exhausted", reason: "Session write budget exhausted." };
  }
  if (isExternal && budget.maxExternal !== undefined && spend.externalUsed >= budget.maxExternal) {
    return { ok: false, code: "budget_exhausted", reason: "Session external-call budget exhausted." };
  }
  return { ok: true };
}

function findBudgetedRun(store: HubStore, scope: { workspaceId: UUID; projectId?: UUID; runId: UUID }) {
  return store.snapshot().runs.find(
    (item) =>
      item.id === scope.runId &&
      item.workspaceId === scope.workspaceId &&
      (scope.projectId ? !item.projectId || item.projectId === scope.projectId : !item.projectId)
  );
}

export function applySessionBudgetSpend(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  riskLevel: RiskLevel;
  consumedApproval: boolean;
}): void {
  const run = findBudgetedRun(input.store, input);
  if (!run || !run.sessionBudget) return;
  const spend = run.sessionBudgetSpend ?? { writesUsed: 0, externalUsed: 0, approvalsAutoConsumed: 0 };
  const isWrite = input.riskLevel === "write" || input.riskLevel === "destructive";
  const isExternal = input.riskLevel === "external";
  if (!isWrite && !isExternal && !input.consumedApproval) return;
  input.store.appendRun({
    ...run,
    sessionBudgetSpend: {
      writesUsed: spend.writesUsed + (isWrite ? 1 : 0),
      externalUsed: spend.externalUsed + (isExternal ? 1 : 0),
      approvalsAutoConsumed: spend.approvalsAutoConsumed + (input.consumedApproval ? 1 : 0)
    }
  });
}
