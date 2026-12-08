import { deterministicUuid } from "./ids.js";
import { createReceipt, sha256 } from "./receipt.js";
import { applySkillForgeFeedback } from "./skill-forge.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  AgentSurface,
  HarnessRunCheck,
  HarnessRunCheckStatus,
  HarnessRunReport,
  HarnessRunStatus,
  RiskLevel,
  SkillForgeFeedback,
  ToolCallReceipt,
  UUID,
  WorkflowLiveItem
} from "./types.js";
import type { EmitWarRoomEventInput, EmitWarRoomEventResult } from "./war-room.js";

export const harnessRunReportSchemaVersion = "harness-run-report.v1" as const;

const harnessRunStatuses: HarnessRunStatus[] = ["succeeded", "failed", "blocked", "cancelled"];
const harnessRunCheckStatuses: HarnessRunCheckStatus[] = ["passed", "failed", "skipped"];
const harnessRunSurfaces: AgentSurface[] = [
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}...` : value;
}

function cleanStringArray(value: unknown, maxItems = 50, maxLength = 500): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, maxItems)
    .map((item) => truncate(item.trim(), maxLength));
}

function cleanChecks(value: unknown): HarnessRunCheck[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .slice(0, 50)
    .flatMap((item) => {
      const command = typeof item.command === "string" ? item.command.trim() : "";
      const status = typeof item.status === "string" ? item.status : "";
      if (!command || !harnessRunCheckStatuses.includes(status as HarnessRunCheckStatus)) return [];
      const durationMs = typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
        ? Math.max(0, Math.round(item.durationMs))
        : undefined;
      const summary = typeof item.summary === "string" ? truncate(item.summary.trim(), 500) : undefined;
      return [{ command: truncate(command, 500), status: status as HarnessRunCheckStatus, durationMs, summary }];
    });
}

export interface CreateHarnessRunReportInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  task?: string;
  status: HarnessRunStatus;
  summary: string;
  receiptIds?: UUID[];
  changedFiles?: string[];
  checks?: HarnessRunCheck[];
  warnings?: string[];
  nextActions?: string[];
  safeOutput?: Record<string, unknown>;
  createdAt?: string;
}

export function createHarnessRunReport(input: CreateHarnessRunReportInput): HarnessRunReport {
  return {
    schemaVersion: harnessRunReportSchemaVersion,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    task: input.task ? truncate(input.task.trim(), 1000) : undefined,
    status: input.status,
    summary: truncate(input.summary.trim(), 2000),
    receiptIds: cleanStringArray(input.receiptIds),
    changedFiles: cleanStringArray(input.changedFiles),
    checks: cleanChecks(input.checks),
    warnings: cleanStringArray(input.warnings),
    nextActions: cleanStringArray(input.nextActions),
    safeOutput: buildSafeEnvelope(input.safeOutput),
    createdAt: input.createdAt ?? new Date().toISOString()
  };
}

export interface ParseHarnessRunReportResult {
  ok: boolean;
  report?: HarnessRunReport;
  errors: string[];
}

function stringField(record: Record<string, unknown>, field: string, errors: string[]): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${field} must be a non-empty string`);
    return "";
  }
  return value.trim();
}

export function parseHarnessRunReport(input: unknown): ParseHarnessRunReportResult {
  const errors: string[] = [];
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return { ok: false, errors: ["report must be valid JSON"] };
    }
  }
  if (!isRecord(value)) return { ok: false, errors: ["report must be an object"] };
  if (value.schemaVersion !== harnessRunReportSchemaVersion) {
    errors.push(`schemaVersion must be ${harnessRunReportSchemaVersion}`);
  }

  const status = typeof value.status === "string" ? value.status : "";
  if (!harnessRunStatuses.includes(status as HarnessRunStatus)) {
    errors.push("status must be succeeded, failed, blocked, or cancelled");
  }

  const surfaceRaw = stringField(value, "surface", errors);
  if (surfaceRaw && !harnessRunSurfaces.includes(surfaceRaw as AgentSurface)) {
    errors.push(`surface must be one of: ${harnessRunSurfaces.join(", ")}`);
  }
  const surface = surfaceRaw as AgentSurface;
  const workspaceId = stringField(value, "workspaceId", errors);
  const projectId = stringField(value, "projectId", errors);
  const actorId = stringField(value, "actorId", errors);
  const summary = stringField(value, "summary", errors);
  const createdAt = typeof value.createdAt === "string" && !Number.isNaN(Date.parse(value.createdAt))
    ? value.createdAt
    : "";
  if (!createdAt) errors.push("createdAt must be a valid timestamp");

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    errors: [],
    report: createHarnessRunReport({
      workspaceId,
      projectId,
      actorId,
      surface,
      sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
      task: typeof value.task === "string" ? value.task : undefined,
      status: status as HarnessRunStatus,
      summary,
      receiptIds: cleanStringArray(value.receiptIds),
      changedFiles: cleanStringArray(value.changedFiles),
      checks: cleanChecks(value.checks),
      warnings: cleanStringArray(value.warnings),
      nextActions: cleanStringArray(value.nextActions),
      safeOutput: isRecord(value.safeOutput) ? value.safeOutput : undefined,
      createdAt
    })
  };
}

export function buildHarnessRunReportInstruction(input?: { outputPath?: string }): string {
  const destination = input?.outputPath
    ? `Write the JSON report to ${input.outputPath}.`
    : "Return the JSON report as the final structured output.";
  return [
    "Produce a JSON object matching schemaVersion harness-run-report.v1.",
    "Include workspaceId, projectId, actorId, surface, status, summary, receiptIds, changedFiles, checks, warnings, nextActions, safeOutput, and createdAt.",
    "safeOutput must contain only summarized, non-secret fields; never include raw tool input, raw output, headers, tokens, cookies, passwords, or credentials.",
    destination
  ].join("\n");
}

export interface HarnessRunReportStore {
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  emitWarRoomEvent(input: EmitWarRoomEventInput): EmitWarRoomEventResult;
  // P1.R5: persist the outcome-derived skill-effectiveness feedback. Both production
  // call sites pass a full HubStore which already implements this; the narrow
  // interface keeps the dependency explicit.
  appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback;
  // Read-only: lets the ingest keep updating a session live item written under an earlier id
  // format (see harnessReportLiveItemId). Optional so a narrow test store stays valid.
  snapshot?(): { workflowLiveItems?: ReadonlyArray<Pick<WorkflowLiveItem, "id" | "workspaceId" | "projectId">> };
}

/**
 * The session live item a harness report updates. The id carries the workspace
 * (`harness-report:<workspaceId>:<projectId|global>:<sessionId>`) because the durable row id is
 * derived from this string alone: a session label such as `main` is not unique across projects.
 *
 * Compatibility, no migration: an item this exact scope already holds under the legacy
 * workspace-salted `harness-report:<workspaceId>:<sessionId>` or legacy
 * `harness-report:<sessionId>` id keeps that id, so an in-flight session goes on updating its own
 * row. A hydrated item carries the persisted UUID instead of the label, so all forms are matched by
 * their deterministic UUID as well and the item's own id is reused. Items of another workspace or
 * project are never matched.
 */
function harnessReportLiveItemId(
  store: Pick<HarnessRunReportStore, "snapshot">,
  report: { workspaceId: UUID; projectId?: UUID; sessionId?: UUID }
): string | undefined {
  if (!report.sessionId) return undefined;
  const scopedId = `harness-report:${report.workspaceId}:${report.projectId ?? "global"}:${report.sessionId}`;
  const workspaceScopedId = `harness-report:${report.workspaceId}:${report.sessionId}`;
  const legacyId = `harness-report:${report.sessionId}`;
  const own = (store.snapshot?.().workflowLiveItems ?? []).filter(
    (item) => item.workspaceId === report.workspaceId && item.projectId === report.projectId
  );
  if (own.length > 0) {
    for (const label of [scopedId, workspaceScopedId, legacyId]) {
      const persistedId = deterministicUuid(`live-item:${label}`);
      const existing = own.find((item) => item.id === label) ?? own.find((item) => item.id === persistedId);
      if (existing) return existing.id;
    }
  }
  return scopedId;
}

export interface IngestHarnessRunReportInput {
  report: unknown;
  idempotencyKey?: string;
  riskLevel?: RiskLevel;
  expectedWorkspaceId?: UUID;
  expectedProjectId?: UUID;
  expectedActorId?: UUID;
  // P1.R5: the skills loaded during the run, supplied by the agent on the transport
  // (NOT part of the audited report body). When present, the run outcome tunes the
  // `loaded-skill-used` signal weight. Omitted -> no feedback (opt-in).
  loadedSkillNames?: string[];
}

export interface IngestHarnessRunReportResult {
  report: HarnessRunReport;
  receipt: ToolCallReceipt;
  warRoomEvent: EmitWarRoomEventResult["event"];
  liveItem?: EmitWarRoomEventResult["liveItem"];
  // P1.R5: present only on a first-time ingest that carried loadedSkillNames.
  skillForgeFeedback?: SkillForgeFeedback;
}

function receiptStatusForHarnessRun(status: HarnessRunStatus): ToolCallReceipt["status"] {
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  return "executed";
}

function liveStatusForHarnessRun(status: HarnessRunStatus): NonNullable<EmitWarRoomEventInput["liveItem"]>["status"] {
  if (status === "succeeded") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  return "cancelled";
}

function clamp(min: number, max: number, value: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * P1.R5 — derive a deterministic skill-effectiveness signal from the run outcome.
 * No model: a succeeded run lifts the loaded-skill weight in proportion to its check
 * pass-rate; a failed/blocked run pushes it down. `cancelled` is a no-signal outcome.
 * The returned `observedLift` feeds the existing applySkillForgeFeedback EMA, so the
 * *sign* of the weight change tracks the run outcome (PRD acceptance).
 */
function observedLiftForRun(report: HarnessRunReport): { observedLift: number; verdict: "approved" | "rejected" } | undefined {
  if (report.status === "cancelled") return undefined;
  const considered = report.checks.filter((check) => check.status !== "skipped");
  const passRate = considered.length
    ? considered.filter((check) => check.status === "passed").length / considered.length
    : report.status === "succeeded" ? 1 : 0;
  if (report.status === "succeeded") {
    return { observedLift: clamp(0.05, 0.6, 0.35 + 0.25 * passRate), verdict: "approved" };
  }
  return { observedLift: clamp(0.05, 0.6, 0.05 + 0.15 * passRate), verdict: "rejected" };
}

function harnessReportIdempotencyKey(report: HarnessRunReport, explicit?: string): string {
  if (explicit) return explicit;
  return `harness_report:${sha256({
    workspaceId: report.workspaceId,
    projectId: report.projectId,
    actorId: report.actorId,
    sessionId: report.sessionId,
    createdAt: report.createdAt,
    status: report.status,
    summary: report.summary,
    changedFiles: report.changedFiles,
    checks: report.checks
  }).slice(0, 32)}`;
}

function assertHarnessReportScopeMatch(
  report: HarnessRunReport,
  expected: Pick<IngestHarnessRunReportInput, "expectedWorkspaceId" | "expectedProjectId" | "expectedActorId">
): void {
  if (expected.expectedWorkspaceId && report.workspaceId !== expected.expectedWorkspaceId) {
    throw new Error("Harness run report workspaceId does not match authenticated scope.");
  }
  if (expected.expectedProjectId && report.projectId !== expected.expectedProjectId) {
    throw new Error("Harness run report projectId does not match authenticated scope.");
  }
  if (expected.expectedActorId && report.actorId !== expected.expectedActorId) {
    throw new Error("Harness run report actorId does not match authenticated scope.");
  }
}

export function ingestHarnessRunReportOnStore(
  store: HarnessRunReportStore,
  input: IngestHarnessRunReportInput
): IngestHarnessRunReportResult {
  const parsed = parseHarnessRunReport(input.report);
  if (!parsed.ok || !parsed.report) {
    throw new Error(`Invalid harness run report: ${parsed.errors.join("; ")}`);
  }

  const report = parsed.report;
  const projectId = report.projectId;
  if (!projectId) {
    throw new Error("Invalid harness run report: projectId must be a non-empty string");
  }
  assertHarnessReportScopeMatch(report, input);
  const idempotencyKey = harnessReportIdempotencyKey(report, input.idempotencyKey);
  const createdReceipt = createReceipt({
    workspaceId: report.workspaceId,
    projectId: report.projectId,
    actorId: report.actorId,
    sessionId: report.sessionId,
    toolName: "hub_ingest_harness_run_report",
    idempotencyKey,
    riskLevel: input.riskLevel ?? "write",
    status: receiptStatusForHarnessRun(report.status),
    outputHash: sha256(report),
    input: {
      schemaVersion: report.schemaVersion,
      status: report.status,
      summary: report.summary,
      receiptIds: report.receiptIds,
      changedFiles: report.changedFiles,
      checkCount: report.checks.length,
      warningCount: report.warnings.length
    }
  });
  const receipt = store.appendReceipt(createdReceipt);
  // appendReceipt dedups by idempotencyKey: a re-ingest returns the pre-existing
  // receipt (different id) instead of the freshly-created one. We apply the
  // skill-effectiveness feedback ONLY on a first-time ingest so a retried report
  // does not double-apply the EMA (P1.R5 idempotency).
  const isFreshIngest = receipt.id === createdReceipt.id;

  const emitted = store.emitWarRoomEvent({
    workspaceId: report.workspaceId,
    projectId,
    actorId: report.actorId,
    sessionId: report.sessionId,
    surface: report.surface,
    eventType: "receipt_committed",
    title: `Harness report ${report.status}`,
    safePayload: {
      schemaVersion: report.schemaVersion,
      status: report.status,
      summary: report.summary,
      task: report.task,
      receiptIds: report.receiptIds,
      changedFiles: report.changedFiles,
      checks: report.checks,
      warnings: report.warnings,
      nextActions: report.nextActions,
      safeOutput: report.safeOutput,
      ingestedReceiptId: receipt.id
    },
    risk: input.riskLevel ?? "write",
    receiptId: receipt.id,
    idempotencyKey,
    liveItem: {
      id: harnessReportLiveItemId(store, report),
      kind: "session",
      status: liveStatusForHarnessRun(report.status),
      title: report.task ?? report.summary
    }
  });

  // P1.R5: correlate the run outcome to the skills that were loaded. Opt-in via
  // loadedSkillNames; the verdict + observedLift are a pure function of run status +
  // check pass-rate (no model). resolveSkillForgeTuning later reads the persisted
  // feedback so future sessions inherit the tuned `loaded-skill-used` weight.
  let skillForgeFeedback: SkillForgeFeedback | undefined;
  if (isFreshIngest && input.loadedSkillNames && input.loadedSkillNames.length > 0) {
    const lift = observedLiftForRun(report);
    if (lift) {
      const names = input.loadedSkillNames.slice(0, 20).join(",");
      const forge = applySkillForgeFeedback({
        workspaceId: report.workspaceId,
        projectId: report.projectId,
        signalKind: "loaded-skill-used",
        verdict: lift.verdict,
        observedLift: lift.observedLift,
        reasonCode: `harness-run:${report.status}:${names}`,
        now: report.createdAt
      });
      skillForgeFeedback = store.appendSkillForgeFeedback(forge.feedback);
    }
  }

  return {
    report,
    receipt,
    warRoomEvent: emitted.event,
    liveItem: emitted.liveItem,
    skillForgeFeedback
  };
}
