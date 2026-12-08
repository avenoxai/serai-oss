import type { WorkflowSchedule } from "@serai/core";

export function scheduleTargetLabel(schedule: WorkflowSchedule): string {
  const explicitTarget =
    schedule.targetRecipeSlug ??
    schedule.targetRecipeId ??
    schedule.targetToolName ??
    schedule.targetWorkflowId ??
    schedule.targetOperationId;

  if (explicitTarget) return explicitTarget;
  if (schedule.targetKind === "gardener") return "workspace gardener pass";
  if (schedule.targetKind === "metric-snapshot") return "workspace metric snapshot";
  if (schedule.targetKind === "janitor") return "hub janitor retention pass";
  return "target unavailable";
}
