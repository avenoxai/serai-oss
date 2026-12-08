import { randomUUID } from "node:crypto";
import { compareIsoInstants } from "../iso-instant.js";
import { DEFAULT_TUNING } from "./defaults.js";
import type {
  HubTuning,
  HubTuningOverrideValues,
  HubTuningValidationIssue,
  ListWorkspaceTuningOverridesInput,
  ProposeWorkspaceTuningOverrideInput,
  WorkspaceTuningOverrideRecord
} from "./types.js";
import { isPromotedTuningOverrideKey } from "./promoted-overrides.js";
import { validateTuningOverrideValues } from "./validate.js";

export function assertValidTuningOverrideValues(
  values: HubTuningOverrideValues,
  base: HubTuning = DEFAULT_TUNING
): void {
  const issues = Object.entries(values).flatMap(([knobKey, value]) => {
    const validationIssues = validateTuningOverrideValues({ [knobKey]: value }, base);
    if (validationIssues.some((issue) => issue.code === "unknown-knob" || issue.code === "immutable-knob")) {
      return validationIssues;
    }
    if (!isPromotedTuningOverrideKey(knobKey)) {
      return [{
        knobKey,
        code: "unknown-knob" as const,
        message: "knob is not in the promoted override allowlist"
      }];
    }
    return validationIssues;
  });
  if (issues.length > 0) {
    throw new Error(formatTuningOverrideIssues(issues));
  }
}

export function formatTuningOverrideIssues(issues: readonly HubTuningValidationIssue[]): string {
  return `Invalid tuning override: ${issues.map((issue) => `${issue.knobKey} (${issue.code}: ${issue.message})`).join("; ")}`;
}

export function governanceKnobsForOverrideValues(
  values: HubTuningOverrideValues,
  base: HubTuning = DEFAULT_TUNING
): string[] {
  return Object.keys(values)
    .filter((knobKey) => base.knobs[knobKey]?.governance === true)
    .sort();
}

export function nextWorkspaceTuningRevision(
  records: readonly WorkspaceTuningOverrideRecord[],
  workspaceId: string
): number {
  return records
    .filter((record) => record.workspaceId === workspaceId)
    .reduce(
      (max, record) =>
        typeof record.revision === "number" && Number.isFinite(record.revision)
          ? Math.max(max, Math.floor(record.revision))
          : max,
      0
    ) + 1;
}

export function createWorkspaceTuningOverrideRecord(input: ProposeWorkspaceTuningOverrideInput & {
  approvalId: string;
  proposalReceiptId: string;
  revision: number;
  now?: string;
}): WorkspaceTuningOverrideRecord {
  assertValidTuningOverrideValues(input.values);
  const governanceKnobs = governanceKnobsForOverrideValues(input.values);
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    revision: input.revision,
    values: input.values,
    status: "proposed",
    proposedBy: input.actorId,
    approvalId: input.approvalId,
    proposalReceiptId: input.proposalReceiptId,
    proposedAt: input.now ?? new Date().toISOString(),
    reason: input.reason,
    governanceKnobs: governanceKnobs.length > 0 ? governanceKnobs : undefined
  };
}

export function activeWorkspaceTuningOverride(
  records: readonly WorkspaceTuningOverrideRecord[],
  workspaceId: string
): WorkspaceTuningOverrideRecord | undefined {
  return records
    .filter((record) => record.workspaceId === workspaceId && record.status === "active")
    .sort(compareWorkspaceTuningOverrides)[0];
}

export function listWorkspaceTuningOverridesFromRecords(
  records: readonly WorkspaceTuningOverrideRecord[],
  query: ListWorkspaceTuningOverridesInput
): WorkspaceTuningOverrideRecord[] {
  const statuses = query.status && query.status.length > 0 ? new Set(query.status) : undefined;
  const limit =
    typeof query.limit !== "number" || !Number.isFinite(query.limit)
      ? 50
      : Math.max(0, Math.floor(query.limit));
  return records
    .filter((record) => {
      if (record.workspaceId !== query.workspaceId) return false;
      if (query.projectId && record.projectId && record.projectId !== query.projectId) return false;
      if (statuses && !statuses.has(record.status)) return false;
      return true;
    })
    .sort(compareWorkspaceTuningOverrides)
    .slice(0, limit);
}

export function compareWorkspaceTuningOverrides(
  left: WorkspaceTuningOverrideRecord,
  right: WorkspaceTuningOverrideRecord
): number {
  return right.revision - left.revision || compareIsoInstants(right.proposedAt, left.proposedAt) || right.id.localeCompare(left.id);
}
