import {
  buildHubErrorEnvelope,
  classifyHubFailure,
  hubFailureRetryRestrictions,
  type HubErrorCode,
  type HubErrorEnvelope,
  isTransientInfrastructureError,
  SupabaseImportRefusalError,
  redactAgentVisibleText,
  redactAgentVisibleValue
} from "@serai/core";

import type {
  DurableWriteState,
  DurableWriteEnvelope,
  TypedWriteReference
} from "./dispatch/honest-writes.js";

export interface CliProblem {
  /** Structured fields carried over from typed domain errors (e.g. completion-contract
   *  `problems`/`requiredShape`) — preserved top-level so pre-envelope consumers keep their shape. */
  [extra: string]: unknown;
  code: string;
  message: string;
  hint?: string;
  retryable: boolean;
  diagnosticRef?: string;
  durableWrite?: DurableWriteState;
  committed?: TypedWriteReference[];
  /** Typed reconciliation candidates from a partial/unknown batch — check against receipts. */
  reconcile?: TypedWriteReference[];
  /** Derived from durableWrite plus the presence of a stable idempotency key; never caller-authored. */
  safeToRetry?: boolean;
  /** The replay key the failed write used. Echoed so a `safeToRetry` claim is ACTIONABLE: a
   *  re-run must pass this exact key, or it mints a fresh one and double-posts. */
  idempotencyKey?: string;
  /** Ready-to-run retry flag for the echoed key (e.g. `--idempotencyKey <key>`). */
  retryWith?: string;
  /** At least one write was skipped behind a failed prerequisite rather than rejected. */
  deferred?: boolean;
  outboxSeq?: number;
  outboxReconciliation?: DurableWriteEnvelope["outboxReconciliation"];
  capacitySpill?: DurableWriteEnvelope["capacitySpill"];
}

const LOCAL_PROBLEM_CODES = new WeakMap<object, HubErrorCode>();
const LOCAL_PROBLEM_RESTRICTIONS = new WeakMap<object, ReturnType<typeof hubFailureRetryRestrictions>>();

/** Classification survives our normalization/decoration, not a provider JSON boundary. */
export function retainCliFailureClassification<T extends CliProblem>(source: CliProblem, target: T, cause: unknown = source): T {
  const code = LOCAL_PROBLEM_CODES.get(source) ?? classifyHubFailure(cause);
  LOCAL_PROBLEM_CODES.set(target, code === "INTERNAL_ERROR" ? classifyHubFailure(target) : code);
  LOCAL_PROBLEM_RESTRICTIONS.set(target, {
    ...hubFailureRetryRestrictions(cause),
    ...LOCAL_PROBLEM_RESTRICTIONS.get(source)
  });
  return target;
}

export function cliProblemFailure(problem: CliProblem): HubErrorEnvelope {
  const uncertainWrite = ["committed", "partial", "unknown", "queued"].includes(problem.durableWrite ?? "");
  const unsafeReplay = uncertainWrite && problem.safeToRetry !== true;
  const code = uncertainWrite ? "DURABLE_WRITE_UNCONFIRMED"
    : LOCAL_PROBLEM_CODES.get(problem) ?? classifyHubFailure(problem);
  return buildHubErrorEnvelope({
    code,
    message: problem.message,
    // Legacy hint remains intact. Canonical recovery is bounded and never claims
    // an unkeyed retry is safe when honest-writes could not prove a no-commit outcome.
    recovery: unsafeReplay
      ? "Inspect the committed and reconcile references before any new write; do not repeat this call blindly."
      : problem.hint,
    ...(problem.retryable === false ? { retryable: false } : {}),
    ...LOCAL_PROBLEM_RESTRICTIONS.get(problem),
    ...(unsafeReplay ? { retryable: false } : {}),
    ...(unsafeReplay ? { doNotRetrySameRoute: true } : {})
  });
}

export type CliBackend = "supabase" | "jsonl" | "sqlite" | "memory";

const BACKEND_UNAVAILABLE_MESSAGE = "The hub backend is temporarily unavailable.";
const BACKEND_RETRY_HINT = "Retry; run 'hub doctor' if it persists.";
const RETRY_PROSE_PATTERN = /\bretr(?:y|ies|ied|ying)\b/i;
const SENTENCE_SPLIT_PATTERN = /(?<=[.!?])\s+/;
const NON_RETRYABLE_FALLBACK_MESSAGE = "The command failed; this error is not retryable.";

function safeDataRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const plain = Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (plain) {
    const safe = redactAgentVisibleValue(value);
    return safe && typeof safe === "object" && !Array.isArray(safe) ? safe as Record<string, unknown> : undefined;
  }
  const captured: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || typeof key !== "string" || !("value" in descriptor)) continue;
    captured[key] = descriptor.value;
  }
  const message = Object.getOwnPropertyDescriptor(value, "message");
  if (message && "value" in message && typeof message.value === "string") captured.message = message.value;
  const safe = redactAgentVisibleValue(captured);
  return safe && typeof safe === "object" && !Array.isArray(safe) ? safe as Record<string, unknown> : undefined;
}

export function safeCliErrorMessage(value: unknown, fallback = "The command failed."): string {
  if (typeof value === "string") return redactAgentVisibleText(value);
  const record = safeDataRecord(value);
  return typeof record?.message === "string" && record.message.trim() ? record.message : fallback;
}

export function renderContextSelectionPersistenceWarning(error: unknown): string {
  return `Context selection persistence failed after stdout completion: ${safeCliErrorMessage(error, "persistence failed")}`;
}

export function safeCliOutputText(value: string): string {
  return redactAgentVisibleText(value);
}

export function safeCliOutputValue(value: unknown): unknown {
  return redactAgentVisibleValue(value);
}

export function renderWarmupHydrationWarning(error: unknown, bindingPath?: string): string {
  return safeCliOutputText(
    `[serai] warm-up hydrate skipped: ${safeCliErrorMessage(error, "scope hydration failed")} — continuing with agent-token scope resolution. ` +
    `${bindingPath ? `Binding: ${bindingPath}. ` : ""}Run "hub connect" to refresh a stale binding.`
  );
}

export function renderRecoveredWriteWarning(payload: unknown): string {
  const safePayload = safeCliOutputValue(payload);
  const warning = safePayload && typeof safePayload === "object" && !Array.isArray(safePayload)
    && typeof (safePayload as Record<string, unknown>).warning === "string"
    ? String((safePayload as Record<string, unknown>).warning)
    : "A durable write survived a later persistence failure; inspect the command result before retrying.";
  return safeCliOutputText(`[serai] ${warning}`);
}

/** Drop retry-advice sentences from a non-retryable message; never return an empty string. */
function scrubRetryProseFromMessage(message: string): string {
  if (!RETRY_PROSE_PATTERN.test(message)) return message;
  const kept = message
    .split(SENTENCE_SPLIT_PATTERN)
    .filter((sentence) => !RETRY_PROSE_PATTERN.test(sentence))
    .join(" ")
    .trim();
  return kept || NON_RETRYABLE_FALLBACK_MESSAGE;
}

/** Recursively drop retry-prose string values from structured extras on the non-retryable path. */
function scrubRetryProseFromExtras(value: unknown): unknown {
  if (typeof value === "string") return RETRY_PROSE_PATTERN.test(value) ? undefined : value;
  if (Array.isArray(value)) {
    return value.map((entry) => scrubRetryProseFromExtras(entry)).filter((entry) => entry !== undefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const scrubbed = scrubRetryProseFromExtras(entry);
      if (scrubbed !== undefined) out[key] = scrubbed;
    }
    return out;
  }
  return value;
}

function diagnosticRefFrom(error: unknown): string | undefined {
  const record = safeDataRecord(error);
  const code = record?.code;
  return typeof code === "string" && code.trim() ? code : undefined;
}

/** Longest cause string we echo into the envelope. Long enough for the hydrate shape below,
 *  short enough that a runaway driver/stack dump cannot flood an agent's context. */
const MAX_DETAIL_LENGTH = 400;

/** `store hydrate failed for facet <facet> table <table>: ...` — the shape the store emits when a
 *  facet's select aborts. Naming the facet and table is what makes the failure actionable: it is
 *  the difference between "the hub is down" and "this verb's diet is too wide for that table". */
const HYDRATE_FAILURE_PATTERN = /failed for facet ([A-Za-z][\w.]*) table ([A-Za-z_][\w]*)/;

function messageOf(cause: unknown): string | undefined {
  const message = safeCliErrorMessage(cause, "");
  return message || undefined;
}

/**
 * Preserve WHY a transient failure happened.
 *
 * The generic headline stays — it is the right thing to show a human — but before 2026-07-25 it
 * was the ONLY thing that survived: the specific cause was overwritten and reached stderr solely
 * under SERAI_DEBUG=1. A `fleet launch` failing on `facet receipts table tool_call_receipts` was
 * indistinguishable from a real outage, so the documented response (retry, then run `hub doctor`)
 * was followed three times against a failure that could never succeed. An agent cannot route
 * around what it cannot see.
 */
function transientDetailFrom(problem: CliProblem, cause: unknown): Record<string, unknown> {
  const specific = messageOf(cause) ?? problem.message;
  if (!specific || specific === BACKEND_UNAVAILABLE_MESSAGE) return {};

  const hydrate = HYDRATE_FAILURE_PATTERN.exec(specific);
  const safeSpecific = redactAgentVisibleText(specific);
  return {
    detail: safeSpecific.length > MAX_DETAIL_LENGTH ? `${safeSpecific.slice(0, MAX_DETAIL_LENGTH)}…` : safeSpecific,
    ...(hydrate ? { facet: hydrate[1], table: hydrate[2] } : {})
  };
}

function redactExistingTransientDetail(problem: CliProblem): CliProblem {
  return typeof problem.detail === "string"
    ? { ...problem, detail: redactAgentVisibleText(problem.detail) }
    : problem;
}

/**
 * Normalize both the machine verdict and user guidance from the authoritative core
 * classifier. A caller-provided `retryable` bit can no longer contradict the root cause.
 */
function normalizeLegacyCliProblem(problem: CliProblem, cause: unknown = problem): CliProblem {
  const sanitized = (redactAgentVisibleValue(problem) ?? {}) as CliProblem;
  const safeCause = safeDataRecord(cause) ?? (typeof cause === "string"
    ? redactAgentVisibleText(cause)
    : safeCliErrorMessage(cause));
  let retryable = false;
  try {
    retryable = isTransientInfrastructureError(safeCause) || isTransientInfrastructureError(sanitized);
  } catch {
    retryable = false;
  }
  if (retryable) {
    const safeProblem = redactExistingTransientDetail(sanitized);
    return redactAgentVisibleValue({
      ...safeProblem,
      ...transientDetailFrom(safeProblem, cause),
      code: "backend_unavailable",
      message: BACKEND_UNAVAILABLE_MESSAGE,
      hint: BACKEND_RETRY_HINT,
      retryable: true,
      ...(safeProblem.diagnosticRef ?? diagnosticRefFrom(cause)
        ? { diagnosticRef: safeProblem.diagnosticRef ?? diagnosticRefFrom(cause) }
        : {})
    } satisfies CliProblem) as CliProblem;
  }

  const { hint, code, message, retryable: _stamped, diagnosticRef, ...extras } = sanitized;
  return {
    ...(scrubRetryProseFromExtras(extras) as Record<string, unknown>),
    code: typeof code === "string" ? code : "command_error",
    message: scrubRetryProseFromMessage(typeof message === "string" ? message : "The command failed."),
    ...(diagnosticRef ? { diagnosticRef } : {}),
    ...(hint && !RETRY_PROSE_PATTERN.test(hint) ? { hint } : {}),
    retryable: false
  };
}

export function normalizeCliProblem(problem: CliProblem, cause: unknown = problem): CliProblem {
  return retainCliFailureClassification(problem, normalizeLegacyCliProblem(problem, cause), cause);
}

export class CliProblemError extends Error {
  readonly problem: CliProblem;

  constructor(problem: CliProblem, options: { cause?: unknown } = {}) {
    super(problem.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CliProblemError";
    this.problem = problem;
  }
}

/** A refusal produced by local argument validation, before any infrastructure call.
 * The stable code owns canonical classification; transient:false owns legacy normalization.
 * Neither verdict may be inferred from caller-selected enum values, ids, or file paths. */
export class CliInputError extends Error {
  readonly transient = false;
  readonly code: "UNSUPPORTED_ENUM_VALUE" | "INVALID_TOOL_INPUT" | "PROJECT_NOT_IN_WORKSPACE";

  constructor(message: string, code: CliInputError["code"] = "UNSUPPORTED_ENUM_VALUE") {
    super(message);
    this.name = "CliInputError";
    this.code = code;
  }
}

const MUTATION_COMMANDS = new Set([
  "bench-stage-candidate",
  "bench-cycle:run",
  "bench-cycle-run",
  "bench-l2-knob-sweep:live",
  "hub-token",
  "store-backup",
  "store-migrate",
  "store-import-supabase",
  // `hermes-pending` inspects by default and has two separate durable passes, each behind its own
  // flag and `--yes`: `--apply` ingests recovery, `--drain` terminalizes pending records and writes
  // the Hub materialization root. Both labels are minted by `mutationCommandFor`.
  "hermes-pending:apply",
  "hermes-pending:drain",
  // Only the janitor verbs that READ `--idempotencyKey` are classified here: `plan`/`run` key the
  // persisted plan on it and `cost-snapshot` seeds its whole batch from it. A mutation's failure
  // envelope reports `safeToRetry` from the presence of a caller key, so classifying a verb that
  // drops the key (`hold-create` mints a fresh hold id per run) would print a replay remedy that
  // repeats the write instead of replaying it.
  "janitor:plan",
  "janitor:run",
  "janitor:cost-snapshot",
  "skill-apply",
  "agent-heartbeat",
  "version",
  "checkpoint",
  "import",
  "run-start",
  "run-event",
  "run-finish",
  "run-fail",
  "run-cancel",
  "policy-rule-upsert",
  "policy-bundle-set-status",
  "runs:reap",
  "reconcile-delegation:apply",
  "delegate",
  "delegate-batch",
  "fleet:launch",
  "fleet:run",
  "fleet:resume",
  "fleet:halt",
  "lane:note",
  "lane:artifact",
  "lane:done",
  "task:ask",
  "task:expire-question",
  "task:answer",
  "task:advise",
  "task:ack",
  "task:note",
  "task-complete",
  "task-claim",
  "task-cancel",
  "schedules-create",
  "schedules-pause",
  "schedules-run-now",
  "schedules:create",
  "schedules:pause",
  "schedules:run-now",
  "compaction-artifact",
  "acp-session",
  "acp-invoke",
  "acp:session",
  "acp:invoke",
  "document-create",
  "document-update",
  "document-move",
  "document-reindex",
  "docs-embed-repair",
  "docs:embed-repair",
  "document-edit-lines",
  "document-restore",
  "document-archive",
  "document-gardener",
  "goal",
  "goal-update",
  "goal-link",
  "goal-unlink",
  "dataset:create",
  "dataset:ingest",
  "dataset:void-ingest",
  "dataset:update",
  "operation:create",
  "operation:update",
  "operation:set-status",
  "operation:link-dataset",
  "operation:cycle-open",
  "operation:cycle-close",
  "operation:cycle-abandon",
  "seat-template:create",
  "seat-template:update",
  "mode:set",
  "mode:clear",
  "skills-mode",
  "skill-activation-mode",
  "external-mcp-posture",
  "testing-stage",
  "jev-consent",
  "coach:dismiss",
  "coach:off",
  "coach:on",
  "approval",
  "approval:decide",
  "approval:sweep",
  "approval:deny-stale",
  "approval:release-reservation",
  "invoke-tool",
  "invoke-host-command",
  "tool:register",
  "workspace-settings",
  "intake",
  "scratchpad:write",
  "scratchpad:resolve",
  "scratchpad:merge",
  "scratchpad:archive",
  "scratchpad:delete",
  "scratchpad:reconcile-audits",
  "log",
  "receipt",
  "memory",
  "memory:record",
  "memory:delete",
  "memory:confirm-offload",
  "skill",
  "skill-embed-backfill",
  "skill-forge",
  // A14 colon alias of `skill-forge` above. `commandVariantFor` mints `skill:<sub>` for the eight
  // reserved sub-verbs, and dispatch re-spells this one into `skill-forge`, so the two labels must
  // classify identically — otherwise `hub skill forge` skipped the ephemeral-backend guard and the
  // supabase write-batch tracking that `hub skill-forge` gets.
  "skill:forge",
  "skill-forge-feedback",
  // The W2 authored-body write verbs (DESIGN §10 A2/A14). `hub skill save` / `hub skill rate`
  // dispatch as the variants `skill:save` / `skill:rate`, never as the bare `skill` label already
  // listed above, so without these entries the two highest-privilege skill writes in the CLI ran
  // unguarded on an ephemeral backend and untracked on Supabase.
  "skill:save",
  "skill:rate",
  "add-skill",
  "skill-merge",
  // `sync-skills` (and its `skill:sync` alias) is plan-by-default: only `--apply` reaches
  // `applySkillSyncPlan`/`applySkillPull`, so the mutation label is minted by `mutationCommandFor`
  // and the dry run stays on the read-only backend path. Same shape as `reconcile-delegation:apply`.
  "sync-skills:apply",
  // `hub skill rollback` / `hub skill-rollback` only plans by default; `--apply` rewrites the skill
  // body behind a one-shot approval, so that run must hit the durable-backend guard and write
  // tracking like `hub skill save`. Minted by `mutationCommandFor`; the plan stays readable.
  "skill-rollback:apply",
  "skill-improvements:resolve",
  "skill-autonomy-mode",
  "skill-closeout-enforcement",
  "recipe-create",
  "recipe-update",
  "recipe-plan",
  "recipe-run",
  "recipe-version",
  "recipe-install",
  "recipes:import",
  "recipes:plan-run",
  "templates:create",
  "templates:update",
  "templates:install",
  "templates:import",
  "templates:upgrade",
  "templates:uninstall",
  "connect",
  "disconnect",
  "init",
  // No bare `update` row: `mutationCommandFor` rewrites every `hub update` invocation to
  // `update:local-only` (it refreshes harness files and never touches the store).
  "bind-agent",
  "revoke-binding",
  "invite-member",
  "activate-member",
  "change-role",
  "disable-member",
  "register-trigger",
  "trigger-register",
  "record-event",
  "record-event-dispatch",
  "inbound-event",
  "agent-event",
  "harness-report",
  "report-tool-issue",
  "secret",
  "vault:connect",
  "vault:sync",
  "vault:export",
  "extensions:install",
  "extensions:disable",
  "extensions:bind",
  "extensions:activate",
  "tuning:propose",
  "tuning:activate",
  "encrypt",
  "decrypt",
  "war-room-emit",
  "promote-resource",
  "approve-promotion",
  "grant-share",
  "revoke-share",
  "record-contribution",
  "create-crew",
  "add-crew-member",
  "share",
  "unshare",
  "promote",
  "crew-create",
  "crew-update",
  "soul-create",
  "soul-update",
  "soul-event",
  "soul",
  "seat-profile",
  "seat-profile-event",
  "seat-create",
  "seat-update",
  "seat-event"
]);

export function isMutationCommand(command: string): boolean {
  return MUTATION_COMMANDS.has(command);
}

export function mutationCommandFor(commandVariant: string, argv: readonly string[]): string {
  if (commandVariant === "reconcile-delegation" && argv.includes("--apply")) {
    return "reconcile-delegation:apply";
  }
  if (commandVariant === "hermes-pending" && argv.includes("--apply")) {
    return "hermes-pending:apply";
  }
  // `--apply` wins when both are typed: the handler refuses that combination before any write,
  // and either label is a mutation, so the refusal still reports through the mutation path.
  if (commandVariant === "hermes-pending" && argv.includes("--drain")) {
    return "hermes-pending:drain";
  }
  if (
    (commandVariant === "bench-l2:knob-sweep" || commandVariant === "bench-l2-knob-sweep")
    && argv.includes("--live")
  ) {
    // Keep dry-run discovery readable from an ephemeral store, but make the
    // live activation pass through mutation backend/tracking enforcement. The
    // marker's parent remains the registered dash spelling so hydration falls
    // back to the knob-sweep governance diet rather than a full workspace.
    return "bench-l2-knob-sweep:live";
  }
  // `hub sync-skills` / `hub skill sync` preview by default and only write hub rows under
  // `--apply` (`runSyncSkillsCommand` returns `{ mode: "plan" }` before touching the store on both
  // the push and the pull direction). Classify the apply run as the durable mutation and leave the
  // preview readable from an ephemeral store, exactly like `reconcile-delegation`. Both spellings
  // collapse onto the registered dash label so the marker parent stays the canonical verb.
  if ((commandVariant === "sync-skills" || commandVariant === "skill:sync") && argv.includes("--apply")) {
    return "sync-skills:apply";
  }
  if ((commandVariant === "skill-rollback" || commandVariant === "skill:rollback") && argv.includes("--apply")) {
    return "skill-rollback:apply";
  }
  if (commandVariant === "connect" && argv.some((argument) => argument === "--never" || argument === "--dryRun" || argument === "--dry-run")) {
    return "connect:local-only";
  }
  if (commandVariant === "update") {
    return "update:local-only";
  }
  if (commandVariant === "scratchpad") {
    const subcommand = argv[1];
    if (subcommand && !subcommand.startsWith("-")) return `scratchpad:${subcommand}`;
  }
  if (commandVariant === "janitor") {
    const subcommand = argv[1];
    if (subcommand && !subcommand.startsWith("-")) return `janitor:${subcommand}`;
  }
  return commandVariant;
}

export function cliBackendFromStoreKind(kind: string): CliBackend | undefined {
  if (kind === "supabase") return "supabase";
  if (kind === "jsonl") return "jsonl";
  if (kind === "sqlite") return "sqlite";
  if (kind === "in-memory") return "memory";
  return undefined;
}

/**
 * Demo mode deliberately lets store-only mutations land in the process-local dataset: they vanish
 * with the process, which is what a demo means. These verbs are different — each pairs a durable
 * LOCAL file write with a store write, so under demo the file outlives the store half and the two
 * disagree for ever:
 * - `init` writes `.serai/config.json` naming a project row that only ever existed in memory;
 * - `disconnect` deletes the local token and binding after "revoking" an enrollment the real hub
 *   never saw, so the live enrollment stays active with nothing left on disk to revoke it.
 * `update` is intentionally absent: it refreshes harness files and never reads or writes the store,
 * so a demo run produces exactly the files a durable run would.
 */
const DEMO_REFUSED_LOCAL_BINDING_WRITES: ReadonlyMap<string, string> = new Map([
  ["init", "Cannot bind a repository to a process-local store: .serai/config.json would name a project that vanishes when this process exits."],
  ["disconnect", "Cannot disconnect against a process-local store: the enrollment revoke would land in a store that vanishes when this process exits, while the local token and binding would be deleted for good."]
]);

export function mutationBackendProblem(
  command: string,
  backendKind: string,
  env: NodeJS.ProcessEnv = process.env
): CliProblem | undefined {
  if (!isMutationCommand(command)) return undefined;
  if (backendKind !== "in-memory") return undefined;
  // connect writes durable credentials and a repository binding outside the
  // store. Never let demo mode make a process-local enrollment appear durable.
  // Preserve the existing implicit-memory error below.
  // Local-only connect variants (--dryRun / --never) are already non-mutations.
  if (env.SERAI_RUNTIME_MODE === "demo") {
    const pairedLocalWrite = DEMO_REFUSED_LOCAL_BINDING_WRITES.get(command);
    if (pairedLocalWrite) {
      return {
        code: "no_durable_backend",
        message: `${pairedLocalWrite} No write was attempted.`,
        hint: "Unset SERAI_RUNTIME_MODE=demo, or point SERAI_STORE_PATH at a file-backed store, and retry. For a disposable demo, use an isolated HOME and repository.",
        retryable: false
      };
    }
    if (command !== "connect") return undefined;
    return {
      code: "ephemeral_backend_connect",
      message: "Cannot connect to a process-local store: the agent token and repository binding would outlive its enrollment. No write was attempted.",
      hint: "Configure a file-backed SQLite store before connecting. For a disposable demo, use an isolated HOME, repository and file-backed store; use 'hub connect --dryRun' to preview without enrollment.",
      retryable: false
    };
  }
  return {
    code: "no_durable_backend",
    message: "No durable store is configured. Configure the hub backend or SERAI_STORE_PATH. No write was attempted.",
    hint: "Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are loaded in this process, or set SERAI_STORE_PATH for a file-backed local store.",
    retryable: false
  };
}

function editDistance(left: string, right: string): number {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

export function nearestCommand(value: string, candidates: readonly string[]): string | undefined {
  const ranked = [...new Set(candidates)]
    .map((candidate) => ({ candidate, distance: editDistance(value, candidate) }))
    .sort((left, right) => left.distance - right.distance || left.candidate.localeCompare(right.candidate));
  const nearest = ranked[0];
  if (!nearest) return undefined;
  const threshold = Math.max(2, Math.floor(Math.max(value.length, nearest.candidate.length) / 3));
  return nearest.distance <= threshold ? nearest.candidate : undefined;
}

/**
 * oclif rejects an unknown flag with a bare "Nonexistent flag: --workspaceId" and no
 * suggestion, so the common camelCase guesses (--workspaceId for --workspace,
 * --projectId for --project) cost a full retry round-trip (G094). Rank the real flag
 * names by the same edit distance the verb suggester uses and name the nearest one.
 */
export function nonexistentFlagFrom(message: string): string | undefined {
  const match = /Nonexistent flag:\s*(-{1,2}[A-Za-z0-9][\w-]*)/.exec(message);
  return match?.[1]?.replace(/^-+/, "");
}

export function nearestFlagSuggestion(message: string, flagNames: readonly string[]): string | undefined {
  const flag = nonexistentFlagFrom(message);
  if (!flag) return undefined;
  const exactCaseInsensitive = flagNames.find((name) => name.toLowerCase() === flag.toLowerCase());
  return exactCaseInsensitive ?? nearestCommand(flag, flagNames);
}

function subcommandsFor(command: string, registry: readonly string[]): string[] {
  const colonPrefix = `${command}:`;
  const values = registry
    .filter((candidate) => candidate.startsWith(colonPrefix))
    .map((candidate) => candidate.slice(colonPrefix.length));
  if (command === "task") {
    values.push(...registry.filter((candidate) => candidate.startsWith("task-")).map((candidate) => candidate.slice(5)));
  }
  // `worklog append` resolves to the registered `log` verb, so the registry itself has
  // no worklog:* entries; advertise the alias here so a stray worklog positional gets
  // the unknown-subcommand rejection (with this as the suggestion) instead of falling
  // through to the list handler.
  if (command === "worklog") {
    values.push("append");
  }
  return [...new Set(values)];
}

export function validateCliCommand(
  command: string,
  commandVariant: string,
  argv: readonly string[],
  registry: readonly string[]
): CliProblem | undefined {
  // A bare topic (mcp, metrics) is not itself dispatchable, but its two-word form
  // resolves through commandVariantFor to a registered subcommand variant. Accept the
  // invocation when either spelling is registered — the registry stays honest (only
  // dispatchable entries advertised) without breaking `hub mcp serve`-style verbs.
  if (!registry.includes(command) && !registry.includes(commandVariant)) {
    const topicSubcommands = subcommandsFor(command, registry);
    if (topicSubcommands.length > 0) {
      return {
        code: "unknown_command",
        message: `Command "${command}" needs a subcommand.`,
        hint: `Try: ${topicSubcommands.slice(0, 6).map((sub) => `hub ${command} ${sub}`).join(", ")}.`,
        retryable: false
      };
    }
    // Agents commonly translate the MCP discovery name `hub_find_tools` into a CLI
    // verb. Those spellings are too distant from `tools` for edit-distance hints.
    const toolDiscoveryGuess = ["find-tools", "tool-find", "find-tool"].includes(command);
    const suggestion = toolDiscoveryGuess ? undefined : nearestCommand(command, registry);
    const hint = toolDiscoveryGuess
      ? "Use 'hub tools --query <term>' to search the scoped CLI catalog; ranked search is available through the MCP tool hub_find_tools."
      : suggestion
        ? `Did you mean '${suggestion}'? Run 'hub commands' to list commands.`
        : "Run 'hub commands' to list commands.";
    return {
      code: "unknown_command",
      message: `Unknown command "${command}".`,
      hint,
      retryable: false
    };
  }

  const rawSubcommand = argv[1];
  if (!rawSubcommand || rawSubcommand.startsWith("-")) return undefined;
  const subcommands = subcommandsFor(command, registry);
  if (subcommands.length === 0) return undefined;
  if (registry.includes(commandVariant)) return undefined;
  const suggestion = nearestCommand(rawSubcommand, subcommands);
  return {
    code: "unknown_command",
    message: `Unknown subcommand "${rawSubcommand}" for "${command}".`,
    hint: suggestion
      ? `Did you mean 'hub ${command} ${suggestion}'? Run 'hub ${command} --help' for valid subcommands.`
      : `Run 'hub ${command} --help' for valid subcommands.`,
    retryable: false
  };
}

/**
 * `cause` is what makes this envelope actionable. Without it the caller gets only the generic
 * headline and a diagnostic code, which is how a `facet receipts table tool_call_receipts`
 * timeout became indistinguishable from a real outage. Callers in a catch block MUST pass the
 * error they caught — the parameter is optional only for the handful of call sites that
 * genuinely have no cause object.
 */
export function backendUnavailableProblem(diagnosticRef?: string, cause?: unknown): CliProblem {
  const problem: CliProblem = {
    code: "backend_unavailable",
    message: BACKEND_UNAVAILABLE_MESSAGE,
    hint: BACKEND_RETRY_HINT,
    retryable: false,
    ...(diagnosticRef ? { diagnosticRef } : {})
  };
  return normalizeCliProblem(problem, cause === undefined ? problem : cause);
}

/**
 * Which authority disagreed, so `stale_binding` stops being a catch-all. Without this the
 * envelope could not distinguish "your --workspace flag contradicts .serai/config.json" from
 * "the bound scope no longer exists in the hub", and `hub connect` was the only advice on offer
 * — useless for the flag case, where dropping the flag is the actual fix.
 */
export interface StaleBindingMismatch {
  /** repo-binding: flag vs `.serai/config.json`. token-claim: binding vs durable agent token.
   *  scope-lookup: the bound scope did not resolve against the backend. */
  source: "repo-binding" | "token-claim" | "scope-lookup";
  field: "workspace" | "project";
  /** What the caller (or the repo binding, on the token-claim leg) asserted. */
  observed?: string;
  /** What the authority resolved. Absent on scope-lookup: nothing resolved. */
  expected?: string;
}

const STALE_BINDING_MESSAGE = "The repository binding does not resolve to an available hub scope.";
const STALE_BINDING_HINT = "Run 'hub connect' to refresh the repository binding.";

function staleBindingNarrative(mismatch: StaleBindingMismatch): { message: string; hint: string } {
  const observed = mismatch.observed ?? "<unset>";
  const expected = mismatch.expected ?? "<unset>";
  switch (mismatch.source) {
    case "repo-binding":
      return {
        message: `--${mismatch.field} ${observed} conflicts with the repository binding (.serai/config.json) ${mismatch.field} ${expected}.`,
        hint: `Drop --${mismatch.field} (the repository binding is authoritative here), or run 'hub connect' to rebind this repository.`
      };
    case "token-claim":
      return {
        message: `The repository binding (.serai/config.json) ${mismatch.field} ${observed} conflicts with the durable agent token ${mismatch.field} ${expected}.`,
        hint: `Run 'hub connect' to rebind this repository to ${expected}, or enroll a token for ${observed}.`
      };
    case "scope-lookup":
      return {
        message: `The repository binding ${mismatch.field} ${observed} does not resolve to an available hub scope.`,
        hint: `The ${mismatch.field} was deleted, renamed, or lives in another workspace. Run 'hub connect' to refresh the repository binding.`
      };
  }
}

export function staleBindingProblem(mismatch?: StaleBindingMismatch): CliProblem {
  if (!mismatch) {
    return {
      code: "stale_binding",
      message: STALE_BINDING_MESSAGE,
      hint: STALE_BINDING_HINT,
      retryable: false
    };
  }
  const narrative = staleBindingNarrative(mismatch);
  return {
    code: "stale_binding",
    message: narrative.message,
    hint: narrative.hint,
    retryable: false,
    mismatch: {
      source: mismatch.source,
      field: mismatch.field,
      ...(mismatch.observed ? { observed: mismatch.observed } : {}),
      ...(mismatch.expected ? { expected: mismatch.expected } : {})
    }
  };
}

/**
 * The scope-lookup leg in a process with no store configured (#330): there every lookup fails, so
 * the binding is not known to be stale and `hub connect` cannot fix it. Same code and mismatch as
 * `staleBindingProblem`; only the narrative names the unset store, as the hook path does.
 */
export function unsetStoreBindingProblem(
  mismatch: StaleBindingMismatch,
  options: { noSurfaceSelectedStore?: boolean } = {}
): CliProblem {
  if (options.noSurfaceSelectedStore) {
    return {
      ...staleBindingProblem(mismatch),
      message: "The repository binding cannot be verified because no durable store was selected for this surface-less command.",
      hint: "Pass --surface <surface> to select that surface's recorded local store, or explicitly configure SERAI_STORE_MODE and SERAI_STORE_PATH (or Supabase credentials).",
      retryable: false
    };
  }
  return {
    ...staleBindingProblem(mismatch),
    message:
      `The repository binding ${mismatch.field} ${mismatch.observed ?? "<unset>"} cannot be verified: no durable store is configured in this process ` +
      "(runtime backend: in-memory; SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_* are unset here), so the binding is not known to be stale.",
    hint:
      "Run the command from an environment that carries the store configuration this repository was connected with " +
      "(SERAI_STORE_MODE and SERAI_STORE_PATH for a local store, or SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY). " +
      "Re-running 'hub connect' does not fix an unset store."
  };
}

/**
 * The same unset store when the enrollment cache is cold (#330): the token resolves to nothing, so
 * the run stops at the workspace check before the scope lookup. Same code and fields as the
 * `UnknownWorkspaceError` envelope; the message and hint are `unsetStoreBindingProblem`'s.
 */
export function unsetStoreWorkspaceProblem(
  workspaceId: string,
  availableWorkspaces: string[],
  options: { noSurfaceSelectedStore?: boolean } = {}
): CliProblem {
  const { message, hint } = unsetStoreBindingProblem(
    { source: "scope-lookup", field: "workspace", observed: workspaceId },
    options
  );
  return { code: "unknown_workspace", message, hint, retryable: false, workspaceId, availableWorkspaces };
}

/**
 * The hint for `unknown_workspace` in a process with no store configured (#423): there no
 * workspace resolves, so this one is not known to be missing and `hub connect` cannot fix it. The
 * problem keeps its code, message and fields; only the hint is added, the same narrative as
 * `unsetStoreBindingProblem`. The caller decides with `hasNoConfiguredStore`, not with an empty
 * workspace list: a configured store that holds no workspaces yet is a different condition.
 */
export const UNSET_STORE_UNKNOWN_WORKSPACE_HINT =
  "No durable store is configured in this process (runtime backend: in-memory; SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_* are unset here), " +
  "so no workspace can be resolved and this one is not known to be missing. " +
  "Run the command from an environment that carries the store configuration this repository was connected with " +
  "(SERAI_STORE_MODE and SERAI_STORE_PATH for a local store, or SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY). " +
  "Re-running 'hub connect' does not fix an unset store.";

/**
 * A blank `--workspace ""` / `--project ""` is a MISSING ARGUMENT, not a stale binding. The
 * classic one-line shell rake (`VAR=$(...) hub … --workspace "$VAR"`) expands to empty, and
 * `flagWasProvided` reads argv, so the empty value used to reach the binding comparison and
 * come back as `stale_binding` — sending callers to `hub connect`, which cannot fix an
 * empty flag.
 */
export function missingArgumentValueProblem(flag: string): CliProblem {
  return {
    code: "missing_or_empty_argument",
    message: `--${flag} was passed with an empty value.`,
    hint: `Pass a real ${flag} id (--${flag} <id>), or omit --${flag} to use the repository binding. Shell gotcha: 'VAR=$(...) hub … --${flag} "$VAR"' on ONE line expands to empty — separate the assignment with ';'.`,
    retryable: false,
    flag
  };
}

export function bindingProblemFromCause(error: unknown): CliProblem {
  const safeError = safeDataRecord(error) ?? safeCliErrorMessage(error);
  if (!isTransientInfrastructureError(safeError)) return asCliProblem(error);
  return backendUnavailableProblem(diagnosticRefFrom(safeError), error);
}

export function truncatedIdHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim();
  if (candidate.length >= 36 || !/^[0-9a-f-]{8,35}$/i.test(candidate)) return undefined;
  return "This looks truncated — pass the full UUID.";
}

export function truncatedIdHintFromFlags(flags: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(flags)) {
    if (key === "id" || key.endsWith("Id") || key === "approval" || key === "receipt") {
      const hint = truncatedIdHint(value);
      if (hint) return hint;
    }
  }
  return undefined;
}

export function asCliProblem(
  error: unknown,
  options: { code?: string; hint?: string; retryable?: boolean; diagnosticRef?: string; localOnly?: boolean } = {}
): CliProblem {
  // A typed problem keeps its own code and hint. For a local-only verb it must also stay out of
  // the transient classifier, which would otherwise read its message (and its cause) as an outage.
  if (error instanceof CliProblemError) {
    return options.localOnly
      ? normalizeCliProblem({ ...error.problem, transient: false })
      : normalizeCliProblem(error.problem, error.cause ?? error.problem);
  }
  const safeRecord = safeDataRecord(error);
  if (safeRecord?.problem && typeof safeRecord.problem === "object") {
    const problem = safeRecord.problem as Record<string, unknown>;
    if (typeof problem.code === "string" && typeof problem.message === "string") {
      return options.localOnly
        ? normalizeCliProblem({ ...(problem as CliProblem), transient: false })
        : normalizeCliProblem(problem as CliProblem, error);
    }
  }
  // Typed domain errors carry their own stable code plus structured data fields
  // (FleetCompletionContractViolationError.problems/requiredShape, point-op envelopes...).
  // Rebuilding the envelope must not lose them — preserve the code and spread data
  // fields top-level so pre-CliProblem consumers keep their shape.
  const record = safeRecord;
  const ownCode = record && typeof record.code === "string" && record.code.trim() ? record.code : undefined;
  const extras: Record<string, unknown> = {};
  if (record) {
    for (const [key, value] of Object.entries(record)) {
      if (
        key === "code" ||
        key === "message" ||
        key === "name" ||
        key === "stack" ||
        key === "durableWrite" ||
        key === "committed" ||
        key === "reconcile" ||
        key === "safeToRetry" ||
        key === "idempotencyKey" ||
        key === "retryWith" ||
        key === "deferred" ||
        key === "outboxSeq" ||
        key === "outboxReconciliation" ||
        key === "capacitySpill"
      ) continue;
      if (typeof value === "function") continue;
      extras[key] = value;
    }
  }
  return normalizeCliProblem({
    ...extras,
    code: options.code ?? ownCode ?? "command_error",
    message: safeCliErrorMessage(error),
    ...(options.hint ? { hint: options.hint } : {}),
    retryable: false,
    ...(options.diagnosticRef ? { diagnosticRef: options.diagnosticRef } : {}),
    ...(options.localOnly ? { transient: false } : {})
  }, options.localOnly ? undefined : error);
}

/**
 * A failure of a verb that works on local cache files only and never reaches the hub backend
 * (`cache triage-outbox`, `cache redrive-dlq`, `store-backup`, `store-migrate`). The transient classifier reads the message, so a
 * refusal that merely contains "timeout" or a number such as a pid of 503 would be rewritten to
 * "backend temporarily unavailable — retry": wrong for a local refusal, and it would hide the
 * manual recovery steps a failed rollback prints. Such a failure keeps the handler's own message
 * and stays non-retryable; `transient: false` is the classifier's own override and makes the
 * renderer keep it.
 */
export function localOnlyCliProblem(error: unknown, options: { code?: string } = {}): CliProblem {
  if (error instanceof SupabaseImportRefusalError) {
    return normalizeCliProblem({ code: options.code ?? "store_import_failed", message: error.publicMessage, retryable: false, transient: false });
  }
  const problem = asCliProblem(error, options);
  if (!problem.retryable) return problem;
  // Rebuilt without the classifier, so the handler's structured fields (stages, path...) survive.
  return asCliProblem(error, { code: options.code ?? "command_error", localOnly: true });
}

export function cliProblemFromPayload(payload: unknown): CliProblem | undefined {
  const payloadRecord = safeDataRecord(payload);
  if (!payloadRecord) return undefined;
  const error = payloadRecord.error;
  if (!error) return undefined;
  if (typeof error === "string") {
    return normalizeCliProblem({ code: "command_error", message: error, retryable: false }, error);
  }
  const record = safeDataRecord(error);
  if (!record || typeof record.message !== "string") return undefined;
  // Handlers return structured error envelopes (completion-contract problems/requiredShape,
  // point-op state fields...). Normalizing into CliProblem must not flatten them away.
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (
      key === "code" ||
      key === "message" ||
      key === "hint" ||
      key === "retryable" ||
      key === "diagnosticRef" ||
      key === "durableWrite" ||
      key === "committed" ||
      key === "reconcile" ||
      key === "safeToRetry" ||
      key === "idempotencyKey" ||
      key === "retryWith" ||
      key === "deferred" ||
      key === "outboxSeq" ||
      key === "outboxReconciliation" ||
      key === "capacitySpill"
    ) continue;
    extras[key] = value;
  }
  return normalizeCliProblem({
    ...extras,
    code: typeof record.code === "string" ? record.code : "command_error",
    message: String(record.message),
    ...(typeof record.hint === "string" ? { hint: record.hint } : {}),
    retryable: false,
    ...(typeof record.diagnosticRef === "string" ? { diagnosticRef: record.diagnosticRef } : {})
  } as CliProblem, record);
}

export function attachCliBackend(payload: unknown, backend: CliBackend): unknown {
  const safe = redactAgentVisibleValue(payload);
  if (safe && typeof safe === "object" && !Array.isArray(safe)) {
    return { ...(safe as Record<string, unknown>), backend };
  }
  return { result: safe, backend };
}

export function renderCliProblem(
  problem: CliProblem,
  options: {
    json: boolean;
    write?: (output: string) => void;
    setExitCode?: (code: number) => void;
    decorateJsonPayload?: (payload: { error: CliProblem }) => unknown;
  }
): string {
  const normalized = normalizeCliProblem(problem);
  const decorated = options.decorateJsonPayload?.({ error: normalized }) ?? { error: normalized };
  const safeDecorated = redactAgentVisibleValue({
    ...(decorated && typeof decorated === "object" && !Array.isArray(decorated) ? decorated : { error: normalized }),
    failure: cliProblemFailure(normalized)
  });
  const output = options.json
    ? JSON.stringify(safeDecorated)
    : [normalized.message, normalized.hint ? `fix: ${normalized.hint}` : undefined].filter(Boolean).join("\n");
  (options.setExitCode ?? ((code) => { process.exitCode = code; }))(1);
  (options.write ?? ((text) => { process.stderr.write(`${text}\n`); }))(output);
  return output;
}
