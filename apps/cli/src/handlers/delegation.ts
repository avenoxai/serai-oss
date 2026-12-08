import { claimFleetOwner, renewFleetOwner, releaseFleetOwner, fleetOwnerClaimStatus, type FleetOwnerWorktree } from "../fleet-owner-lease.js";
import { CliInputError } from "../cli-problem.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import {
  buildSafeEnvelope,
  buildQuestionPacksForActor,
  buildDelegationBrief,
  CLI_TASK_KEYED_WATCH_POLL_SECTIONS,
  computeDelegationWatchSignal,
  delegationSkillExecutionContext,
  delegateBatchViaStore,
  resolveDelegateBatchReplayFanOutGroupId,
  delegateTaskViaStore,
  delegationPointReadOutrunsSnapshot,
  describeWorkflowTaskRecovery,
  isDaemonLive,
  isTransientInfrastructureError,
  listDelegationMessagesFromStore,
  parseFleetSupervisorLanes,
  parseConductorPolicy,
  parseDecisionRootRef,
  POINT_OPERATION_MESSAGES,
  resolveActorAccess,
  retryTransient,
  retryTransientPoint,
  retryWriteLoadUnavailable,
  readDelegationMessageFromStore,
  readDelegationTaskFromStore,
  runEventWindowBounds,
  selectDelegationSkillPointers,
  StoreTemporarilyUnavailableError,
  sweepExpiredDelegationQuestionsOnStore,
  parseFleetStyleContractMode,
  projectDelegationSafeResult,
  readSafeEnvelopeTruncation,
  type DecisionRootRef,
  type DelegationMessageKind,
  type DelegationMessageStatus,
  type HubDataset,
  type HubStore,
  type HubStoreHydrationFacetName,
  type JoinPolicy,
  type PointOpResult,
  type SafeEnvelopeTruncatedField,
  type SupabaseRefreshInput,
  type TaskStatusPointValue,
  type TransientPointRetryOptions,
  type UUID,
  type WorkflowTask,
  type WorkflowLeaseReadout,
  type WorkflowTaskRecoveryReadout,
  type WorkflowTaskStatus
} from "@serai/core";
import { workflowTaskStatuses } from "../cli-enums.js";
import {
  parseStrictIsoTimestamp,
  assertSurface,
  parseCsv,
  parseMaybeJson,
  parseMetadata,
  parseRecordPayload
} from "../cli-validators.js";
import { createPollWaiter, MAX_TIMER_DELAY_MS, resolveRuntimeCorrelationId } from "../dispatch/helpers.js";
import { positionalAfterVerb, verbArgvStart } from "../dispatch/verb-argv.js";
import { markHydrationDependentResult } from "../dispatch/honest-reads.js";
import { declareIdempotencyKey } from "../dispatch/honest-writes.js";
import { assertFleetLaunchNotNested } from "../fleet-lanes.js";
import {
  buildFleetManifest,
  buildFleetLocalPlan,
  buildFleetPlan,
  buildLaneEnv,
  classifyFleetLaneLiveness,
  collectFleetSystemResources,
  createFleetManifest,
  finalizeReservedFleetManifest,
  releaseFleetManifestReservation,
  defaultFleetManifestPath,
  fleetSessionBindingWarnings,
  latestFleetCheckIns,
  laneTaskIdFromFlagsOrEnv,
  mergeFleetSystemResources,
  mutateFleetManifest,
  provisionFleetLanes,
  readOptionalFleetManifest,
  resolveFleetBaseCommit,
  tryResolveFleetBaseCommit,
  shellQuote,
  spawnFleetLanesInManifest,
  summarizeFleetSpawn
} from "../fleet-supervisor.js";
import { laneDiagnosticsRunner, resolveTrustedLaneWorktreeRoot, runLaneDiagnostics } from "../lane-diagnostics.js";
import { findProjectConfigPath, resolveSeraiCacheDir } from "../agent-config.js";
import { conductorPathsForManifest, readConductorAttentionSnapshot } from "../fleet-conductor-contract.js";
import { boundedTaskBrief } from "../task-brief.js";

type CliDelegationTaskView = Pick<HubDataset["workflowTasks"][number], "id" | "workspaceId" | "actorId" | "assignedActorId">;
type SweepCapableStore = HubStore & {
  sweepExpiredDelegationQuestions?: (input: Parameters<typeof sweepExpiredDelegationQuestionsOnStore>[1]) => ReturnType<typeof sweepExpiredDelegationQuestionsOnStore>;
};

interface DelegationCommandErrorEnvelope {
  error: {
    code: string;
    message: string;
    problems?: string[];
    requiredShape?: Record<string, unknown>;
  };
}

const DELEGATION_TRANSIENT_RETRY_ATTEMPTS = 3;
const DELEGATION_TRANSIENT_RETRY_BACKOFF_MS = 20_000;
const FLEET_STATUS_OPEN_ATTENTION_LIMIT = 100;
const FLEET_STATUS_WARNING_LIMIT = 50;
const TASK_COMPLETE_DIAGNOSTICS_EXAMPLE =
  `[{"status":"passed","command":"pnpm test","scope":"apps/cli","evidenceRef":"apps/cli/test/contract-drift.test.ts"}]`;

export const TASK_POINT_OPERATION_MESSAGES = POINT_OPERATION_MESSAGES;

/**
 * Compact task envelope (G051). The full point envelope carries the whole task —
 * description, safeInput, metadata — plus a receipt, so `hub task-claim --json` is
 * multi-kilobyte and buries `claimToken` at `.value.task.claimToken`. `--compact`
 * (or `--fields <names>`) lifts the claim identity to the top level of `.value`.
 * The full envelope stays the DEFAULT: the conductor and every existing consumer
 * read `.value.task`, so narrowing must be opt-in.
 */
export interface CompactTaskEnvelope {
  taskId: string;
  status: string;
  claimToken?: string;
  claimLeaseExpiresAt?: string;
  claimedByActorId?: string;
  laneClaims?: string[];
  version?: number;
  updatedAt?: string;
  receiptId?: string;
  pendingMessages?: number;
  leaseState?: WorkflowLeaseReadout["state"];
  claimAtomicity?: WorkflowLeaseReadout["claimAtomicity"];
  recovery?: WorkflowTaskRecoveryReadout;
}

// Alias map so a lane can ask for the thing it needs by the name it already uses
// (`--fields claimToken,lease,status`) instead of the storage column spelling.
const TASK_COMPACT_FIELD_ALIASES: Readonly<Record<string, keyof CompactTaskEnvelope>> = Object.freeze({
  taskid: "taskId",
  id: "taskId",
  status: "status",
  token: "claimToken",
  claimtoken: "claimToken",
  lease: "claimLeaseExpiresAt",
  claimlease: "claimLeaseExpiresAt",
  claimleaseexpiresat: "claimLeaseExpiresAt",
  claimedby: "claimedByActorId",
  claimedbyactorid: "claimedByActorId",
  claims: "laneClaims",
  laneclaims: "laneClaims",
  version: "version",
  updatedat: "updatedAt",
  receipt: "receiptId",
  receiptid: "receiptId",
  pending: "pendingMessages",
  pendingmessages: "pendingMessages",
  leasestate: "leaseState",
  claimatomicity: "claimAtomicity",
  recovery: "recovery"
});

interface TaskCompactRequest {
  enabled: boolean;
  fields?: readonly (keyof CompactTaskEnvelope)[];
}

export function taskCompactRequest(flags: Record<string, unknown>): TaskCompactRequest {
  const requested = parseCsv(flags.fields);
  if (requested && requested.length > 0) {
    const fields: (keyof CompactTaskEnvelope)[] = [];
    const unknown: string[] = [];
    for (const name of requested) {
      const resolved = TASK_COMPACT_FIELD_ALIASES[name.toLowerCase()];
      if (!resolved) unknown.push(name);
      else if (!fields.includes(resolved)) fields.push(resolved);
    }
    if (unknown.length > 0) {
      throw new Error(
        `Unknown --fields value(s): ${unknown.join(", ")}. Expected any of: ${[
          ...new Set(Object.values(TASK_COMPACT_FIELD_ALIASES))
        ].join(", ")}.`
      );
    }
    // taskId always survives: an envelope that cannot say WHICH task it describes
    // is worse than a big one.
    if (!fields.includes("taskId")) fields.unshift("taskId");
    return { enabled: true, fields };
  }
  return { enabled: flags.compact === true };
}

export function compactTaskEnvelope(
  value: {
    task: WorkflowTask;
    receipt?: { id?: string };
    messages?: readonly { status?: string }[];
    recovery?: WorkflowTaskRecoveryReadout;
  },
  request: TaskCompactRequest
): CompactTaskEnvelope {
  const full: CompactTaskEnvelope = {
    taskId: value.task.id,
    status: value.task.status,
    ...(value.recovery ? {
      leaseState: value.recovery.lease.state,
      claimAtomicity: value.recovery.lease.claimAtomicity,
      ...(request.fields?.includes("recovery") ? { recovery: value.recovery } : {})
    } : {}),
    ...(value.task.claimToken ? { claimToken: value.task.claimToken } : {}),
    ...(value.task.claimLeaseExpiresAt ? { claimLeaseExpiresAt: value.task.claimLeaseExpiresAt } : {}),
    ...(value.task.claimedByActorId ? { claimedByActorId: value.task.claimedByActorId } : {}),
    ...(value.task.laneClaims ? { laneClaims: value.task.laneClaims } : {}),
    ...(value.task.version !== undefined ? { version: value.task.version } : {}),
    ...(value.task.updatedAt ? { updatedAt: value.task.updatedAt } : {}),
    ...(value.receipt?.id ? { receiptId: value.receipt.id } : {}),
    ...(value.messages
      ? { pendingMessages: value.messages.filter((message) => message.status === "pending").length }
      : {})
  };
  if (!request.fields) return full;
  const narrowed: Record<string, unknown> = {};
  for (const field of request.fields) {
    if (full[field] !== undefined) narrowed[field] = full[field];
  }
  // taskId is unconditional even when the task carries no value for a requested field.
  narrowed.taskId = full.taskId;
  return narrowed as unknown as CompactTaskEnvelope;
}

function withCompactTaskValue<T extends { task: WorkflowTask; receipt?: { id?: string }; messages?: readonly { status?: string }[] }>(
  result: PointOpResult<T>,
  request: TaskCompactRequest
): PointOpResult<T> {
  if (!request.enabled || result.state !== "found" || !result.value) return result;
  return { ...result, value: compactTaskEnvelope(result.value, request) as unknown as T };
}

function withTaskRecoveryValue<T extends { task: WorkflowTask }>(result: PointOpResult<T>, store: HubStore): PointOpResult<T & { recovery?: WorkflowTaskRecoveryReadout }> {
  if (result.state !== "found" || !result.value) return result;
  return { ...result, value: { ...result.value,
    recovery: describeWorkflowTaskRecovery(store.snapshot(), result.value.task, { capabilities: store.capabilities })
  } };
}

/**
 * Resolve a repo-relative `--file`/`--manifest`/`--fleetDir` against the BOUND
 * project root, not the process cwd (G134).
 *
 * Under `pnpm --filter @serai/cli dev` the effective cwd is `apps/cli`, so every
 * repo-relative path a caller types (`fleets/wave-2/lanes.json`) missed, and the
 * resulting ENOENT named neither the cwd it resolved against nor the absolute path
 * it tried. Absolute paths are returned untouched; an unbound checkout keeps the
 * cwd behaviour rather than inventing a root.
 */
export function boundProjectRoot(flags: Record<string, unknown>, cwd: string = process.cwd()): string {
  if (flags.projectRoot) return resolve(String(flags.projectRoot));
  const configPath = findProjectConfigPath(cwd);
  // <root>/.serai/config.json -> <root>
  return configPath ? dirname(dirname(configPath)) : cwd;
}

export function resolveBoundProjectPath(
  value: string,
  flags: Record<string, unknown>,
  cwd: string = process.cwd()
): string {
  return isAbsolute(value) ? value : resolve(boundProjectRoot(flags, cwd), value);
}

/**
 * The bound-root spelling of one path-shaped flag (with an env fallback). Every
 * `--manifest`/`--fleetDir` site resolves through this so a manifest written by
 * `fleet launch` is readable by `fleet status` under the same relative spelling.
 */
function boundProjectFlagPath(
  flags: Record<string, unknown>,
  key: string,
  fallback?: string
): string | undefined {
  const raw = flags[key] !== undefined && flags[key] !== null ? String(flags[key]) : fallback;
  return raw ? resolveBoundProjectPath(raw, flags) : undefined;
}

function readBoundProjectFile(value: string, flagName: string, flags: Record<string, unknown>): string {
  const resolved = resolveBoundProjectPath(value, flags);
  try {
    return readFileSync(resolved, "utf8");
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code !== "ENOENT") throw error;
    throw new CliInputError(
      `${flagName} ${value} was not found. Tried ${resolved} (relative paths resolve against the bound project root `
      + `${boundProjectRoot(flags)}; effective cwd is ${process.cwd()}). Pass an absolute path or --projectRoot <dir>.`,
      "INVALID_TOOL_INPUT"
    );
  }
}

/**
 * `hub delegate` / `hub delegate-batch` create a DURABLE TASK RECORD. They start no
 * process: the task sits in `waiting_agent` until a lane is spawned or the assigned
 * agent claims it. The success envelope said nothing about that, so "delegated" read
 * as "work started" (G127). These fields make the distinction explicit and carry the
 * exact follow-on commands, with the ids already filled in.
 */
export interface DelegationLaunchDisclosure {
  launchRequired: boolean;
  spawned: false;
  nextAction?: string;
}

export function delegationLaunchDisclosure(input: {
  tasks: readonly { id: string; status: string; assignedActorId?: string; assignedSurface?: string }[];
  surface: string;
}): DelegationLaunchDisclosure {
  const waiting = input.tasks.filter((task) => task.status === "waiting_agent");
  if (waiting.length === 0) return { launchRequired: false, spawned: false };
  const claims = waiting.map((task) =>
    `- \`hub task-claim --taskId ${shellQuote(task.id)} --surface ${shellQuote(task.assignedSurface ?? input.surface)} --json\``
  );
  return {
    launchRequired: true,
    spawned: false,
    nextAction:
      `No agent process was started: ${waiting.length} task(s) are durable in waiting_agent. `
      + "Claim these just-created tasks directly; do not delegate replacements:\n"
      + claims.join("\n")
  };
}

/**
 * Which strings of the task a call just wrote were cut by the stored-envelope size cap
 * (N1-FU1). Core records the cut on the envelope (`truncatedFields`); without this the
 * caller still had to sniff the stored strings for a `...[truncated]` suffix. Paths and
 * lengths only — the stored or supplied content is never repeated here.
 */
export interface StoredTruncationReport {
  safeInput?: SafeEnvelopeTruncatedField[];
  safeResult?: SafeEnvelopeTruncatedField[];
}

export interface StoredBatchTruncationReport {
  items: Array<{ index: number; taskId: string; safeInput: SafeEnvelopeTruncatedField[] }>;
}

type StoredEnvelopeTask = { id: string; safeInput?: Record<string, unknown>; safeResult?: Record<string, unknown> };

export function storedTruncationReport(
  task: StoredEnvelopeTask,
  envelope: "safeInput" | "safeResult"
): StoredTruncationReport | undefined {
  const read = readSafeEnvelopeTruncation(task[envelope]);
  return read.truncated ? { [envelope]: read.fields } : undefined;
}

export function storedBatchTruncationReport(tasks: readonly StoredEnvelopeTask[]): StoredBatchTruncationReport | undefined {
  const items = tasks.flatMap((task, index) => {
    const read = readSafeEnvelopeTruncation(task.safeInput);
    return read.truncated ? [{ index, taskId: task.id, safeInput: read.fields }] : [];
  });
  return items.length > 0 ? { items } : undefined;
}

const STRICT_STORED_ENVELOPE_REFUSAL =
  "Strict mode refuses values that exceed the stored task string size cap.";

/** Refuse before any store call when strict mode would otherwise shorten a stored string. */
function assertStrictStoredEnvelope(
  strict: unknown,
  payloads: readonly (Record<string, unknown> | undefined)[]
): void {
  if (strict !== true) return;
  for (const payload of payloads) {
    const envelope = buildSafeEnvelope(payload, { markTruncations: true });
    if (readSafeEnvelopeTruncation(envelope).truncated) throw new Error(STRICT_STORED_ENVELOPE_REFUSAL);
  }
}

// The JSON report carries every recorded field; the one-line note names the first few and
// counts the rest, so a 100-field marker cannot turn stderr into a wall.
const STORED_TRUNCATION_NOTE_FIELD_LIMIT = 5;
const STORED_TRUNCATION_NOTE_PATH_MAX = 96;

// A path is built from caller-chosen object keys: keep it on one line and bounded.
function truncationNotePath(path: string): string {
  const printable = path.replace(/[^\x20-\x7e]/g, "?");
  return printable.length > STORED_TRUNCATION_NOTE_PATH_MAX
    ? `${printable.slice(0, STORED_TRUNCATION_NOTE_PATH_MAX)}...`
    : printable;
}

function truncationNoteFields(entries: ReadonlyArray<{ label: string; field: SafeEnvelopeTruncatedField }>): string {
  const count = (value: number) => value.toLocaleString("en-US");
  const shown = entries.slice(0, STORED_TRUNCATION_NOTE_FIELD_LIMIT).map(({ label, field }) =>
    `${label}${truncationNotePath(field.path)}: ${count(field.originalLength)} -> ${count(field.keptLength)}`
  );
  const rest = entries.length - shown.length;
  return rest > 0 ? `${shown.join(", ")}, and ${rest} more; --json lists all` : shown.join(", ");
}

const STORED_INPUT_TRUNCATION_TAIL =
  "the delegate still receives the full instructions; source and context values exist only in this stored copy.";

export function storedInputTruncationNote(fields: readonly SafeEnvelopeTruncatedField[]): string {
  return `note: ${fields.length} field(s) in the stored task input were shortened by the size cap `
    + `(${truncationNoteFields(fields.map((field) => ({ label: "", field })))}); ${STORED_INPUT_TRUNCATION_TAIL}`;
}

export function storedBatchInputTruncationNote(report: StoredBatchTruncationReport): string {
  const entries = report.items.flatMap((item) =>
    item.safeInput.map((field) => ({ label: `item ${item.index} `, field }))
  );
  return `note: ${entries.length} field(s) in the stored task input of ${report.items.length} child task(s) were shortened by the size cap `
    + `(${truncationNoteFields(entries)}); ${STORED_INPUT_TRUNCATION_TAIL}`;
}

export function storedResultTruncationNote(fields: readonly SafeEnvelopeTruncatedField[]): string {
  return `note: ${fields.length} field(s) in the stored task result were shortened by the size cap `
    + `(${truncationNoteFields(fields.map((field) => ({ label: "", field })))}); the stored result is the only copy, so the cut text is not recoverable from the hub.`;
}

function taskQuestionResumeCommand(input: {
  workspaceId: UUID;
  projectId?: UUID;
  surface: string;
  taskId: string;
}): string {
  return [
    "hub task messages",
    `--taskId ${shellQuote(input.taskId)}`,
    `--workspace ${shellQuote(input.workspaceId)}`,
    ...(input.projectId ? [`--project ${shellQuote(input.projectId)}`] : []),
    `--surface ${shellQuote(input.surface)}`,
    "--messageKind question",
    "--status pending,answered,expired",
    "--json"
  ].join(" ");
}

class TaskAskWaitReadUnavailableError extends Error {
  readonly messageId: string;
  readonly resumeCommand: string;

  constructor(input: {
    cause: unknown;
    messageId: string;
    resumeCommand: string;
  }) {
    const detail = input.cause instanceof Error ? input.cause.message : String(input.cause);
    super(`Question ${input.messageId} was posted, but its answer could not be read: ${detail}`, { cause: input.cause });
    this.name = "TaskAskWaitReadUnavailableError";
    this.messageId = input.messageId;
    this.resumeCommand = input.resumeCommand;
  }
}

function fleetLaunchPolicy(flags: Record<string, unknown>): ReturnType<typeof parseConductorPolicy> {
  const policyPath = typeof flags.policy === "string" ? flags.policy.trim() : "";
  return parseConductorPolicy(policyPath ? JSON.parse(readFileSync(policyPath, "utf8")) : {});
}

function countFleetStatuses(values: Array<string | undefined>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const key = value ?? "unavailable";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function renderTaskPointResult<T>(
  flags: Record<string, unknown>,
  taskId: string,
  result: PointOpResult<T>
): T | PointOpResult<T> {
  let rendered = result;
  if (result.state === "absent") {
    const guidance = taskId.length < 36 ? ` ${TASK_POINT_OPERATION_MESSAGES.fullUuidGuidance}` : "";
    rendered = {
      ...result,
      retryable: false,
      failure: `${TASK_POINT_OPERATION_MESSAGES.taskNotFound} Task: ${taskId}.${guidance}`
    };
  }
  if (rendered.state === "found") return flags.json === true ? rendered : rendered.value as T;
  if (flags.json === true) {
    process.exitCode = 1;
    return rendered;
  }
  throw new Error(rendered.failure ?? TASK_POINT_OPERATION_MESSAGES.taskUnavailable);
}

async function runTaskPointCommand<T>(
  flags: Record<string, unknown>,
  taskId: string,
  run: () => Promise<PointOpResult<T>>
): Promise<T | PointOpResult<T> | DelegationCommandErrorEnvelope> {
  try {
    return renderTaskPointResult(flags, taskId, await run());
  } catch (error) {
    // Point results describe storage authority and write certainty. Domain validation
    // failures remain command errors and retain their structured JSON teaching fields.
    if (flags.json === true) return delegationCommandErrorEnvelope(error);
    throw error;
  }
}

function attachIdempotentPointRetry<T>(
  result: PointOpResult<T>,
  idempotencyKey: string,
  retryCommand?: string
): PointOpResult<T> {
  if (result.state !== "unavailable" || result.committed !== undefined) return result;
  return {
    ...result,
    idempotencyKey,
    retryWith: `--idempotencyKey ${idempotencyKey}`,
    ...(retryCommand ? { retryCommand } : {})
  };
}

// task-complete's terminal receipt is keyed by the TASK (`workflow-task:<id>:terminal`), so an
// ambiguous completion is safe to replay with no key at all — advertising a per-process key here
// would be worse than useless: a fresh key per attempt is exactly what defeats convergence.
const TASK_COMPLETE_KEYLESS_AMBIGUITY =
  "Task data timed out after the write was sent. Whether it committed is unknown; re-run the same "
  + "'hub task-complete' for this task — the terminal receipt is keyed by the task, so the replay "
  + "converges on one receipt. Pass --idempotencyKey only to scope a replay to one caller attempt.";

function attachTaskCompleteReplayGuidance<T>(
  result: PointOpResult<T>,
  idempotencyKey?: string
): PointOpResult<T> {
  if (result.state !== "unavailable" || result.committed !== undefined) return result;
  if (idempotencyKey) return attachIdempotentPointRetry(result, idempotencyKey);
  const failure = result.failure ?? TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous;
  if (!failure.startsWith(TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous)) return result;
  return {
    ...result,
    failure: `${TASK_COMPLETE_KEYLESS_AMBIGUITY}${failure.slice(TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous.length)}`
  };
}

// task-claim mints its OWN claim token per attempt, so a caller key would not be the thing that
// converges a replay — `planWorkflowTaskClaim` already returns `kind: "idempotent"` when the same
// actor re-claims its own live lease. The ambiguous claim is therefore keyless-safe to re-run, and
// the generic "retry with the same idempotency key" text advertises a key this verb never returns.
const TASK_CLAIM_KEYLESS_AMBIGUITY =
  "Task data timed out after the write was sent. Whether it committed is unknown; re-run the same "
  + "'hub task-claim' for this task — a live claim held by the same actor converges idempotently, "
  + "so the replay returns the existing claim instead of minting a second one.";

function taskClaimRetryCommand(input: {
  workspaceId: UUID;
  projectId?: UUID;
  surface: string;
  taskId: string;
}): string {
  return [
    "hub task-claim",
    `--taskId ${shellQuote(input.taskId)}`,
    `--workspace ${shellQuote(input.workspaceId)}`,
    ...(input.projectId ? [`--project ${shellQuote(input.projectId)}`] : []),
    `--surface ${shellQuote(input.surface)}`,
    "--json"
  ].join(" ");
}

function attachTaskClaimReplayGuidance<T>(
  result: PointOpResult<T>,
  retryCommand: string
): PointOpResult<T> {
  if (result.state !== "unavailable" || result.committed !== undefined) return result;
  const failure = result.failure ?? TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous;
  if (!failure.startsWith(TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous)) return result;
  return {
    ...result,
    failure: `${TASK_CLAIM_KEYLESS_AMBIGUITY}${failure.slice(TASK_POINT_OPERATION_MESSAGES.taskWriteAmbiguous.length)}`,
    retryCommand
  };
}

function taskNoteRetryCommand(input: {
  workspaceId: UUID;
  projectId?: UUID;
  surface: string;
  taskId: string;
  note: string;
  idempotencyKey: string;
}): string {
  return [
    "hub task note",
    `--taskId ${shellQuote(input.taskId)}`,
    `--workspace ${shellQuote(input.workspaceId)}`,
    ...(input.projectId ? [`--project ${shellQuote(input.projectId)}`] : []),
    `--surface ${shellQuote(input.surface)}`,
    `--note ${shellQuote(input.note)}`,
    `--idempotencyKey ${shellQuote(input.idempotencyKey)}`,
    "--json"
  ].join(" ");
}

const TASK_POINT_RETRY_ATTEMPTS = 3;
const TASK_ASK_DELIVERY_DEADLINE_MS = 45_000;

async function withTaskAskDeliveryDeadline<T>(run: (expired: () => boolean) => Promise<T>): Promise<T> {
  const configured = Number(process.env.SERAI_TASK_ASK_DELIVERY_DEADLINE_MS);
  const deadlineMs = Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : TASK_ASK_DELIVERY_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    return await Promise.race([
      run(() => expired),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(Object.assign(new StoreTemporarilyUnavailableError(
            `task ask delivery exceeded ${deadlineMs}ms; durable write outcome is unconfirmed`
          ), { askDeliveryDeadlineExceeded: true }));
        }, deadlineMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Backoff for the keyed task point reads/writes and the ask delivery loop. Short (these are
// interactive verbs) and env-overridable; the test suite sets it to 0 for instant runs.
function taskPointRetryBackoffMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SERAI_TASK_POINT_RETRY_BACKOFF_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 200;
}

function taskPointRetryOptions(
  flags: Record<string, unknown>,
  extra: Partial<TransientPointRetryOptions> = {}
): TransientPointRetryOptions {
  return {
    attempts: flags.noRetry === true ? 1 : TASK_POINT_RETRY_ATTEMPTS,
    baseMs: taskPointRetryBackoffMs(),
    ...extra
  };
}

type DialoguePointInput = {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  taskId?: string;
  messageId?: string;
  kind: "ask" | "answer" | "advise" | "ack";
  idempotencyKey?: string;
};

async function primeDialogueWrite(
  store: HubStore,
  flags: Record<string, unknown>,
  input: DialoguePointInput,
  outerRetry = false
): Promise<void> {
  const pointStore = store as HubStore & {
    loadDelegationDialoguePoint?: (input: DialoguePointInput) => Promise<PointOpResult<unknown>>;
  };
  if (!pointStore.loadDelegationDialoguePoint) return;
  const point = await retryTransientPoint(
    () => pointStore.loadDelegationDialoguePoint!(input),
    taskPointRetryOptions(flags, outerRetry ? { attempts: 1 } : {})
  );
  if (point.state === "unavailable") {
    if (point.retryable === false) {
      throw Object.assign(new Error(point.failure ?? "delegation dialogue point read failed"), {
        transient: false,
        retryDisposition: "exhausted" as const
      });
    }
    throw new StoreTemporarilyUnavailableError(point.failure ?? "delegation dialogue point read unavailable");
  }
  if (point.state === "absent") {
    throw Object.assign(new Error("Delegation not found in scope."), {
      code: "delegation_not_found",
      ...(input.messageId ? { messageId: input.messageId } : { taskId: input.taskId })
    });
  }
}

// Authoritative keyed task lookup for the snapshot-based read verbs (task brief/messages,
// lane status). Retries through the transient class so a degraded hydration is never mistaken
// for absence: `found` returns the task (and primes it into the live snapshot for the render),
// `absent` returns undefined (a GENUINE scope miss — the caller reports not-found), and an
// exhausted transient throws the honest retryable "store temporarily unavailable" error rather
// than a false "not found in scope" (5eac01df: `task brief` returned not-found while the same
// task's keyed `task-status` succeeded in the same minute).
async function resolveTaskForRead(
  store: HubStore,
  flags: Record<string, unknown>,
  input: { workspaceId: UUID; projectId?: UUID; taskId: string }
): Promise<WorkflowTask | undefined> {
  const result = await retryTransientPoint(
    () => store.readWorkflowTaskPoint({ workspaceId: input.workspaceId, projectId: input.projectId, taskId: input.taskId }),
    taskPointRetryOptions(flags)
  );
  if (result.state === "found") return result.value?.task;
  if (result.state === "absent") return undefined;
  throw new StoreTemporarilyUnavailableError(result.failure ?? `workflow task ${input.taskId}`);
}

async function resolveDelegationTaskForRead(
  store: HubStore,
  flags: Record<string, unknown>,
  input: { workspaceId: UUID; projectId?: UUID; taskId: string }
): Promise<TaskStatusPointValue> {
  return retryTransient(
    () => readDelegationTaskFromStore(store, input),
    {
      attempts: flags.noRetry === true ? 1 : TASK_POINT_RETRY_ATTEMPTS,
      baseMs: taskPointRetryBackoffMs()
    }
  );
}

/**
 * G195: the DERIVED default idempotency key for `hub task ask`. Stable across processes and
 * re-runs for the same scope, question, choices, default, blocking mode, and TTL, so an exact
 * retry converges on the pending question while an edited decision mints a new one. Text fields
 * are trimmed and the body is whitespace-collapsed so cosmetic re-wrapping still converges.
 */
export function defaultTaskAskIdempotencyKey(input: {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  taskId: string;
  body: string;
  options?: readonly string[];
  proposedDefault?: string;
  blocking?: boolean;
  ttlMinutes?: number;
  decisionRoot?: DecisionRootRef;
}): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([
      input.workspaceId,
      input.projectId ?? "",
      input.actorId ?? "",
      input.taskId,
      input.body.trim().replace(/\s+/g, " "),
      (input.options ?? []).map((option) => option.trim()),
      input.proposedDefault?.trim() ?? "",
      input.blocking === true,
      input.ttlMinutes ?? null,
      ...(input.decisionRoot ? [parseDecisionRootRef(input.decisionRoot)] : [])
    ]))
    .digest("hex")
    .slice(0, 32);
  return `task-ask:${digest}`;
}

function delegationCommandErrorEnvelope(error: unknown): DelegationCommandErrorEnvelope {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const message = error instanceof Error ? error.message : String(error);
  const problems = Array.isArray(value.problems)
    ? value.problems.filter((problem): problem is string => typeof problem === "string")
    : undefined;
  const requiredShape = value.requiredShape && typeof value.requiredShape === "object" && !Array.isArray(value.requiredShape)
    ? value.requiredShape as Record<string, unknown>
    : undefined;
  return {
    error: {
      code: typeof value.code === "string" ? value.code : "command_error",
      message,
      ...(problems ? { problems } : {}),
      ...(requiredShape ? { requiredShape } : {})
    }
  };
}

function runDelegationTerminalCommand<T>(flags: Record<string, unknown>, run: () => T): T | DelegationCommandErrorEnvelope {
  try {
    return run();
  } catch (error) {
    // JSON callers need the complete structured failure on stdout. Returning an
    // error envelope lets the shared CLI output path set exit 1 and serialize it
    // without flattening validator-specific fields. Human callers keep throwing
    // so oclif prints the readable message and preserves its normal non-zero exit.
    if (flags.json === true) return delegationCommandErrorEnvelope(error);
    throw error;
  }
}

function delegationTransientRetryBackoffMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.SERAI_DELEGATION_RETRY_BACKOFF_MS);
  return Number.isFinite(override) && override >= 0 ? Math.floor(override) : DELEGATION_TRANSIENT_RETRY_BACKOFF_MS;
}

// Mirrors core's TRANSIENT_HYDRATION_PATTERN plus the hub-envelope shapes
// (store_hydration_failed, workspace/project "resolve failed"). Under fleet load the same
// saturation surfaces through ALL of these; a retry loop that recognizes only a subset leaks
// the rest and dies armed-looking (fleet-runbook gotcha, live-proven 2026-07-10).
const DELEGATION_TRANSIENT_ERROR_PATTERN =
  /store_hydration_failed|resolve failed|timeout|timed out|\babort|fetch failed|network|socket hang up|econnreset|econnrefused|etimedout|enetunreach|enotfound|temporarily unavailable|service unavailable|\bunavailable\b|too many connections|connection terminated|\b50[234]\b/i;

export function isDelegationTransientRetryError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? String((error as { message: string }).message)
      : error == null ? "" : String(error);
  return message.length > 0 && DELEGATION_TRANSIENT_ERROR_PATTERN.test(message);
}

// A long-lived watch must outlive a saturation burst, not die with it: a failed per-tick
// refresh is a SKIPPED tick (partial refresh keeps last-known-good rows; the next tick
// catches up), never a process death — up to a cap so a genuinely-down hub still surfaces
// honestly instead of watching blind forever (2026-07-10 fleet-load burst: the orchestrator
// watch died on one run_events TimeoutError mid-fleet, exactly when it was most needed).
export const MAX_CONSECUTIVE_WATCH_TICK_FAILURES = 30;

export function shouldSkipWatchTickFailure(
  error: unknown,
  consecutiveFailures: number,
  opts: { noRetry?: boolean; max?: number } = {}
): boolean {
  if (opts.noRetry === true) return false;
  if (consecutiveFailures >= (opts.max ?? MAX_CONSECUTIVE_WATCH_TICK_FAILURES)) return false;
  return isDelegationTransientRetryError(error);
}

export async function withDelegationTransientRetry<T>(
  run: () => Promise<T>,
  input: {
    noRetry?: boolean;
    attempts?: number;
    backoffMs?: number;
    random?: () => number;
    onRetry?: (attempt: number, attempts: number) => void;
  } = {}
): Promise<T> {
  const attempts = input.noRetry ? 1 : input.attempts ?? DELEGATION_TRANSIENT_RETRY_ATTEMPTS;
  const backoffMs = input.backoffMs ?? delegationTransientRetryBackoffMs();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !isDelegationTransientRetryError(error)) throw error;
      const nextAttempt = attempt + 1;
      if (input.onRetry) input.onRetry(nextAttempt, attempts);
      else process.stderr.write(`[transient] retrying (${nextAttempt}/${attempts})…\n`);
      if (backoffMs > 0) {
        const baseDelayMs = backoffMs * attempt;
        // Keep a linear floor, then spread synchronized handlers across one full-jitter increment.
        const jitterMs = Math.floor(Math.max(0, Math.min(0.999_999_999_999_999_9, (input.random ?? Math.random)())) * baseDelayMs);
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs));
      }
    }
  }
  throw new Error("unreachable delegation retry state");
}

export function actorMayReadCliDelegation(
  snapshot: HubDataset,
  input: { workspaceId: string; actorId?: string },
  task: CliDelegationTaskView | undefined
): boolean {
  if (!task) return false;
  if (input.actorId && (input.actorId === task.actorId || input.actorId === task.assignedActorId)) return true;
  const access = resolveActorAccess(snapshot, input.workspaceId || task.workspaceId, input.actorId);
  return access.role === "owner" || access.role === "admin";
}

/**
 * Execution-family facets whose degraded hydration makes an EMPTY delegation read ambiguous.
 * Mirrors core's `EXECUTION_READ_DEGRADED_FACETS`: when these never arrived, `messages: []` is
 * not evidence of an empty thread, it is evidence of a hydration that did not happen.
 */
const CLI_DELEGATION_READ_DEGRADED_FACETS = ["execution", "executionControl", "executionEvents"] as const;

export interface CliDelegationReadDegradation {
  facets: string[];
  reason: string;
  retryHint: string;
}

/**
 * SP-8: the honest counterpart to a silent empty list. `hub task messages` answered a degraded
 * hydration with `{ messages: [] }` — indistinguishable from a delegate that genuinely said
 * nothing — which is why the codex-fleet runbook tells operators to collect lane completions
 * from `out.log` instead of from task messages. Surface the degradation in the payload so the
 * caller can tell "nothing to say" apart from "nothing was read".
 */
export function cliDelegationReadDegradation(
  runtimeStore: unknown,
  degradedFacets?: readonly string[],
  options: { readServedByKey?: boolean; coveredByKeyedRead?: readonly string[] } = {}
): CliDelegationReadDegradation | undefined {
  // A read the keyed point read answered did not consult the execution window at all, so a
  // facet that failed to hydrate says nothing about ITS result. Labelling it degraded would be
  // the mirror image of the SP-8 lie: noise where the answer is in fact authoritative.
  if (options.readServedByKey === true) return undefined;
  // SP-8-b: a PARTIAL keyed answer. A task-keyed `task watch` reads its task/delegation/thread
  // by key, so a failed executionControl hydration says nothing about those fields — but the
  // same payload's progress, cursor and liveness fields still come from the run-event window,
  // so a degraded `executionEvents` (or the wide `execution` alias, which contains it) must
  // still be reported. Suppress only what the key actually covered.
  const coveredByKeyedRead = new Set<string>(options.coveredByKeyedRead ?? []);
  const storeDegrade = (runtimeStore as {
    lastHydrationDegrade?: { facets?: readonly string[]; reason?: string };
  } | undefined)?.lastHydrationDegrade;
  const observed = new Set<string>([...(degradedFacets ?? []), ...(storeDegrade?.facets ?? [])]);
  const facets = CLI_DELEGATION_READ_DEGRADED_FACETS
    .filter((facet) => observed.has(facet) && !coveredByKeyedRead.has(facet));
  if (facets.length === 0) return undefined;
  return {
    facets: [...facets],
    reason: storeDegrade?.reason ?? "refresh_degraded",
    retryHint: "Delegation state did not hydrate; this list may be incomplete. Retry the read, or pass --taskId to take the keyed point read instead of the workspace window."
  };
}

function withCliDelegationReadDegradation<T extends Record<string, unknown>>(
  payload: T,
  degradation: CliDelegationReadDegradation | undefined
): T | (T & { degraded: CliDelegationReadDegradation }) {
  return degradation ? { ...payload, degraded: degradation } : payload;
}

function assertCliDelegationReadAccess(
  snapshot: HubDataset,
  input: { workspaceId: string; actorId?: string },
  task: CliDelegationTaskView | undefined,
  ref: string
): asserts task is CliDelegationTaskView {
  // The ids travel in fields, not the message: the failure envelope classifies the message text,
  // and a caller-chosen id such as `ref-503` must not turn a miss or refusal into an outage.
  if (!task) throw Object.assign(new Error("Workflow task not found in scope."), { code: "workflow_task_not_found", taskId: ref });
  if (actorMayReadCliDelegation(snapshot, input, task)) return;
  throw Object.assign(
    new Error("Actor may not read delegation state for this task: requires the task creator, the assigned delegate, or an owner/admin seat."),
    { code: "workflow_task_forbidden", taskId: ref, actorId: input.actorId ?? null }
  );
}

/**
 * The first positional anywhere after the verb, stepping over flags. positionalAfterVerb reads only
 * the slot right after the verb, so `hub lane done --json "shipped X"` lost its summary and the lane
 * recorded "completed" (GPFW2-FU-L3). Whether a `--name` flag consumed the next token is read from
 * the PARSED flags: a boolean flag parses to a boolean, so it takes no value; any other flag (or one
 * the parse did not keep) is assumed to take one, so a flag's value is never mistaken for the text.
 */
function firstPositionalPastFlags(
  argv: readonly string[],
  command: string,
  flags: Record<string, unknown>
): string | undefined {
  for (let index = verbArgvStart(argv, command); index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token) continue;
    if (token === "--") return argv[index + 1] || undefined;
    if (!token.startsWith("-")) return token;
    if (!token.startsWith("--") || token.includes("=")) continue;
    if (typeof flags[token.slice(2)] !== "boolean") index += 1;
  }
  return undefined;
}

function explicitTaskIdFlagInArgv(argv: readonly string[]): boolean {
  return argv.some((token, index) => {
    if (token.startsWith("--taskId=")) return token.slice("--taskId=".length).trim() !== "";
    return token === "--taskId" && (argv[index + 1]?.trim() ?? "") !== "";
  });
}

/**
 * GPFW2-TASKID-OVERRIDE: the task a task verb acts on. normalizeRuntimeFlags folds the lane's
 * ambient SERAI_TASK_ID into flags.taskId, so the old `flags.taskId ? flags.taskId : <explicit>`
 * let the AMBIENT id beat an explicit positional or --resourceId inside every lane: a lane that
 * noted on, or completed, another task silently wrote to its own. Explicit inputs now win, in the
 * order they always had among themselves (--taskId, then the positional when the verb takes one,
 * then --resourceId); the ambient id is only the fallback. An explicit --taskId is read from the
 * raw argv, because the normalized flag cannot tell it from the ambient fold; a flags.taskId that
 * differs from the ambient id can only have come from the caller, so it counts as explicit too.
 * The lane:* verbs deliberately stay on the ambient id (laneTaskIdFromFlagsOrEnv).
 */
function targetTaskId(input: {
  argv: readonly string[];
  command: string;
  flags: Record<string, unknown>;
  positional: boolean;
}): string | undefined {
  const { argv, command, flags } = input;
  const flagged = flags.taskId ? String(flags.taskId) : undefined;
  const resolvedAmbient = resolveRuntimeCorrelationId(undefined, process.env.SERAI_TASK_ID);
  const ambient = resolvedAmbient ? String(resolvedAmbient) : undefined;
  const explicitFlag = flagged !== undefined && (explicitTaskIdFlagInArgv(argv) || flagged !== ambient) ? flagged : undefined;
  const target = explicitFlag
    ?? (input.positional ? positionalAfterVerb(argv, command) : undefined)
    ?? (flags.resourceId ? String(flags.resourceId) : undefined);
  if (target === undefined) return flagged;
  if (ambient !== undefined && target !== ambient && flags.json !== true) {
    process.stderr.write(`note: ${command} targets task ${target} (explicit), not the ambient SERAI_TASK_ID ${ambient}.\n`);
  }
  return target;
}

export interface DelegationCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: string[];
  flushRuntimeStore: () => Promise<void>;
  /**
   * SP-8-b: the optional second argument narrows the facets ONE poll tick refreshes. A caller
   * whose tick authority is a keyed point read passes it; everyone else keeps the default
   * `execution` diet by omitting it.
   */
  refreshRuntimeStoreForPoll: (
    input: SupabaseRefreshInput,
    options?: { sections?: HubStoreHydrationFacetName[] }
  ) => Promise<void>;
  degradedFacets?: readonly string[];
}

// A brief render is a bounded read. Past this ceiling the wait stops being a timeout at all: Node
// clamps a timer delay above 2^31-1 ms to 1 ms, so an absurd value would fire at once.
const TASK_BRIEF_TIMEOUT_MAX_MS = 600_000;

function resolveTaskBriefTimeoutMs(flagValue: unknown, envValue: string | undefined): number {
  const source = flagValue !== undefined ? "--briefTimeoutMs" : "SERAI_TASK_BRIEF_TIMEOUT_MS";
  const timeoutMs = flagValue !== undefined ? Number(flagValue) : Number(envValue ?? 60_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`task brief ${source} must be a positive number of milliseconds.`);
  }
  if (timeoutMs > TASK_BRIEF_TIMEOUT_MAX_MS) {
    throw new Error(`task brief ${source} must be at most ${TASK_BRIEF_TIMEOUT_MAX_MS} milliseconds.`);
  }
  return timeoutMs;
}

/** Local capacity inspection does not select, open, authenticate or hydrate a hub store. */
export function inspectLocalFleetCapacity(flags: Record<string, unknown>): unknown {
    const manifestPath = boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST);
    const manifest = readOptionalFleetManifest(manifestPath);
    const requestedLanes = manifest?.lanes.length ?? (flags.limit !== undefined ? Number(flags.limit) : 1);
    const resourceOverride = flags.input ? parseMaybeJson(String(flags.input)) : undefined;
    const resources = mergeFleetSystemResources(collectFleetSystemResources(), resourceOverride);
    const budget = buildFleetPlan({
      lanes: Array.from({ length: requestedLanes }, (_, index) => ({
        instructions: `lane ${index}`,
        laneClaims: [],
        laneRole: "explorer"
      })),
      profile: flags.profile ? String(flags.profile) : manifest?.profile,
      resources,
      maxConcurrentOverride: flags.maxConcurrent !== undefined ? Number(flags.maxConcurrent) : undefined,
      manifestPath
    }).resourceBudget;
    return { manifestPath, resourceBudget: budget, ok: !budget.blocked, ...(manifest ? { ownerLease: fleetOwnerClaimStatus(manifest) } : {}) };
}

export async function handleDelegationCommand(input: DelegationCommandInput): Promise<unknown> {
  const {
    command,
    flags,
    runtimeStore,
    workspaceId,
    projectId,
    actorId,
    argv,
    flushRuntimeStore,
    refreshRuntimeStoreForPoll,
    degradedFacets
  } = input;
  const taskTextBody = (primary: unknown): string | undefined => {
    if (primary !== undefined && primary !== null && String(primary).trim()) return String(primary);
    if (flags.content !== undefined && flags.content !== null && String(flags.content).trim()) return String(flags.content);
    return undefined;
  };
  const taskCompletePayload = (): { safeResult?: Record<string, unknown>; fallbackReason?: string } => {
    const raw = flags.input ?? flags.result ?? flags.content;
    let payload: { safeResult?: Record<string, unknown>; fallbackReason?: string } = {};
    if (raw !== undefined && raw !== null && String(raw).trim()) {
      const flagName = flags.input !== undefined ? "--input" : flags.result !== undefined ? "--result" : "--content";
      try {
        payload = { safeResult: parseRecordPayload(raw, flagName) };
      } catch (error) {
        if (flags.input !== undefined || flags.content !== undefined) throw error;
        payload = { fallbackReason: String(raw) };
      }
    }
    if (flags.diagnostics === undefined) return payload;
    let parsedDiagnostics: unknown;
    try {
      parsedDiagnostics = typeof flags.diagnostics === "string"
        ? JSON.parse(flags.diagnostics)
        : flags.diagnostics;
    } catch {
      throw new Error(`--diagnostics must be a JSON array. Example: --diagnostics '${TASK_COMPLETE_DIAGNOSTICS_EXAMPLE}'.`);
    }
    if (!Array.isArray(parsedDiagnostics)) {
      throw new Error(`--diagnostics must be a JSON array. Example: --diagnostics '${TASK_COMPLETE_DIAGNOSTICS_EXAMPLE}'.`);
    }
    return {
      ...payload,
      safeResult: { diagnostics: parsedDiagnostics, ...(payload.safeResult ?? {}) }
    };
  };

  if (command === "delegate") {
    const instructions = flags.content ? String(flags.content) : flags.task ? String(flags.task) : flags.summary ? String(flags.summary) : "";
    if (!instructions) throw new Error("delegate requires --content, --task, or --summary.");
    const delegateSurface = assertSurface(String(flags.surface));
    assertStrictStoredEnvelope(flags.strict, [{
      instructions,
      source: flags.source ? String(flags.source) : flags.resourceId ? String(flags.resourceId) : undefined,
      context: parseRecordPayload(flags.input, "--input")
    }]);
    const delegated = await withDelegationTransientRetry(() => delegateTaskViaStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      instructions,
      source: flags.source ? String(flags.source) : flags.resourceId ? String(flags.resourceId) : undefined,
      runId: flags.runId ? String(flags.runId) : undefined,
      assignedActorId: flags.assignedActor ? String(flags.assignedActor) : flags.targetActor ? String(flags.targetActor) : undefined,
      assignedSurface: flags.assignedSurface ? assertSurface(String(flags.assignedSurface)) : flags.targetSurface ? assertSurface(String(flags.targetSurface)) : undefined,
      providerAdapter: flags.providerAdapter ? String(flags.providerAdapter) : undefined,
      laneRole: flags.laneRole ? String(flags.laneRole) : undefined,
      fleetCategory: flags.fleetCategory ? String(flags.fleetCategory) : undefined,
      targetToolName: flags.targetToolName ? String(flags.targetToolName) : flags.tool ? String(flags.tool) : undefined,
      targetRecipeId: flags.targetRecipe ? String(flags.targetRecipe) : undefined,
      targetWorkflowId: flags.targetWorkflow ? String(flags.targetWorkflow) : undefined,
      context: parseRecordPayload(flags.input, "--input"),
      sourceReceiptIds: parseCsv(flags.sourceReceipt) ?? [],
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      approvalReason: flags.reason ? String(flags.reason) : undefined,
      laneClaims: parseCsv(flags.laneClaims),
      dependsOn: parseCsv(flags.dependsOn),
      metadata: parseMetadata(flags.metadata)
    }), { noRetry: flags.noRetry === true });
    // Read from the task the store returned, so an idempotent replay reports the same cuts.
    const truncation = storedTruncationReport(delegated.task, "safeInput");
    if (truncation?.safeInput && flags.json !== true) {
      process.stderr.write(`${storedInputTruncationNote(truncation.safeInput)}\n`);
    }
    return {
      ...delegated,
      ...delegationLaunchDisclosure({ tasks: [delegated.task], surface: delegateSurface }),
      ...(truncation && flags.json === true ? { truncation } : {})
    };
  }

  if (command === "delegate-batch") {
    if (!flags.file) throw new Error("delegate-batch requires --file <lanes.json>.");
    const raw = readBoundProjectFile(String(flags.file), "--file", flags);
    const parsed = parseMaybeJson(raw);
    if (!Array.isArray(parsed)) throw new Error("delegate-batch --file must contain a JSON array.");
    const items = parsed.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`delegate-batch item ${index} must be an object.`);
      }
      const record = item as Record<string, unknown>;
      const content = typeof record.content === "string"
        ? record.content
        : typeof record.instructions === "string"
          ? record.instructions
          : "";
      if (!content.trim()) throw new Error(`delegate-batch item ${index} requires content.`);
      const laneClaims = Array.isArray(record.laneClaims)
        ? record.laneClaims.map((claim) => String(claim))
        : typeof record.laneClaims === "string"
          ? String(record.laneClaims).split(",").map((claim) => claim.trim()).filter(Boolean)
          : undefined;
      if (record.dependsOn !== undefined && (!Array.isArray(record.dependsOn)
        || !record.dependsOn.every((id) => typeof id === "string" && id.trim()))) {
        throw new Error(`delegate-batch item ${index} dependsOn must be an array of non-empty task ids.`);
      }
      return {
        instructions: content,
        assignedActorId: typeof record.assignedActor === "string"
          ? record.assignedActor
          : typeof record.assignedActorId === "string"
            ? record.assignedActorId
            : undefined,
        assignedSurface: typeof record.assignedSurface === "string" ? assertSurface(record.assignedSurface) : undefined,
        providerAdapter: typeof record.providerAdapter === "string" ? record.providerAdapter : undefined,
        laneRole: typeof record.laneRole === "string"
          ? record.laneRole
          : typeof record.fleetRole === "string"
            ? record.fleetRole
            : typeof record.role === "string"
              ? record.role
              : flags.laneRole ? String(flags.laneRole) : undefined,
        fleetCategory: typeof record.fleetCategory === "string"
          ? record.fleetCategory
          : typeof record.category === "string"
            ? record.category
            : flags.fleetCategory ? String(flags.fleetCategory) : undefined,
        laneClaims,
        dependsOn: record.dependsOn as string[] | undefined,
        metadata: record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
          ? record.metadata as Record<string, unknown>
          : undefined,
        context: record.context && typeof record.context === "object" && !Array.isArray(record.context)
          ? record.context as Record<string, unknown>
          : undefined
      };
    });
    const batchSurface = assertSurface(String(flags.surface));
    assertStrictStoredEnvelope(flags.strict, items.map((item) => ({
      instructions: item.instructions,
      context: item.context
    })));
    const batch = await delegateBatchViaStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      surface: batchSurface,
      runId: flags.runId ? String(flags.runId) : undefined,
      contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
      fanOutGroupId: flags.fanOutGroupId ? String(flags.fanOutGroupId) : undefined,
      joinPolicy: flags.joinPolicy ? String(flags.joinPolicy) as JoinPolicy : undefined,
      requireFleetVerification: flags.requireFleetVerification === true,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      metadata: parseMetadata(flags.metadata),
      items
    });
    const batchTruncation = storedBatchTruncationReport(batch.items.map((item) => item.task));
    if (batchTruncation && flags.json !== true) {
      process.stderr.write(`${storedBatchInputTruncationNote(batchTruncation)}\n`);
    }
    return {
      ...batch,
      ...delegationLaunchDisclosure({
        tasks: batch.items.map((item) => item.task),
        surface: batchSurface
      }),
      ...(batchTruncation && flags.json === true ? { truncation: batchTruncation } : {})
    };
  }

  if (command === "fleet:plan") {
    if (!flags.file) throw new Error("fleet plan requires --file <lanes.json>.");
    const raw = readBoundProjectFile(String(flags.file), "--file", flags);
    const parsed = parseMaybeJson(raw);
    const lanes = parseFleetSupervisorLanes(parsed, {
      laneRole: flags.laneRole ? String(flags.laneRole) : undefined,
      fleetCategory: flags.fleetCategory ? String(flags.fleetCategory) : undefined
    });
    const resourceOverride = flags.input ? parseMaybeJson(String(flags.input)) : undefined;
    const resources = mergeFleetSystemResources(collectFleetSystemResources(), resourceOverride);
    const manifestPath = boundProjectFlagPath(flags, "manifest")
      ?? defaultFleetManifestPath({
        cacheDir: resolveSeraiCacheDir(boundProjectRoot(flags)),
        now: new Date().toISOString()
      });
    // One root for both sides: lanes are READ against the bound project root (G134), so the
    // base commit and worktree preflight (G200) must resolve against that same root.
    const repoRoot = boundProjectRoot(flags);
    const baseCommit = flags.baseCommit
      ? resolveFleetBaseCommit(repoRoot, String(flags.baseCommit))
      : tryResolveFleetBaseCommit(repoRoot);
    const plan = buildFleetPlan({
      lanes,
      profile: flags.profile ? String(flags.profile) : undefined,
      resources,
      maxConcurrentOverride: flags.maxConcurrent !== undefined ? Number(flags.maxConcurrent) : undefined,
      manifestPath,
      // G200: preflight every repo-relative path the lane briefs name against this tree.
      repoRoot,
      baseCommit
    });
    const localPlan = buildFleetLocalPlan({
      lanes,
      manifestPath,
      fleetDir: boundProjectFlagPath(flags, "fleetDir"),
      baseCommit,
      spawnTemplate: flags.spawnTemplate ? String(flags.spawnTemplate) : undefined,
      staggerMs: flags.staggerMs !== undefined ? Number(flags.staggerMs) : plan.resourceBudget.launchStaggerMs,
      model: flags.model ? String(flags.model) : undefined,
      tier: flags.reasoning ? String(flags.reasoning) : flags.tier ? String(flags.tier) : undefined,
      validateRunTier: Boolean(flags.reasoning),
      consumer: flags.consumer ? String(flags.consumer) : undefined,
      repoRoot,
      styleContractMode: parseFleetStyleContractMode(flags.styleContract, "fleet")
    });
    const planSessionId = flags.session ? String(flags.session) : process.env.SERAI_SESSION_ID;
    // G138: an unbound plan silently becomes closeoutMode=sessionless. Say so in the plan.
    plan.warnings.push(...fleetSessionBindingWarnings({ sessionId: planSessionId }));
    const manifest = buildFleetManifest({
      workspaceId,
      projectId,
      actorId,
      surface: String(flags.surface),
      sessionId: planSessionId,
      plan,
      lanes,
      manifestPath,
      repoRoot,
      localPlan
    });
    return { ...plan, localPlan, manifest };
  }

  if (command === "fleet:launch") {
    if (flags.only) {
      const manifestPath = boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST);
      let manifest = readOptionalFleetManifest(manifestPath);
      if (!manifest || !manifestPath) throw new Error("fleet launch --only requires --manifest or SERAI_FLEET_MANIFEST.");
      // DB31-9: re-arming a lane of a fleet that already nests inside another fleet's worktree
      // keeps feeding a tree the parent's teardown will delete.
      assertFleetLaunchNotNested({ manifestPath, override: flags.yes === true });
      const laneId = String(flags.only);
      if (!manifest.lanes.some((lane) => lane.laneId === laneId)) throw new CliInputError(`fleet manifest has no lane ${laneId}.`, "INVALID_TOOL_INPUT");
      // FLEET-LAUNCH-0907-B: --spawnTemplate is a plan-time input. This branch re-arms a lane
      // from the manifest's recorded spawnCommand and never re-renders it, so accepting the
      // flag here reported spawned:true while launching the original command. Refuse loudly
      // rather than let the operator believe an override took effect.
      if (flags.spawnTemplate) {
        throw new Error(
          `fleet launch --only ${laneId} cannot apply --spawnTemplate: a lane's spawn command is rendered at plan time and the re-arm path spawns the command recorded in the manifest. `
          + `Re-plan the fleet with --spawnTemplate, or edit lane ${laneId}'s spawnCommand in ${manifestPath}.`
        );
      }
      if (flags.spawn) {
        const conductorPidPath = conductorPathsForManifest(manifestPath).pidPath;
        if (isDaemonLive(conductorPidPath)) {
          let conductorPid = "unknown";
          try {
            const parsed = JSON.parse(readFileSync(conductorPidPath, "utf8")) as { pid?: unknown };
            if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) conductorPid = String(parsed.pid);
          } catch {
            // isDaemonLive already verified ownership; the PID is diagnostic only.
          }
          throw new Error(
            `conductor ${conductorPid} owns spawning for this fleet; it will spawn lane ${laneId} on its wave schedule — use hub fleet halt + resume to change pacing.`
          );
        }
      }
      if (flags.provision) {
        // Provisioning (worktree add, installs, native preflight) can outlast the conductor's
        // bounded wait for the manifest mutation lock, so it runs on this copy OUTSIDE the lock,
        // as the conductor's own re-provision does. Only the provisioned lane's runtime is then
        // patched into a manifest re-read under the lock: a concurrent conductor update survives,
        // and a lane removed meanwhile is not resurrected by a stale whole-manifest write.
        provisionFleetLanes(manifest, { onlyLaneId: laneId });
        const nodeRuntime = manifest.lanes.find((lane) => lane.laneId === laneId)?.nodeRuntime;
        manifest = mutateFleetManifest(manifestPath, (current) => {
          if (!current.lanes.some((lane) => lane.laneId === laneId)) {
            throw new CliInputError(`fleet manifest has no lane ${laneId}.`, "INVALID_TOOL_INPUT");
          }
          return {
            ...current,
            lanes: current.lanes.map((lane) => lane.laneId === laneId ? { ...lane, nodeRuntime } : lane)
          };
        });
      }
      // The policy attestation is recorded inside the spawn's own manifest mutation lock. Writing
      // the copy read above back first was an unlocked whole-manifest write: it could clobber an
      // update made since that read, and it persisted even when the locked spawn was refused.
      const updated = flags.spawn
        ? spawnFleetLanesInManifest(manifestPath, {
            onlyLaneId: laneId,
            operatorAttestation: fleetLaunchPolicy(flags).operatorAttestation
          })
        : manifest;
      const selectedLane = updated.lanes.find((lane) => lane.laneId === laneId);
      const spawnSummary = summarizeFleetSpawn(updated, laneId);
      return {
        manifestPath,
        laneId,
        spawned: Boolean(flags.spawn && spawnSummary.spawned),
        provisioned: Boolean(flags.provision),
        lane: selectedLane,
        spawnFailures: spawnSummary.failures
      };
    }
    if (!flags.file) throw new Error("fleet launch requires --file <lanes.json>.");
    const raw = readBoundProjectFile(String(flags.file), "--file", flags);
    const parsed = parseMaybeJson(raw);
    const lanes = parseFleetSupervisorLanes(parsed, {
      laneRole: flags.laneRole ? String(flags.laneRole) : undefined,
      fleetCategory: flags.fleetCategory ? String(flags.fleetCategory) : undefined
    });
    const resourceOverride = flags.input ? parseMaybeJson(String(flags.input)) : undefined;
    const resources = mergeFleetSystemResources(collectFleetSystemResources(), resourceOverride);
    // The manifest is reserved (and, by default, named) after its fan-out group BEFORE delegation,
    // but an idempotent replay always rejoins the group stored with the key. Resolve that group
    // first: minting a fresh one per attempt made every lost-response retry reserve under a group
    // the hub then refused to hand back.
    const idempotencyKey = flags.idempotencyKey ? String(flags.idempotencyKey) : undefined;
    const requestedGroupId = flags.fanOutGroupId ? String(flags.fanOutGroupId) : undefined;
    const replayedGroupId = await resolveDelegateBatchReplayFanOutGroupId(runtimeStore, {
      workspaceId, projectId, actorId, idempotencyKey
    });
    if (replayedGroupId && requestedGroupId && replayedGroupId !== requestedGroupId) {
      throw new Error(
        `fleet launch refused a different fan-out group: --idempotencyKey already replays ${replayedGroupId}, not the ` +
        `requested --fanOutGroupId ${requestedGroupId}. Omit --fanOutGroupId to replay it, or use a new key.`
      );
    }
    const reservedGroupId = replayedGroupId ?? requestedGroupId ?? randomUUID();
    const initialManifestPath = boundProjectFlagPath(flags, "manifest")
      ?? defaultFleetManifestPath({
        cacheDir: resolveSeraiCacheDir(boundProjectRoot(flags)),
        fanOutGroupId: reservedGroupId,
        now: new Date().toISOString()
      });
    // DB31-9, before any provisioning or spawn: an integrator lane once launched a child fleet
    // from inside its own worktree, so the child's manifest, worktrees and logs were written into
    // the parent lane and died with it. Both state paths are classified because they are decided
    // independently: `--fleetDir` is what `buildFleetLocalPlan` below uses for the lane worktrees
    // and only falls back to `<dirname(manifest)>/worktrees` when it is absent.
    assertFleetLaunchNotNested({
      manifestPath: initialManifestPath,
      fleetDir: boundProjectFlagPath(flags, "fleetDir"),
      override: flags.yes === true
    });
    // Same single-root rule as fleet:plan above (G134 read root == G200 preflight root).
    const repoRoot = boundProjectRoot(flags);
    const baseCommit = flags.baseCommit
      ? resolveFleetBaseCommit(repoRoot, String(flags.baseCommit))
      : tryResolveFleetBaseCommit(repoRoot);
    const plan = buildFleetPlan({
      lanes,
      profile: flags.profile ? String(flags.profile) : undefined,
      resources,
      maxConcurrentOverride: flags.maxConcurrent !== undefined ? Number(flags.maxConcurrent) : undefined,
      manifestPath: initialManifestPath,
      // G200: preflight every repo-relative path the lane briefs name against this tree.
      repoRoot,
      baseCommit
    });
    const initialLocalPlan = buildFleetLocalPlan({
      lanes,
      manifestPath: initialManifestPath,
      fleetDir: boundProjectFlagPath(flags, "fleetDir"),
      baseCommit,
      spawnTemplate: flags.spawnTemplate ? String(flags.spawnTemplate) : undefined,
      staggerMs: flags.staggerMs !== undefined ? Number(flags.staggerMs) : plan.resourceBudget.launchStaggerMs,
      model: flags.model ? String(flags.model) : undefined,
      tier: flags.reasoning ? String(flags.reasoning) : flags.tier ? String(flags.tier) : undefined,
      validateRunTier: Boolean(flags.reasoning),
      consumer: flags.consumer ? String(flags.consumer) : undefined,
      repoRoot,
      styleContractMode: parseFleetStyleContractMode(flags.styleContract, "fleet")
    });
    if (plan.resourceBudget.blocked) {
      throw new Error(`fleet launch blocked by resource governor: ${plan.warnings.join(" ")}`);
    }
    const launchSessionId = flags.session ? String(flags.session) : process.env.SERAI_SESSION_ID;
    plan.warnings.push(...fleetSessionBindingWarnings({ sessionId: launchSessionId }));
    const reservationDirExisted = existsSync(dirname(resolve(initialManifestPath)));
    const reservation = createFleetManifest(initialManifestPath, buildFleetManifest({
      workspaceId, projectId, actorId, surface: String(flags.surface),
      sessionId: launchSessionId, plan, lanes, manifestPath: initialManifestPath,
      delegated: { fanOutGroupId: reservedGroupId }, repoRoot, localPlan: initialLocalPlan
    }));
    // Everything between the create-only reservation and its finalization either finalizes it
    // or releases it: a failure here (a transient delegation error, a refused replay) must leave
    // the destination free for the retry the error invites, not wedged behind "already exists".
    let delegated: Awaited<ReturnType<typeof delegateBatchViaStore>>;
    let localPlan: ReturnType<typeof buildFleetLocalPlan>;
    let finalized: ReturnType<typeof finalizeReservedFleetManifest>;
    const manifestPath = initialManifestPath;
    try {
      delegated = await delegateBatchViaStore(runtimeStore, {
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        runId: flags.runId ? String(flags.runId) : undefined,
        contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
        fanOutGroupId: reservedGroupId,
        idempotencyKey,
        metadata: {
          ...parseMetadata(flags.metadata),
          fleetSupervisor: {
            profile: plan.profile,
            resourceBudget: plan.resourceBudget,
            manifestPath: initialManifestPath
          }
        },
        items: lanes.map((lane, index) => ({
          instructions: lane.instructions,
          assignedActorId: lane.assignedActorId,
          assignedSurface: initialLocalPlan.lanes[index]?.assignedSurface
            ? assertSurface(initialLocalPlan.lanes[index]!.assignedSurface!)
            : lane.assignedSurface
              ? assertSurface(lane.assignedSurface)
              : undefined,
          providerAdapter: initialLocalPlan.lanes[index]?.providerAdapter ?? lane.providerAdapter,
          laneRole: lane.laneRole,
          fleetCategory: lane.fleetCategory,
          laneClaims: lane.laneClaims,
          metadata: {
            ...lane.metadata,
            fleetSupervisor: {
              profile: plan.profile,
              manifestPath: initialManifestPath
            }
          },
          context: lane.context
        }))
      });
      if (delegated.fanOutGroupId !== reservedGroupId) {
        throw new Error(
          `fleet launch refused delegation replay for a different fan-out group: the hub replayed ${delegated.fanOutGroupId}, ` +
          `not the reserved ${reservedGroupId}. The reservation was released; retrying with the same --idempotencyKey rejoins the replayed group.`
        );
      }
      localPlan = buildFleetLocalPlan({
        lanes,
        manifestPath,
        fleetDir: boundProjectFlagPath(flags, "fleetDir"),
        baseCommit: initialLocalPlan.baseCommit,
        // Round-tripping initialLocalPlan.spawnTemplate would promote the resolved
        // fleet default into a custom template and suppress per-lane adapter
        // templates (a Claude lane would spawn through the Codex command).
        spawnTemplate: flags.spawnTemplate ? String(flags.spawnTemplate) : undefined,
        staggerMs: initialLocalPlan.staggerMs,
        model: flags.model ? String(flags.model) : undefined,
        tier: flags.reasoning ? String(flags.reasoning) : flags.tier ? String(flags.tier) : undefined,
        validateRunTier: Boolean(flags.reasoning),
        consumer: flags.consumer ? String(flags.consumer) : undefined,
        repoRoot,
        styleContractMode: parseFleetStyleContractMode(flags.styleContract, "fleet"),
        delegatedTasks: delegated.items
      });
      const manifest = buildFleetManifest({
        workspaceId,
        projectId,
        actorId,
        surface: String(flags.surface),
        sessionId: launchSessionId,
        plan: { ...plan, manifestPath },
        lanes,
        manifestPath,
        delegated,
        repoRoot,
        localPlan
      });
      finalized = finalizeReservedFleetManifest(manifestPath, reservation, manifest);
    } catch (error) {
      try {
        releaseFleetManifestReservation(manifestPath, reservation, { removeEmptyParent: !reservationDirExisted });
      } catch {
        // Best effort: a reservation that cannot be released stays visible as "already exists";
        // the original failure (and its retryability) is what the caller must see.
      }
      throw error;
    }
    let launchManifest = finalized;
    if (flags.provision) {
      const provisioned = structuredClone(finalized);
      provisionFleetLanes(provisioned);
      launchManifest = finalizeReservedFleetManifest(manifestPath, finalized, provisioned);
    }
    const launchedManifest = flags.spawn
      ? spawnFleetLanesInManifest(manifestPath, {
        operatorAttestation: fleetLaunchPolicy(flags).operatorAttestation
      })
      : launchManifest;
    const spawnSummary = summarizeFleetSpawn(launchedManifest);
    const launchEnvelope = {
      manifestPath,
      provisioned: Boolean(flags.provision),
      spawned: Boolean(flags.spawn && spawnSummary.spawned),
      spawnFailures: spawnSummary.failures
    };
    if (flags.full === true || flags.verbose === true) {
      return {
        ...launchEnvelope,
        plan: { ...plan, manifestPath },
        localPlan,
        manifest: launchedManifest,
        delegation: delegated
      };
    }
    // G136: the full manifest carries every lane's rendered prompt and spawnCommand,
    // and `delegation` the whole batch, so the default single-line JSON ran to
    // kilobytes per lane and buried whether provisioning actually happened. The
    // prompts already live in the manifest file on disk; return the decision-shaped
    // summary and keep the payload behind --full/--verbose.
    return {
      ...launchEnvelope,
      laneCount: launchedManifest.lanes.length,
      spawnedCount: launchedManifest.lanes.filter((lane) => lane.status === "spawned").length,
      lanes: launchedManifest.lanes.map((lane) => ({
        laneId: lane.laneId,
        taskId: lane.taskId,
        status: lane.status,
        ...(lane.failure ? { failure: lane.failure } : {})
      })),
      fanOutGroupId: delegated.fanOutGroupId,
      parentRunId: delegated.parentRun?.id,
      warnings: plan.warnings,
      nextAction: `hub fleet run --manifest ${shellQuote(manifestPath)} --json`,
      fullWith: "--full"
    };
  }

  if (["fleet:claim", "fleet:renew", "fleet:release"].includes(command)) {
    const manifestPath = boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST);
    if (!manifestPath) throw new Error("fleet ownership requires --manifest or SERAI_FLEET_MANIFEST");
    const sessionId = flags.session !== undefined ? String(flags.session) : process.env.SERAI_SESSION_ID ?? "";
    const generation = flags.claimGeneration !== undefined ? String(flags.claimGeneration) : "";
    let updated;
    if (command === "fleet:claim") {
      const payload = parseRecordPayload(flags.input, "--input");
      updated = claimFleetOwner(manifestPath, {
        sessionId,
        ttlMinutes: flags.ttlMinutes === undefined ? Number.NaN : Number(flags.ttlMinutes),
        worktrees: payload?.worktrees as FleetOwnerWorktree[],
        observedGeneration: generation || undefined
      });
    } else {
      updated = (command === "fleet:renew" ? renewFleetOwner : releaseFleetOwner)(manifestPath, { sessionId, generation });
    }
    return { manifestPath, ownerLease: fleetOwnerClaimStatus(updated) };
  }

  if (command === "fleet:status") {
    const manifestPath = boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST);
    const manifest = readOptionalFleetManifest(manifestPath);
    if (!manifest) throw new Error("fleet status requires --manifest or SERAI_FLEET_MANIFEST.");
    const checkIns = latestFleetCheckIns(runtimeStore.snapshot().runEvents);
    const staleMinutes = flags.zombieMinutes !== undefined ? Number(flags.zombieMinutes) : undefined;
    if (staleMinutes !== undefined && (!Number.isFinite(staleMinutes) || staleMinutes <= 0)) {
      throw new Error("fleet status --zombieMinutes must be a positive number of minutes.");
    }
    const readSnapshot = runtimeStore.snapshot();
    const lanes = manifest.lanes.map((lane) => {
      const stored = lane.taskId
        ? runtimeStore.readWorkflowTask({ workspaceId, projectId, taskId: lane.taskId })
        : undefined;
      // Same rule as `hub_fleet_lane_status`: a task the actor may not read contributes nothing.
      const task = stored && actorMayReadCliDelegation(readSnapshot, { workspaceId, actorId }, stored) ? stored : undefined;
      const lastHubCheckInAt = lane.taskId ? checkIns.get(lane.taskId) : undefined;
      return {
        ...lane,
        task,
        liveness: classifyFleetLaneLiveness({ lane, lastHubCheckInAt, staleMinutes, taskStatus: task?.status })
      };
    });
    const conductorSnapshot = readConductorAttentionSnapshot(
      conductorPathsForManifest(manifestPath as string).journalPath
    );
    const openAttention = conductorSnapshot.openAttention.slice(0, FLEET_STATUS_OPEN_ATTENTION_LIMIT);
    const conductorWarnings = conductorSnapshot.warnings.slice(0, FLEET_STATUS_WARNING_LIMIT);
    const conductor = conductorSnapshot.state
      ? {
          phase: conductorSnapshot.state.phase,
          mode: conductorSnapshot.state.mode,
          programPhase: conductorSnapshot.state.programPhase,
          gates: Object.values(conductorSnapshot.state.lanes).flatMap((lane) =>
            lane.gate ? [{ laneId: lane.laneId, ...lane.gate }] : []
          ),
          openAttention,
          openAttentionOmitted: Math.max(0, conductorSnapshot.openAttention.length - openAttention.length),
          warnings: conductorWarnings,
          warningsOmitted: Math.max(0, conductorSnapshot.warnings.length - conductorWarnings.length)
        }
      : undefined;
    const projectedLanes = lanes.map((lane) => {
      const safeResult = lane.task?.safeResult
        ? buildSafeEnvelope(projectDelegationSafeResult(lane.task.safeResult))
        : undefined;
      return {
        laneId: lane.laneId,
        ...(lane.taskId ? { taskId: lane.taskId } : {}),
        laneStatus: lane.status,
        ...(lane.task?.status ? { taskStatus: lane.task.status } : {}),
        liveness: {
          state: lane.liveness.state,
          dead: lane.liveness.dead,
          pidAlive: lane.liveness.pidAlive,
          ...(lane.liveness.reason ? { reason: lane.liveness.reason } : {}),
          ...(lane.liveness.lastHubCheckInAt ? { lastHubCheckInAt: lane.liveness.lastHubCheckInAt } : {}),
          ...(lane.liveness.conductor
            ? {
                conductor: {
                  pidAlive: lane.liveness.conductor.pidAlive,
                  heartbeatAt: lane.liveness.conductor.heartbeatAt,
                  heartbeatAgeMs: lane.liveness.conductor.heartbeatAgeMs,
                  stale: lane.liveness.conductor.stale,
                  dead: lane.liveness.conductor.dead,
                  reason: lane.liveness.conductor.reason
                }
              }
            : {})
        },
        ...(lane.task?.resultReceiptId ? { resultReceiptId: lane.task.resultReceiptId } : {}),
        ...(safeResult ? { safeResult } : {})
      };
    });
    const conductorLaneSummary = conductorSnapshot.state
      ? countFleetStatuses(Object.values(conductorSnapshot.state.lanes).map((lane) => lane.status))
      : null;
    return {
      manifestPath,
      // `actorId` identifies the machine enrollment and is shared by concurrent local sessions.
      // Keep the session owner explicit so operators do not mistake actor assignment for ownership.
      // The manifest is a file on disk: a blank or non-string id is "no owner", never an owner.
      ownerLease: fleetOwnerClaimStatus(manifest),
      sessionOwner: typeof manifest.sessionId === "string" && manifest.sessionId.trim()
        ? { sessionId: manifest.sessionId.trim(), surface: manifest.surface }
        : null,
      enrollmentActorId: typeof manifest.actorId === "string" && manifest.actorId.trim() ? manifest.actorId.trim() : null,
      phase: conductorSnapshot.state?.phase ?? null,
      laneSummary: conductorLaneSummary,
      statusSummary: {
        total: projectedLanes.length,
        manifest: countFleetStatuses(lanes.map((lane) => lane.status)),
        task: countFleetStatuses(lanes.map((lane) => lane.task?.status)),
        liveness: countFleetStatuses(lanes.map((lane) => lane.liveness.state))
      },
      lanes: projectedLanes,
      questionPacks: buildQuestionPacksForActor(runtimeStore.snapshot(), { workspaceId, projectId, actorId, now: new Date().toISOString(),
        messages: runtimeStore.snapshot().delegationMessages.filter((message) => lanes.some((lane) => lane.taskId === message.taskId)) }),
      openAttention,
      openAttentionOmitted: Math.max(0, conductorSnapshot.openAttention.length - openAttention.length),
      resourceBudget: manifest.resourceBudget,
      conductor: conductor ?? null,
      ...(flags.verbose === true ? { manifest: { ...manifest, lanes } } : {})
    };
  }

  if (command === "fleet:doctor") {
    return inspectLocalFleetCapacity(flags);
  }

  if (command === "lane:env") {
    const manifest = readOptionalFleetManifest(boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST));
    const taskId = flags.taskId ? String(flags.taskId) : process.env.SERAI_TASK_ID;
    const lane = taskId && manifest ? manifest.lanes.find((item) => item.taskId === taskId) : undefined;
    return {
      env: buildLaneEnv({
        workspaceId,
        projectId,
        actorId: lane?.assignedActorId ?? actorId,
        surface: lane?.assignedSurface ?? String(flags.surface),
        taskId,
        runId: lane?.runId ?? (flags.runId ? String(flags.runId) : process.env.SERAI_RUN_ID),
        fanOutGroupId: manifest?.fanOutGroupId ?? (flags.fanOutGroupId ? String(flags.fanOutGroupId) : process.env.SERAI_FANOUT_ID),
        laneRole: lane?.laneRole ?? (flags.laneRole ? String(flags.laneRole) : process.env.SERAI_LANE_ROLE),
        laneClaims: lane?.laneClaims ?? parseCsv(flags.laneClaims),
        manifestPath: boundProjectFlagPath(flags, "manifest", process.env.SERAI_FLEET_MANIFEST)
      })
    };
  }

  if (command === "lane:diagnostics") {
    // G167: assembling a completion contract's diagnostics (touchedFiles + a path-covering
    // scope + evidenceRef per workspace) was fully manual, and read-only diff gates had no
    // scoped runner. Derive touchedFiles from the lane's git diff, group them by owning
    // workspace, optionally run each scoped test command, and emit a ready-to-paste array.
    const trustedWorktreeRoot = resolveTrustedLaneWorktreeRoot(process.cwd());
    return runLaneDiagnostics({
      flags,
      repoRoot: flags.projectRoot ? String(flags.projectRoot) : trustedWorktreeRoot,
      trustedWorktreeRoot,
      runCommand: laneDiagnosticsRunner
    });
  }

  if (command === "lane:status") {
    const taskId = laneTaskIdFromFlagsOrEnv(flags);
    // Snapshot first (cheap), then the authoritative keyed point read on a miss: a degraded
    // executionControl hydrate leaves the snapshot empty, and reporting that emptiness as
    // absence is the 5eac01df false negative. resolveTaskForRead retries transients and throws
    // the honest retryable unavailable error; a point-read `absent` stays genuine not-found.
    const task = runtimeStore.readWorkflowTask({ workspaceId, projectId, taskId })
      ?? await resolveTaskForRead(runtimeStore, flags, { workspaceId, projectId, taskId });
    const snapshot = runtimeStore.snapshot();
    assertCliDelegationReadAccess(snapshot, { workspaceId, actorId }, task, taskId);
    return { task, delegation: snapshot.delegationRecords.find((item) => item.taskId === taskId) };
  }

  if (command === "lane:note") {
    const taskId = laneTaskIdFromFlagsOrEnv(flags);
    const note = flags.note
      ? String(flags.note)
      : flags.content
        ? String(flags.content)
        : flags.summary
          ? String(flags.summary)
          : positionalAfterVerb(argv, command);
    if (!note) throw new Error("lane note requires --note, --content, --summary, or a positional note.");
    return runtimeStore.noteDelegationProgress({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      taskId,
      note,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
    });
  }

  if (command === "lane:artifact") {
    const taskId = laneTaskIdFromFlagsOrEnv(flags);
    const kind = flags.kind ? String(flags.kind) : "discovery";
    const summary = flags.summary ? String(flags.summary) : flags.content ? String(flags.content) : positionalAfterVerb(argv, command);
    if (!summary) throw new Error("lane artifact requires --summary, --content, or a positional summary.");
    return runtimeStore.noteDelegationProgress({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      taskId,
      note: `[artifact:${kind}] ${summary}`,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
    });
  }

  if (command === "lane:done") {
    const taskId = laneTaskIdFromFlagsOrEnv(flags);
    // task-complete (preflight) and the MCP schema both refuse a status outside this set;
    // an unchecked cast here stored e.g. "bogus" as the task's terminal status.
    if (flags.runStatus !== undefined && !(["succeeded", "failed", "blocked"] as readonly string[]).includes(String(flags.runStatus))) {
      throw new CliInputError(`Unknown run status "${String(flags.runStatus)}". Expected one of: succeeded, failed, blocked`);
    }
    const safeResult = flags.input
      ? parseRecordPayload(flags.input, "--input")
      : { summary: flags.summary ? String(flags.summary) : positionalAfterVerb(argv, command) ?? firstPositionalPastFlags(argv, command, flags) ?? "completed" };
    assertStrictStoredEnvelope(flags.strict, [safeResult]);
    // Direct (non-point) completion: on the Supabase backend the ambient projection may not
    // carry this task's delegation messages, so prime them through the keyed read first —
    // otherwise the blocking-questions guard evaluates an empty window (the original B-2
    // no-op class). In-memory/JSONL stores own an authoritative dataset and need no prime.
    const dialoguePrimer = (runtimeStore as {
      primeWorkflowTaskDialogue?: (input: { workspaceId: string; projectId?: string; actorId: string; taskId: string }) => Promise<void>;
    }).primeWorkflowTaskDialogue;
    if (typeof dialoguePrimer === "function") {
      try {
        await dialoguePrimer.call(runtimeStore, { workspaceId, projectId, actorId, taskId });
      } catch (error) {
        if (flags.json === true) return delegationCommandErrorEnvelope(error);
        throw error;
      }
    }
    const completed = runDelegationTerminalCommand(flags, () => runtimeStore.completeWorkflowTask({
      workspaceId,
      projectId,
      actorId,
      taskId,
      claimToken: flags.claimToken ? String(flags.claimToken) : undefined,
      status: flags.runStatus ? String(flags.runStatus) as "succeeded" | "failed" | "blocked" : "succeeded",
      safeResult,
      error: flags.reason ? String(flags.reason) : undefined,
      messagesFacetVerified: typeof dialoguePrimer === "function" ? true : undefined
    }));
    // N1-FU1d: same report as task-complete. Fleet lanes close through this verb, so it is the
    // one that actually stores an over-cap result. A --json error envelope has no task: untouched.
    const truncation = "task" in completed ? storedTruncationReport(completed.task, "safeResult") : undefined;
    if (!truncation?.safeResult) return completed;
    if (flags.json === true) return { ...completed, truncation };
    process.stderr.write(`${storedResultTruncationNote(truncation.safeResult)}\n`);
    return completed;
  }

  if (command === "task-status") {
    const taskId = targetTaskId({ argv, command, flags, positional: false }) ?? "";
    if (!taskId) throw new Error("task-status requires --taskId or --resourceId.");
    const result = await retryTransientPoint(
      () => runtimeStore.readWorkflowTaskPoint({ workspaceId, projectId, taskId }),
      taskPointRetryOptions(flags)
    );
    if (result.state === "found" && result.value) {
      assertCliDelegationReadAccess(runtimeStore.snapshot(), { workspaceId, actorId }, result.value.task, taskId);
    }
    const statusCompact = taskCompactRequest(flags);
    return runTaskPointCommand(flags, taskId, async () => withCompactTaskValue(withTaskRecoveryValue(result, runtimeStore), statusCompact));
  }

  if (command === "task-claim") {
    const taskId = targetTaskId({ argv, command, flags, positional: false }) ?? "";
    if (!taskId) throw new Error("task-claim requires --taskId or --resourceId.");
    // The retry command is guidance, never a gate: an absent/odd --surface must not turn an
    // ambiguous claim into a surface-validation throw, so fall back instead of asserting.
    const claimSurface = flags.surface ? String(flags.surface) : "codex";
    const claimCompact = taskCompactRequest(flags);
    return runTaskPointCommand(flags, taskId, async () => withCompactTaskValue(withTaskRecoveryValue(attachTaskClaimReplayGuidance(
      await retryTransientPoint(() => runtimeStore.claimWorkflowTaskPoint({
        workspaceId,
        projectId,
        actorId,
        taskId,
        leaseSeconds: flags.leaseSeconds !== undefined ? Number(flags.leaseSeconds) : undefined
      }), taskPointRetryOptions(flags, { shouldRetry: retryWriteLoadUnavailable })),
      taskClaimRetryCommand({ workspaceId, projectId, surface: claimSurface, taskId })
    ), runtimeStore), claimCompact));
  }

  if (command === "task-complete") {
    const taskId = targetTaskId({ argv, command, flags, positional: false }) ?? "";
    if (!taskId) throw new Error("task-complete requires --taskId or --resourceId.");
    const result = taskCompletePayload();
    assertStrictStoredEnvelope(flags.strict, [result.safeResult]);
    // A caller key must be caller-SUPPLIED. Unlike `task ask` (whose durable append has no natural
    // dedupe key, hence the mint), the terminal write is already keyed by the task in core, and a
    // minted per-process key would replace that convergence with a fresh key on every attempt.
    const idempotencyKey = flags.idempotencyKey ? String(flags.idempotencyKey) : undefined;
    if (idempotencyKey) declareIdempotencyKey(idempotencyKey);
    return runTaskPointCommand(flags, taskId, async () => {
      const completed = attachTaskCompleteReplayGuidance(
        await retryTransientPoint(() => runtimeStore.completeWorkflowTaskPoint({
          workspaceId,
          projectId,
          actorId,
          taskId,
          idempotencyKey,
          claimToken: flags.claimToken ? String(flags.claimToken) : undefined,
          status: flags.runStatus ? String(flags.runStatus) as "succeeded" | "failed" | "blocked" : "succeeded",
          safeResult: result.safeResult,
          error: flags.reason ? String(flags.reason) : result.fallbackReason
        }), taskPointRetryOptions(flags, { shouldRetry: retryWriteLoadUnavailable })),
        idempotencyKey
      );
      const truncation = completed.state === "found" && completed.value
        ? storedTruncationReport(completed.value.task, "safeResult")
        : undefined;
      if (!truncation?.safeResult) return completed;
      if (flags.json === true) return { ...completed, truncation };
      process.stderr.write(`${storedResultTruncationNote(truncation.safeResult)}\n`);
      return completed;
    });
  }

  if (command === "task-cancel") {
    const taskId = targetTaskId({ argv, command, flags, positional: false }) ?? "";
    if (!taskId) throw new Error("task-cancel requires --taskId or --resourceId.");
    return runDelegationTerminalCommand(flags, () => runtimeStore.cancelWorkflowTask({
      workspaceId,
      projectId,
      actorId,
      taskId,
      claimToken: flags.claimToken ? String(flags.claimToken) : undefined,
      reason: flags.reason ? String(flags.reason) : flags.content ? String(flags.content) : undefined
    }));
  }

  if (command === "task:ask") {
    const taskId = targetTaskId({ argv, command, flags, positional: true });
    const question = taskTextBody(flags.question);
    if (!taskId) throw new Error("task ask requires --taskId.");
    if (!question) throw new Error("task ask requires --question or --content.");
    // A retried ask must not double-post: an idempotency key makes the durable append idempotent
    // across a transient-delivery retry.
    //
    // G195: the default key is DERIVED, not minted. A freshly-minted UUID per process meant a
    // re-run of the same `hub task ask --wait` (the normal move after a TTL lapse or a killed
    // lane) could never match askDelegationQuestion's lookup — it appended a SECOND pending
    // question with a new id and a fresh TTL, and the orchestrator saw the same decision twice.
    // Deriving from the full canonical decision semantics makes only an exact re-run converge;
    // because that message keeps its ORIGINAL expiresAt, the --wait loop below then self-resolves
    // an already-lapsed question to its proposed default instead of posting anew.
    // Pass --idempotencyKey explicitly to force a genuinely NEW question with the same wording.
    const options = parseCsv(flags.options);
    const proposedDefault = flags.defaultAnswer ? String(flags.defaultAnswer) : undefined;
    const blocking = flags.blocking as boolean | undefined;
    const ttlMinutes = flags.ttlMinutes !== undefined ? Number(flags.ttlMinutes) : undefined;
    // Core's refusal names its field (`proposedDefault`); name the CLI flag instead, before any
    // write is primed. A malformed TTL still reaches core's own ttlMinutes error.
    if (ttlMinutes !== undefined && Number.isFinite(ttlMinutes) && ttlMinutes > 0 && proposedDefault === undefined) {
      throw new Error("task ask with --ttlMinutes requires --defaultAnswer (alias --proposedDefault): the asker proceeds with it when the TTL lapses.");
    }
    const idempotencyKey = flags.idempotencyKey
      ? String(flags.idempotencyKey)
      : defaultTaskAskIdempotencyKey({
          workspaceId,
          projectId,
          actorId,
          taskId,
          body: question,
          options,
          proposedDefault,
          blocking,
          ttlMinutes,
          decisionRoot: parseDecisionRootRef(parseMetadata(flags.metadata)?.decisionRoot)
        });
    // Declare it to the durable-write boundary: the key is what makes a failed write safe to
    // replay, and an auto-generated one is worth exactly as much as a caller-supplied one.
    declareIdempotencyKey(idempotencyKey);
    // The question is only real once it is FLUSHED (the orchestrator can only answer a durable
    // question), so deliver inside the retried unit: a transient blip on the flush — or on a
    // pre-delivery hydration read — is re-hydrated and retried, never reported as a lost question
    // (8c76aa4c: `task ask` failed before delivery when receipt hydration aborted, with no retry).
    const asked = await withTaskAskDeliveryDeadline((expired) => retryTransient(async () => {
      if (expired()) throw new Error("task ask delivery deadline already elapsed");
      await primeDialogueWrite(runtimeStore, flags, {
        workspaceId, projectId, actorId, taskId, kind: "ask", idempotencyKey
      }, true);
      if (expired()) throw new Error("task ask delivery deadline already elapsed");
      const posted = runtimeStore.askDelegationQuestion({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        taskId,
        body: question,
        options,
        proposedDefault,
        blocking,
        ttlMinutes,
        idempotencyKey,
        metadata: parseMetadata(flags.metadata)
      });
      await flushRuntimeStore();
      return posted;
    }, {
      attempts: flags.noRetry === true ? 1 : TASK_POINT_RETRY_ATTEMPTS,
      baseMs: taskPointRetryBackoffMs(),
      beforeRetry: delegationPointReadOutrunsSnapshot(runtimeStore)
        ? undefined
        : async () => {
            if (expired()) throw new Error("task ask delivery deadline already elapsed");
            await refreshRuntimeStoreForPoll({ workspaceId, projectId });
          }
    }));
    if (flags.wait !== true) return asked;

    // Long-poll: the durable post above already flushed, so re-read per tick until answered,
    // TTL lapse, or SIGINT.
    const waiter = createPollWaiter(flags.pollSeconds);
    const startedAtMs = Date.now();
    const expiresAtMs = asked.message.expiresAt ? Date.parse(asked.message.expiresAt) : undefined;
    // SP-8: each tick's authority is the keyed `readDelegationMessageFromStore` point read below.
    // On a store whose point read outruns its snapshot (Supabase, or a wrapper that declares the
    // same topology) a per-tick facet refresh can only fetch rows that keyed read is about to
    // overrule — a full kernel+execution window (the workspace `sessions` window, runs,
    // workflow_tasks, delegation_records/messages, run_events, war_room_events) bought per poll
    // and thrown away. Under load that hydration is what stalls: the wait loop prints nothing
    // while the TTL it promised expires inside a read nobody consults. Where the snapshot IS the
    // read (JSONL/mirror/in-memory) the refresh stays — without it a peer's answer never lands.
    const pollNeedsSnapshotRefresh = !delegationPointReadOutrunsSnapshot(runtimeStore);
    try {
      for (;;) {
        const authoritativeRead = retryTransient(() => readDelegationMessageFromStore(runtimeStore, {
          workspaceId,
          projectId,
          messageId: asked.message.id,
          now: new Date().toISOString()
        }), {
          attempts: flags.noRetry === true ? 1 : TASK_POINT_RETRY_ATTEMPTS,
          baseMs: taskPointRetryBackoffMs()
        });
        // The point read is authoritative when it completes, but it must not make the TTL
        // advisory. At the deadline the expire below arbitrates against what THIS process can
        // see: an answer already in the local snapshot wins (alreadyResolved), and on a keyed
        // store the durable row is first-resolution-wins; flush reconciles a lost expiry with
        // the winning peer answer before this wait reports its result. Do not cancel
        // the read: drivers may not support it, and its late rejection still needs to be observed.
        void authoritativeRead.catch(() => undefined);
        let current = asked.message;
        if (expiresAtMs === undefined) {
          current = await authoritativeRead ?? asked.message;
        } else {
          let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const readBeforeDeadline = await Promise.race([
              authoritativeRead.then((message) => ({ completed: true as const, message })),
              new Promise<{ completed: false }>((resolveDeadline) => {
                // One timer cannot span every TTL: a delay above 2^31-1 ms (about 24.8 days)
                // overflows and fires after 1 ms, which would hand every tick to the "deadline"
                // and never let the read deliver an answer. Arm in bounded slices and only call
                // it a deadline once the clock agrees (which also covers a timer that fires early).
                const armDeadline = (): void => {
                  deadlineTimer = setTimeout(() => {
                    if (Date.now() < expiresAtMs) armDeadline();
                    else resolveDeadline({ completed: false });
                  }, Math.min(Math.max(0, expiresAtMs - Date.now()), MAX_TIMER_DELAY_MS));
                };
                armDeadline();
              })
            ]);
            if (readBeforeDeadline.completed) current = readBeforeDeadline.message ?? asked.message;
          } finally {
            if (deadlineTimer) clearTimeout(deadlineTimer);
          }
        }
        if (current.status === "answered") {
          return { resolution: "answered", message: current, waitedMs: Date.now() - startedAtMs };
        }
        if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
          // The TTL contract: self-resolve to the proposed default and proceed.
          // A peer answer that landed first wins inside core (alreadyResolved).
          const expired = runtimeStore.expireDelegationQuestionWithDefault({
            workspaceId,
            projectId,
            actorId,
            surface: assertSurface(String(flags.surface)),
            messageId: asked.message.id
          });
          await flushRuntimeStore();
          // G231: ONE canonical spelling — the durable enum the stored message carries
          // ("expired-with-default", or "expired-unanswerable" when no default was
          // proposed). `resolutionLegacy` keeps the old CLI-only "timed_out_default"
          // spelling alive for one release so existing conductor/agent parsers that
          // string-match it do not break; it is deprecated, do not add new readers.
          const answeredFirst = expired.message.status === "answered";
          return {
            resolution: answeredFirst ? "answered" : expired.message.resolution ?? "expired-with-default",
            ...(answeredFirst ? {} : { resolutionLegacy: "timed_out_default" }),
            message: expired.message,
            waitedMs: Date.now() - startedAtMs
          };
        }
        if (waiter.isInterrupted()) {
          return { resolution: "interrupted", message: current, waitedMs: Date.now() - startedAtMs };
        }
        let delay = waiter.intervalMs(startedAtMs);
        if (expiresAtMs !== undefined) delay = Math.min(delay, Math.max(0, expiresAtMs - Date.now()) + 50);
        await waiter.sleep(delay);
        // Past the deadline the next loop turn is the self-resolve, and nothing a refresh could
        // return would change it — so never spend the lapsed TTL inside a hydration, and never
        // let one that started in time run past it: the TTL is a contract, so the wait returns
        // at the deadline even when the hub takes longer to answer than the promise was worth.
        if (pollNeedsSnapshotRefresh && (expiresAtMs === undefined || Date.now() < expiresAtMs)) {
          const refreshing = refreshRuntimeStoreForPoll({ workspaceId, projectId });
          // A refresh that outlives the deadline settles unobserved; keep its late failure from
          // surfacing as an unhandled rejection.
          void refreshing.catch(() => undefined);
          if (expiresAtMs === undefined) {
            await refreshing;
          } else {
            let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                refreshing,
                new Promise<void>((resolveDeadline) => {
                  // Match the authoritative-read race above: a single delay above 2^31-1 ms
                  // overflows to 1 ms in Node and would spin refreshes for long-lived questions.
                  const armDeadline = (): void => {
                    deadlineTimer = setTimeout(() => {
                      if (Date.now() < expiresAtMs) armDeadline();
                      else resolveDeadline();
                    }, Math.min(Math.max(0, expiresAtMs - Date.now()), MAX_TIMER_DELAY_MS));
                  };
                  armDeadline();
                })
              ]);
            } finally {
              // Whoever won, the loser must not hold the event loop open.
              if (deadlineTimer) clearTimeout(deadlineTimer);
            }
          }
        }
      }
    } catch (error) {
      if (!isTransientInfrastructureError(error)) throw error;
      throw new TaskAskWaitReadUnavailableError({
        cause: error,
        messageId: asked.message.id,
        resumeCommand: taskQuestionResumeCommand({
          workspaceId,
          projectId,
          surface: assertSurface(String(flags.surface)),
          taskId
        })
      });
    } finally {
      waiter.done();
    }
  }

  if (command === "task:watch") {
    // The orchestrator's blocking attention loop: exits when a watched delegate asks
    // a question or a watched task settles; progress notes ride the payload but never
    // wake the watcher on their own. Relaunch with the returned cursor to continue.
    if (!actorId) throw new Error("task watch requires an authenticated actor (--actor or a bound agent identity).");
    if (flags.ttlMinutes !== undefined && (!Number.isFinite(Number(flags.ttlMinutes)) || Number(flags.ttlMinutes) <= 0)) {
      throw new Error("task watch --ttlMinutes must be a positive number of minutes.");
    }
    for (const liveness of ["checkinTimeoutMinutes", "silenceTimeoutMinutes"] as const) {
      if (flags[liveness] !== undefined && (!Number.isFinite(Number(flags[liveness])) || Number(flags[liveness]) <= 0)) {
        throw new Error(`task watch --${liveness} must be a positive number of minutes.`);
      }
    }
    const checkinTimeoutMinutes = flags.checkinTimeoutMinutes !== undefined ? Number(flags.checkinTimeoutMinutes) : undefined;
    const silenceTimeoutMinutes = flags.silenceTimeoutMinutes !== undefined ? Number(flags.silenceTimeoutMinutes) : undefined;
    const runId = flags.runId ? String(flags.runId) : undefined;
    const startedAtMs = Date.now();
    const deadlineMs = flags.ttlMinutes !== undefined ? startedAtMs + Number(flags.ttlMinutes) * 60_000 : undefined;
    let sinceSequence = flags.sinceSequence !== undefined ? Number(flags.sinceSequence) : undefined;
    let sinceTaskCompletion = flags.sinceTaskCompletion ? String(flags.sinceTaskCompletion) : undefined;
    let sinceTime = flags.sinceTime !== undefined ? String(flags.sinceTime) : undefined;
    // Validate the CLI grammar without losing offset cursor sub-millisecond precision.
    if (sinceTime !== undefined) parseStrictIsoTimestamp(sinceTime, "--sinceTime");
    let resyncNoticed = false;
    let resyncCount = 0;

    const watchRefreshInput = (): SupabaseRefreshInput => ({
      workspaceId,
      projectId,
      ...(runId ? { runId, sinceSequence } : {})
    });

    // SP-8-b: `--taskId` was accepted and silently ignored here — the watch scanned the whole
    // workspace window either way, so a conductor watching ONE lane paid the all-tasks read and
    // could not see its task at all once that task fell outside the `workflow_tasks` row window.
    // Named, the task becomes the tick's key: `readWorkflowTaskPoint` returns the task, its
    // delegation record and its full message thread by id, which is the entire control-facet
    // contribution to this verb. The executionControl window therefore leaves both the dispatch
    // diet (CLI_TASK_KEYED_SECTIONS) and the tick (CLI_TASK_KEYED_WATCH_POLL_SECTIONS).
    //
    // The run-event window stays. Unlike `task ask --wait`, whose keyed read answers the whole
    // question, this payload also carries `newProgress`, the `runBounds`/sequence cursor, and
    // the liveness projection — all `run_events` derived. Freezing those at the boot hydration
    // would not merely go stale: a frozen last-delegate-event timestamp manufactures `silent`
    // stalls that never happened.
    const watchTaskId = typeof flags.taskId === "string" && flags.taskId.trim() !== ""
      ? flags.taskId.trim()
      : undefined;
    const readWatchedTaskPoint = async (): Promise<TaskStatusPointValue> => {
      const point = await retryTransientPoint(
        () => runtimeStore.readWorkflowTaskPoint({ workspaceId, projectId, taskId: watchTaskId! }),
        taskPointRetryOptions(flags)
      );
      if (point.state === "absent") {
        throw Object.assign(new Error("Workflow task not found in scope."), { code: "workflow_task_not_found", taskId: watchTaskId });
      }
      if (point.state !== "found" || !point.value) {
        throw new StoreTemporarilyUnavailableError(
          point.failure ?? `workflow task ${watchTaskId} watch reread returned ${point.state}`
        );
      }
      return point.value;
    };
    // The keyed value replaces the three windowed execution tables the signal reads; everything
    // else (run events above all) still comes from the snapshot the narrowed tick refreshed.
    const taskKeyedWatchDataset = (value: TaskStatusPointValue): HubDataset => ({
      ...runtimeStore.snapshot(),
      workflowTasks: [value.task],
      delegationRecords: value.delegation ? [value.delegation] : [],
      delegationMessages: value.messages
    });
    const watchDataset = async (): Promise<HubDataset> => {
      if (!watchTaskId) return runtimeStore.snapshot();
      const value = await readWatchedTaskPoint();
      assertCliDelegationReadAccess(runtimeStore.snapshot(), { workspaceId, actorId }, value.task, watchTaskId);
      return taskKeyedWatchDataset(value);
    };
    /**
     * A skipped keyed tick still has to answer with something, and the wide path's answer is
     * "the snapshot keeps last-known-good state". Same contract here, scoped to the watched
     * task: whatever the snapshot still holds for it, which under the narrowed diet is often
     * nothing — an empty signal, no attention, and the loop paces into the next attempt.
     */
    const lastKnownWatchDataset = (): HubDataset => {
      const snapshot = runtimeStore.snapshot();
      return {
        ...snapshot,
        workflowTasks: snapshot.workflowTasks.filter((task) => task.id === watchTaskId),
        delegationRecords: snapshot.delegationRecords.filter((record) => record.taskId === watchTaskId),
        delegationMessages: snapshot.delegationMessages.filter((message) => message.taskId === watchTaskId)
      };
    };
    const refreshWatchTick = async (): Promise<void> => {
      await refreshRuntimeStoreForPoll(
        watchRefreshInput(),
        watchTaskId ? { sections: [...CLI_TASK_KEYED_WATCH_POLL_SECTIONS] } : undefined
      );
    };

    const watchSignal = (dataset: HubDataset) => computeDelegationWatchSignal(dataset, {
      workspaceId,
      projectId,
      actorId,
      runId,
      sinceSequence,
      sinceTaskCompletion,
      sinceTime,
      checkinTimeoutMinutes,
      silenceTimeoutMinutes,
      now: new Date().toISOString()
    });
    const rederiveRunStateFromTaskStatus = async (): Promise<HubDataset> => {
      // A task-keyed watch has exactly one authoritative row set to rebuild from, and it is
      // the same keyed read every tick already takes.
      if (watchTaskId) return taskKeyedWatchDataset(await readWatchedTaskPoint());
      const snapshot = runtimeStore.snapshot();
      const watchedTasks = snapshot.workflowTasks.filter((task) => {
        if (task.workspaceId !== workspaceId || task.actorId !== actorId || task.runId !== runId) return false;
        if (!projectId) return !task.projectId || task.scope === "global";
        return !task.projectId || task.scope === "global" || task.projectId === projectId;
      });
      const authoritative: TaskStatusPointValue[] = [];
      for (const task of watchedTasks) {
        const point = await retryTransientPoint(
          () => runtimeStore.readWorkflowTaskPoint({ workspaceId, projectId, taskId: task.id }),
          taskPointRetryOptions(flags)
        );
        if (point.state !== "found" || !point.value) {
          throw new StoreTemporarilyUnavailableError(
            point.failure ?? `workflow task ${task.id} task-status reread returned ${point.state}`
          );
        }
        authoritative.push(point.value);
      }
      const taskIds = new Set(watchedTasks.map((task) => task.id));
      return {
        ...snapshot,
        workflowTasks: [
          ...snapshot.workflowTasks.filter((task) => !taskIds.has(task.id)),
          ...authoritative.map((value) => value.task)
        ],
        delegationRecords: [
          ...snapshot.delegationRecords.filter((record) => !taskIds.has(record.taskId)),
          ...authoritative.flatMap((value) => value.delegation ? [value.delegation] : [])
        ],
        delegationMessages: [
          ...snapshot.delegationMessages.filter((message) => !taskIds.has(message.taskId)),
          ...authoritative.flatMap((value) => value.messages)
        ]
      };
    };
    const reconcileProvenGap = async (
      signal: ReturnType<typeof computeDelegationWatchSignal>,
      cursor: number
    ): Promise<ReturnType<typeof computeDelegationWatchSignal>> => {
      resyncCount += 1;
      if (!resyncNoticed) {
        const bounds = runEventWindowBounds(runtimeStore.snapshot(), runId!);
        const hasMissingPrefix = bounds.earliestAvailableSequence === null
          || bounds.earliestAvailableSequence > cursor + 1;
        const interiorMissingSequence = !hasMissingPrefix
          && bounds.latestInteriorMissingSequence != null
          && bounds.latestInteriorMissingSequence > cursor
          ? bounds.latestInteriorMissingSequence
          : undefined;
        const missingFrom = hasMissingPrefix
          ? cursor + 1
          : interiorMissingSequence ?? bounds.maxPresentSequence + 1;
        const missingTo = hasMissingPrefix && bounds.earliestAvailableSequence !== null
          ? bounds.earliestAvailableSequence - 1
          : interiorMissingSequence ?? signal.latestSequence ?? bounds.lastSequence;
        process.stderr.write(
          `[resync] run ${runId}: events ${missingFrom}..${missingTo} fell out of the hydration window; rebuild state from task/question status\n`
        );
        resyncNoticed = true;
      }
      await withDelegationTransientRetry(
        () => refreshWatchTick(),
        { noRetry: flags.noRetry === true }
      );
      return watchSignal(await rederiveRunStateFromTaskStatus());
    };

    // Anchor missing cursors at entry so pre-existing completions/progress do not
    // instantly re-wake a fresh watcher. Still-PENDING questions do wake it — an
    // unanswered question is live attention regardless of age.
    const waiter = createPollWaiter(flags.pollSeconds);
    // These reads can fail independently. Success in one must not erase a sustained
    // outage in the other; each counter resets only when its own read recovers.
    let consecutiveKeyedReadFailures = 0;
    let consecutiveRefreshFailures = 0;
    // A tick pairs its event refresh with the following keyed read. Alternating
    // outages must not evade the phase-local ceilings; reset only on full recovery.
    let consecutiveIncompleteTicks = 0;
    let refreshTickFailure: unknown;
    try {
      await withDelegationTransientRetry(
        () => refreshWatchTick(),
        { noRetry: flags.noRetry === true }
      );
      if (runId && sinceSequence === undefined) {
        let baseline = watchSignal(await watchDataset());
        if (baseline.resyncRequired) baseline = await reconcileProvenGap(baseline, 0);
        sinceSequence = baseline.latestSequence ?? 0;
        sinceTaskCompletion ??= baseline.latestTaskCompletion;
      }
      if (!runId && !sinceTime) sinceTime = new Date().toISOString();

      for (;;) {
        // The keyed read is this tick's hydration, so its transient failure must degrade the
        // same way a transient refresh failure does: a skipped tick against last-known-good
        // state, paced by the waiter, capped by MAX_CONSECUTIVE_WATCH_TICK_FAILURES. A
        // not-found or access refusal is deterministic, not transient, and still propagates.
        let dataset: HubDataset;
        let tickFailure = refreshTickFailure;
        let keyedReadUnavailable = false;
        try {
          dataset = await watchDataset();
          consecutiveKeyedReadFailures = 0;
        } catch (error) {
          keyedReadUnavailable = true;
          tickFailure = error;
          consecutiveKeyedReadFailures += 1;
          if (!watchTaskId || !shouldSkipWatchTickFailure(error, consecutiveKeyedReadFailures, { noRetry: flags.noRetry === true })) throw error;
          process.stderr.write(
            `[transient] watch tick skipped (${consecutiveKeyedReadFailures}/${MAX_CONSECUTIVE_WATCH_TICK_FAILURES}): ${error instanceof Error ? error.message : String(error)}\n`
          );
          dataset = lastKnownWatchDataset();
        }
        if (consecutiveRefreshFailures > 0 || keyedReadUnavailable) {
          consecutiveIncompleteTicks += 1;
          if (!shouldSkipWatchTickFailure(tickFailure, consecutiveIncompleteTicks, { noRetry: flags.noRetry === true })) throw tickFailure;
        } else {
          consecutiveIncompleteTicks = 0;
        }
        let signal = watchSignal(dataset);
        if (signal.resyncRequired) {
          signal = await reconcileProvenGap(signal, sinceSequence ?? 0);
          sinceSequence = signal.latestSequence ?? sinceSequence;
        }
        let degradation = cliDelegationReadDegradation(runtimeStore, degradedFacets, {
          // Only the control window is answered by key here; the run-event facet behind
          // newProgress/runBounds/stalledTasks is not, so it stays reportable.
          coveredByKeyedRead: watchTaskId && !keyedReadUnavailable && delegationPointReadOutrunsSnapshot(runtimeStore)
            ? ["executionControl"]
            : undefined
        });
        if (keyedReadUnavailable) {
          degradation = {
            facets: [...new Set(["executionControl", ...(degradation?.facets ?? [])])],
            reason: "keyed_read_unavailable",
            retryHint: "The keyed task read is unavailable; this snapshot may be incomplete. Retry the watch."
          };
        }
        const exitPayload = withCliDelegationReadDegradation({
          pendingQuestions: signal.pendingQuestions,
          questionPacks: signal.questionPacks,
          completions: signal.completions,
          newProgress: signal.newProgress,
          stalledTasks: signal.stalledTasks,
          earliestAvailableSequence: signal.earliestAvailableSequence,
          latestSequence: signal.latestSequence,
          truncated: signal.truncated,
          resyncRequired: signal.resyncRequired,
          resyncCount,
          runBounds: signal.runBounds,
          sinceSequence: signal.latestSequence,
          sinceTaskCompletion: signal.latestTaskCompletion,
          unsequencedCompletionCount: signal.unsequencedCompletionCount,
          sinceTime: signal.latestTime
        }, degradation);
        if (signal.attention) return { reason: signal.reason, ...exitPayload };
        if (waiter.isInterrupted()) return { reason: "interrupt", ...exitPayload };
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) return { reason: "timeout", ...exitPayload };
        // A complete authoritative tick covers every event through latestSequence. Carry that
        // evidence forward before the next refresh so quiet progress is not decoded repeatedly.
        // A degraded/incomplete tick cannot prove the interval and deliberately retains the
        // prior cursor; monotonicity prevents an older capped window from moving it backward.
        if (runId && consecutiveRefreshFailures === 0 && !keyedReadUnavailable && !degradation && !signal.resyncRequired
          && signal.latestSequence !== undefined
          && (sinceSequence === undefined || signal.latestSequence > sinceSequence)) {
          sinceSequence = signal.latestSequence;
        }
        let delay = waiter.intervalMs(startedAtMs);
        if (deadlineMs !== undefined) delay = Math.min(delay, Math.max(0, deadlineMs - Date.now()) + 50);
        await waiter.sleep(delay);
        if (waiter.isInterrupted()) return { reason: "interrupt", ...exitPayload };
        // A transient tick failure is a SKIPPED tick, not a watch death: the loop itself is
        // the retry (the waiter paces it), and the snapshot keeps last-known-good state. Only
        // non-transient errors, --noRetry, or a run of MAX_CONSECUTIVE_WATCH_TICK_FAILURES
        // (a genuinely-down hub) propagate.
        try {
          await refreshWatchTick();
          consecutiveRefreshFailures = 0;
          refreshTickFailure = undefined;
        } catch (error) {
          refreshTickFailure = error;
          consecutiveRefreshFailures += 1;
          if (!shouldSkipWatchTickFailure(error, consecutiveRefreshFailures, { noRetry: flags.noRetry === true })) throw error;
          process.stderr.write(
            `[transient] watch tick skipped (${consecutiveRefreshFailures}/${MAX_CONSECUTIVE_WATCH_TICK_FAILURES}): ${error instanceof Error ? error.message : String(error)}\n`
          );
        }
      }
    } finally {
      waiter.done();
    }
  }

  if (command === "task:expire-question") {
    if (flags.sweep === true) {
      const sweepInput = {
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        runId: flags.runId ? String(flags.runId) : undefined
      };
      const sweepStore = runtimeStore as SweepCapableStore;
      return sweepStore.sweepExpiredDelegationQuestions
        ? sweepStore.sweepExpiredDelegationQuestions(sweepInput)
        : sweepExpiredDelegationQuestionsOnStore(runtimeStore, sweepInput);
    }
    if (!flags.messageId) throw new Error("task expire-question requires --messageId, or pass --sweep for the scope janitor.");
    return runtimeStore.expireDelegationQuestionWithDefault({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      messageId: String(flags.messageId)
    });
  }

  if (command === "task:answer") {
    const answer = taskTextBody(flags.answer);
    if (!flags.messageId) throw new Error("task answer requires --messageId.");
    if (!answer) throw new Error("task answer requires --answer or --content.");
    await primeDialogueWrite(runtimeStore, flags, {
      workspaceId, projectId, messageId: String(flags.messageId), kind: "answer"
    });
    return runtimeStore.answerDelegationQuestion({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      messageId: String(flags.messageId),
      answer,
      ownerOverride: flags.ownerOverride === true ? true : undefined,
      reason: flags.reason ? String(flags.reason) : undefined
    });
  }

  if (command === "task:advise") {
    const taskId = targetTaskId({ argv, command, flags, positional: true });
    const guidance = taskTextBody(flags.guidance);
    if (!taskId) throw new Error("task advise requires --taskId.");
    if (!guidance) throw new Error("task advise requires --guidance or --content.");
    await primeDialogueWrite(runtimeStore, flags, {
      workspaceId, projectId, actorId, taskId, kind: "advise",
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
    });
    return runtimeStore.issueDelegationGuidance({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      taskId,
      body: guidance,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      metadata: parseMetadata(flags.metadata)
    });
  }

  if (command === "task:ack") {
    const note = taskTextBody(flags.note);
    if (!flags.messageId) throw new Error("task ack requires --messageId.");
    await primeDialogueWrite(runtimeStore, flags, {
      workspaceId, projectId, messageId: String(flags.messageId), kind: "ack"
    });
    return runtimeStore.acknowledgeDelegationGuidance({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      messageId: String(flags.messageId),
      note
    });
  }

  if (command === "task:note") {
    const taskId = targetTaskId({ argv, command, flags, positional: true });
    const note = taskTextBody(flags.note);
    if (!taskId) throw new Error("task note requires --taskId.");
    if (!note) throw new Error("task note requires --note or --content.");
    const idempotencyKey = flags.idempotencyKey ? String(flags.idempotencyKey) : randomUUID();
    // Declare it to the durable-write boundary: the key is what makes a failed write safe to
    // replay, and an auto-generated one is worth exactly as much as a caller-supplied one.
    declareIdempotencyKey(idempotencyKey);
    flags.idempotencyKey = idempotencyKey;
    const surface = assertSurface(String(flags.surface));
    return runTaskPointCommand(flags, taskId, async () => attachIdempotentPointRetry(
      await retryTransientPoint(() => runtimeStore.noteDelegationProgressPoint({
        workspaceId,
        projectId,
        actorId,
        surface,
        taskId,
        note,
        idempotencyKey
      }), taskPointRetryOptions(flags, { shouldRetry: retryWriteLoadUnavailable })),
      idempotencyKey,
      taskNoteRetryCommand({ workspaceId, projectId, surface, taskId, note, idempotencyKey })
    ));
  }

  if (command === "task:messages") {
    // The shared --status flag defaults to a receipt status; keep only values that
    // are real delegation-message statuses, else core defaults to pending-only.
    const messageStatuses: DelegationMessageStatus[] = ["pending", "answered", "acknowledged", "expired"];
    const requestedStatuses = flags.status
      ? String(flags.status)
          .split(",")
          .map((value) => value.trim())
          .filter((value): value is DelegationMessageStatus => (messageStatuses as readonly string[]).includes(value))
      : [];
    const kind = flags.messageKind ? String(flags.messageKind) : undefined;
    if (kind && kind !== "question" && kind !== "guidance") {
      throw new Error(`--messageKind must be question or guidance (got "${kind}").`);
    }
    const taskId = flags.taskId ? String(flags.taskId) : undefined;
    const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
    const messageLimit = limitProvided ? Number(flags.limit) : undefined;
    const messageInput = {
      workspaceId,
      projectId,
      taskId,
      runId: flags.runId ? String(flags.runId) : undefined,
      kind: kind as DelegationMessageKind | undefined,
      status: requestedStatuses.length > 0 ? requestedStatuses : undefined,
      limit: Number.MAX_SAFE_INTEGER,
      now: new Date().toISOString()
    };
    if (taskId) {
      // Snapshot-backed stores stay local. A routed durable authority also arbitrates a
      // non-empty mirror hit, because message status/guidance may have changed after the mirror
      // was written. `absent` remains the exact not-found error; unavailable remains retryable.
      const result = await retryTransient(
        () => listDelegationMessagesFromStore(runtimeStore, messageInput),
        {
          attempts: flags.noRetry === true ? 1 : TASK_POINT_RETRY_ATTEMPTS,
          baseMs: taskPointRetryBackoffMs()
        }
      );
      assertCliDelegationReadAccess(
        runtimeStore.snapshot(),
        { workspaceId, actorId },
        result.task,
        taskId
      );
      // The task-keyed list arbitrates through readWorkflowTaskPoint unconditionally on a store
      // whose point read outruns its snapshot: that answer owes the facet window nothing.
      const readServedByKey = delegationPointReadOutrunsSnapshot(runtimeStore);
      const resolvedTask = result.task;
      return markHydrationDependentResult(
        command,
        withCliDelegationReadDegradation({
          messages: result.messages.slice(0, messageLimit ?? Number.MAX_SAFE_INTEGER),
          questionPacks: buildQuestionPacksForActor({ ...runtimeStore.snapshot(),
            workflowTasks: [...runtimeStore.snapshot().workflowTasks.filter((task) => task.id !== resolvedTask.id), resolvedTask] },
            { workspaceId, projectId, actorId, now: new Date().toISOString(), messages: result.messages.slice(0, messageLimit ?? Number.MAX_SAFE_INTEGER) })
        }, cliDelegationReadDegradation(runtimeStore, degradedFacets, { readServedByKey })),
        // Suppressing the `degraded` block while still stamping `resultConfidence: "degraded"`
        // would answer the same question twice, in opposite directions. The keyed answer is
        // authoritative or it is not.
        readServedByKey ? [] : degradedFacets
      );
    }
    const snapshot = runtimeStore.snapshot();
    const readableTaskIds = new Set(
      snapshot.workflowTasks
        .filter((task) => task.workspaceId === workspaceId)
        .filter((task) => !projectId || task.projectId === projectId)
        .filter((task) => actorMayReadCliDelegation(snapshot, { workspaceId, actorId }, task))
        .map((task) => task.id)
    );
    // No taskId: this is the workspace-window read, so a degraded execution facet turns an
    // empty list into a lie. Report the degradation next to the (possibly partial) list.
    const messages = runtimeStore.listDelegationMessages(messageInput).messages
      .filter((message) => readableTaskIds.has(message.taskId))
      .slice(0, messageLimit ?? Number.MAX_SAFE_INTEGER);
    return markHydrationDependentResult(command, withCliDelegationReadDegradation({
      messages,
      questionPacks: buildQuestionPacksForActor(snapshot, { workspaceId, projectId, actorId, now: new Date().toISOString(), messages })
    }, cliDelegationReadDegradation(runtimeStore, degradedFacets)), degradedFacets);
  }

  if (command === "task:brief") {
    const taskId = targetTaskId({ argv, command, flags, positional: true });
    if (!taskId) throw new Error("task brief requires --taskId (or `hub task brief <taskId>`).");
    // Refused before any read: a doomed request must not spend a task point read first.
    const timeoutMs = resolveTaskBriefTimeoutMs(flags.briefTimeoutMs, process.env.SERAI_TASK_BRIEF_TIMEOUT_MS);
    // The core seam keeps the snapshot hit free, then uses the keyed task point read as the
    // only authority for a clean snapshot miss. Its returned delegation is rendered directly;
    // a mirror snapshot does not need to be mutated or fully rehydrated.
    const resolved = await resolveDelegationTaskForRead(runtimeStore, flags, { workspaceId, projectId, taskId });
    assertCliDelegationReadAccess(
      runtimeStore.snapshot(),
      { workspaceId, actorId },
      resolved.task,
      taskId
    );
    return await boundedTaskBrief({
      taskId,
      timeoutMs,
      render: () => {
        const task = resolved.task;
        const delegation = resolved.delegation;
        return {
          taskId: task.id,
          runId: task.runId,
          brief: buildDelegationBrief({
            task,
            delegation,
            defaultTtlMinutes: flags.ttlMinutes !== undefined ? Number(flags.ttlMinutes) : undefined,
            // D9 delegate-brief convention, hub-owned (2026-07-11): the rendered brief carries
            // the lane's matching skill pointers instead of relying on orchestrator hand-pasting.
            // SEC-1: the quarantine viewer is the READING actor (the brief renders to the
            // caller), never the assignee — an assignee-keyed read would hand the caller another
            // user's pre-publication pointers and go dark entirely on unassigned tasks.
            skillPointers: selectDelegationSkillPointers(runtimeStore.snapshot(), {
              workspaceId: task.workspaceId,
              projectId: task.projectId,
              actorId,
              text: [task.title, task.description, delegation?.instructions].filter(Boolean).join(" "),
              // Host-known lane metadata filters positive incompatibilities. MCP capability is
              // deliberately absent because this surface has no trusted lane capability fact.
              executionContext: delegationSkillExecutionContext({ task, delegation })
            })
          })
        };
      },
      fallback: () => ({ taskId })
    });
  }

  if (command === "task:claims-widen") {
    // The write path behind the lane-claim guard's "ask the orchestrator to widen the lane claim"
    // remedy. Orchestrator-gated + receipted + sibling-overlap-checked inside core
    // (widenWorkflowTaskLaneClaimsOnStore); this handler only shapes the CLI input.
    const taskId = targetTaskId({ argv, command, flags, positional: true });
    if (!taskId) throw new Error("task claims-widen requires --taskId (or `hub task claims-widen <taskId>`).");
    const addClaims = parseCsv(flags.add);
    if (!addClaims || addClaims.length === 0) throw new Error("task claims-widen requires --add <path>[,path...].");
    if (!actorId) throw new Error("task claims-widen requires an authenticated actor id.");
    const widenCompact = taskCompactRequest(flags);
    return runDelegationTerminalCommand(flags, () => {
      const widened = runtimeStore.widenWorkflowTaskLaneClaims({
        workspaceId,
        projectId,
        actorId,
        taskId,
        addClaims,
        allowOverlap: flags.allowOverlap === true ? true : undefined,
        reason: flags.reason ? String(flags.reason) : undefined
      });
      return widenCompact.enabled
        ? { state: "found", value: compactTaskEnvelope(widened, widenCompact), committed: true }
        : widened;
    });
  }

  if (command === "tasks-list" || command === "tasks:list") {
    // P3.R3: the agent-pulled claimable queue, scoped by assignedActor + status.
    // Distinct from `schedules-list`, which lists tasks by workspace/project only.
    const snapshot = runtimeStore.snapshot();
    // G227: `--allActors` answers "what tasks are open in this workspace?" — the question
    // the per-actor inbox structurally cannot answer. Owner/admin only: it crosses the
    // per-actor privacy boundary every other read here enforces.
    const allActors = flags.allActors === true;
    const assignedActorId = allActors
      ? undefined
      : flags.assignedActor ? String(flags.assignedActor) : actorId;
    if (!allActors && !assignedActorId) {
      throw new Error("tasks-list requires --assignedActor, --allActors, or an authenticated actor id.");
    }
    const inspectionAccess = resolveActorAccess(snapshot, workspaceId, actorId);
    const isWorkspaceInspector = inspectionAccess.role === "owner" || inspectionAccess.role === "admin";
    if (allActors && !isWorkspaceInspector) {
      throw new Error(
        `Actor ${actorId ?? "(unidentified)"} may not list workspace-wide delegation state: --allActors requires an owner/admin seat.`
      );
    }
    if (assignedActorId && assignedActorId !== actorId && !actorMayReadCliDelegation(snapshot, { workspaceId, actorId }, {
      id: "__assigned_actor_inbox__",
      workspaceId,
      actorId: assignedActorId,
      assignedActorId
    })) {
      throw new Error(
        `Actor ${actorId ?? "(unidentified)"} may not list delegation state assigned to ${assignedActorId}: requires the assigned actor or an owner/admin seat.`
      );
    }
    // The shared --status flag defaults to a RECEIPT status ("executed"), so an unpassed
    // flag must still fall through to the waiting_agent default. But a status the caller
    // typed explicitly and we do not recognize is a caller error — G227: dropping it
    // silently answered a different question than the one asked.
    const statusProvided = argv.some((arg) => arg === "--status" || arg.startsWith("--status="));
    const requestedStatuses: WorkflowTaskStatus[] = [];
    if (statusProvided && flags.status) {
      const rawStatuses = String(flags.status).split(",").map((value) => value.trim()).filter(Boolean);
      const unknown = rawStatuses.filter((value) => !(workflowTaskStatuses as readonly string[]).includes(value));
      if (unknown.length > 0) {
        throw new Error(
          `tasks-list --status has unrecognized workflow task status: ${unknown.join(", ")}. Valid values: ${workflowTaskStatuses.join(", ")}.`
        );
      }
      requestedStatuses.push(...(rawStatuses as WorkflowTaskStatus[]));
    }
    const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
    return markHydrationDependentResult(command, {
      tasks: runtimeStore.listWorkflowTasks({
        workspaceId,
        projectId,
        ...(allActors ? { allAssignedActors: true, requestingActorId: actorId } : { assignedActorId }),
        status: requestedStatuses.length > 0 ? requestedStatuses : undefined,
        limit: limitProvided ? Number(flags.limit) : 20
      }).filter((task) => actorMayReadCliDelegation(snapshot, { workspaceId, actorId }, task))
        .map((task) => ({ ...task, recovery: describeWorkflowTaskRecovery(snapshot, task, { capabilities: runtimeStore.capabilities }) }))
    }, degradedFacets);
  }

  throw new Error(`Unsupported delegation command: ${command}`);
}
