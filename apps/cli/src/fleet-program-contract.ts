import { isProxy } from "node:util/types";
import type {
  ConductorAnswerRule,
  ConductorEvent,
  ConductorGateRule,
  ConductorJournalEntry,
  ConductorLaneSeed,
  ConductorState,
  HubDataset,
  JoinPolicy,
} from "@serai/core";
import {
  CONDUCTOR_MAX_ANSWER_CHARS,
  CONDUCTOR_MAX_GATE_COMMAND_CHARS,
  expandFleetLaneOwnershipBundles
} from "@serai/core";

/**
 * Fleet program contract (conductor-v2 P1).
 *
 * A fleet program is a committed ESM module (`fleets/<campaign>/program.mjs`) executed by the
 * conductor daemon. The program owns control flow; every unit of reasoning is
 * a governed GPT-5.6-Sol lane. The conductor executes declarations and never
 * improvises: anything outside the declared space escalates.
 *
 * Determinism contract for program authors:
 * - `lane()/gate()/integrate()` calls are cached by (callIndex, specHash) in
 *   the conductor journal; resume re-executes the module and replays the
 *   longest unchanged prefix from the cache.
 * - Programs must therefore be deterministic: no Date.now()/Math.random()
 *   deciding whether or in which order primitives are called. Vary content via
 *   `args` instead.
 */

export interface FleetProgramMeta {
  name: string;
  description?: string;
  profile?: string;
  /** Fan-out policy declared before the first lane is delegated. Default "all". */
  joinPolicy?: JoinPolicy;
  /**
   * Declare whether this checked-in program can mutate the invoking checkout or
   * another durable git target. Integration programs cannot use ordinary
   * `gate()` shell execution; they must use a governed integration primitive.
   */
  mutation?: "none" | "integration";
}

export interface FleetProgramModule {
  meta?: FleetProgramMeta;
  default: (ctx: FleetProgramContext) => Promise<unknown>;
}

export interface FleetProgramLaneSpec {
  /** Stable lane id; defaults to `lane-c<callIndex>`. Unique per program run. */
  laneId?: string;
  /** Lane role preset (executor, code-reviewer, gate-reviewer, planner, momus, ...). Default "executor". */
  role?: string;
  /** Reasoning tier for the spawn template. Default: the run's --reasoning. */
  tier?: string;
  /** Model for the spawn template. Default: the run's --model. */
  model?: string;
  /** Provider/model/tier adapter. Explicit values override role/category presets. */
  providerAdapter?: string;
  /** Full lane brief — becomes the lane prompt. Required, non-empty after trim. */
  brief: string;
  /** Writable path claims. Required for writable roles; omit/empty for read-only roles. */
  claims?: string[];
  /** Named, deterministic claim sets expanded before delegation; never inferred from prose. */
  ownershipBundles?: string[];
  /** Per-lane declared answer table: exact question text -> answer (trim-then-strict-equality). */
  answers?: Record<string, string>;
  /** Completion gate, run in the lane worktree after a succeeded completion. */
  gate?: string | { command: string; timeoutMinutes?: number };
  /** Fleet category label. Default: the program meta name. */
  category?: string;
  /** Actor assigned to the lane task (question routing). Default: the group actorId. */
  assignedActor?: string;
  /** Merged into the delegated task metadata. */
  metadata?: Record<string, unknown>;
}

export interface FleetProgramLaneResult {
  laneId: string;
  taskId: string;
  /** Immutable normalized lane claims copied from the declaration that produced this result. */
  claims: string[];
  runId?: string;
  /** Immutable lane mutation posture copied from the conductor settlement state. */
  readOnly?: boolean;
  laneStatus: "settled" | "quarantined";
  runStatus?: "succeeded" | "failed" | "blocked" | "cancelled";
  respawnCount: number;
  gate?: { command: string; exitCode: number };
  /** Completion summary lifted from the hub task row at settlement (best-effort). */
  summary?: string;
  /** Canonical verifier verdict lifted only from safeResult.reviewDecision. */
  reviewDecision?: string;
  /**
   * The lane's own safeResult.verificationStatus, lifted verbatim when present. Integration refuses
   * any present value other than `passed`, whatever reviewDecision says (issue #189).
   */
  verificationStatus?: unknown;
  /** Program-specific criterion reviews, preserved from canonical safeResult.
   * Programs must validate the complete value against their selected contract. */
  acceptanceReviews?: unknown;
  evidenceRefs?: string[];
  /** Immutable writable-lane head captured when the lane settles and journaled with this result. */
  headSha?: string;
  /** Ordered immutable commit set from the fleet base through `headSha`. */
  commits?: string[];
  /** Canonical executor task ids named by a reviewer safe result. */
  reviewedTaskIds?: string[];
  /** Canonical reviewed head per executor task id, lifted from safeResult.reviewedHeads. */
  reviewedHeads?: Record<string, string>;
  quarantineReason?: string;
}

export interface FleetProgramReviewBinding {
  executorLaneId: string;
  reviewerLaneId: string;
}

export interface FleetProgramIntegrateOptions {
  /** Pick order. P1 supports "completion" only (settledAt ascending, laneId tiebreak). */
  order?: "completion";
  /** Conflict handling. P1 supports "escalate" only. */
  conflict?: "escalate";
  /** Require joinFanout fleet verification before inspecting or picking commits. `false` is rejected. */
  join?: boolean;
  /** Must match meta.joinPolicy, which is declared before lane creation. Default "all". */
  joinPolicy?: JoinPolicy;
  /** Exact writable program lanes authorized for integration. */
  lanes: string[];
  /** Typed reviewer-to-executor bindings validated against journaled lane results. */
  reviews: FleetProgramReviewBinding[];
  /**
   * Optional custom integration command. It runs only after canonical join,
   * typed review authorization, and immutable lane-head verification.
   */
  custom?: { command: string; timeoutMinutes?: number };
}

export interface FleetProgramIntegrateResult {
  picked: Array<{ laneId: string; commits: string[] }>;
  skipped: Array<{ laneId: string; reason: string }>;
  joined: boolean;
  customCommand?: { exitCode: number };
  /** Set when a conflict or join failure escalated instead of completing. */
  escalated?: string;
}

export interface FleetProgramCommandOptions {
  cwd?: string;
  timeoutMinutes?: number;
}

export interface FleetProgramReportSpec {
  /** Stable file slug under the run-owned reports directory. */
  name: string;
  /** Bounded JSON-tree report content. The host redacts it and accepts no shell command. */
  data: Record<string, unknown>;
}

export interface FleetProgramContext {
  lane(spec: FleetProgramLaneSpec): Promise<FleetProgramLaneResult>;
  /** Concurrency-limited (governor budget); a rejected thunk resolves to null. */
  parallel<T>(thunks: ReadonlyArray<() => Promise<T>>): Promise<Array<T | null>>;
  /** No barrier between stages; a throwing stage drops the item to null. */
  pipeline(
    items: readonly unknown[],
    ...stages: Array<(prev: unknown, item: unknown, index: number) => Promise<unknown> | unknown>
  ): Promise<unknown[]>;
  /** Announce a program phase (journaled + checkpointed). Fire-and-forget. */
  phase(name: string): void;
  /** Verification-only shell effect. Disabled for programs declaring integration mutation. */
  gate(command: string, opts?: FleetProgramCommandOptions): Promise<{ exitCode: number }>;
  /** Structured report effect. The runtime persists data without executing a shell. */
  report(spec: FleetProgramReportSpec): Promise<{ path: string; timelineRecorded: boolean }>;
  integrate(opts: FleetProgramIntegrateOptions): Promise<FleetProgramIntegrateResult>;
  /** Declare the program blocked on a human/orchestrator decision. Ends the run as halted. */
  escalate(reason: string): void;
  log(message: string): void;
  args?: unknown;
  group: { fanOutGroupId: string; workspaceId: string; projectId?: string };
  budget: { recommendedMaxConcurrent: number; profile: string };
}

/** Normalized, hashable form of a lane call — the unit the journal cache keys on. */
export interface NormalizedProgramLaneSpec {
  laneId: string;
  role: string;
  tier?: string;
  model?: string;
  providerAdapter?: string;
  brief: string;
  claims: string[];
  ownershipBundles?: string[];
  answers: ConductorAnswerRule[];
  gate?: ConductorGateRule;
  category?: string;
  assignedActor?: string;
  metadata?: Record<string, unknown>;
}

export interface FleetProgramDelegationSeed {
  callIndex: number;
  spec: NormalizedProgramLaneSpec;
  programPhase?: string;
}

export interface FleetProgramDelegationBinding {
  laneId: string;
  taskId: string;
  runId?: string;
}

/**
 * The seam between the program runner (pure control flow) and the conductor
 * daemon (host). The daemon implements these against the live store, manifest,
 * journal, and process table; tests implement them with fakes.
 */
export interface FleetProgramHooks {
  /**
   * Delegate lanes under the group's fanOutGroupId (idempotencyKey
   * `fleet-program:<group>:call-<callIndex>:<specHash>` per seed), flush the
   * store, append rendered lanes to the manifest, and apply a `lanes-added`
   * conductor event carrying the seeds' answers/gate/programPhase.
   * Returns per-lane bindings plus the batch parent run id.
   */
  delegateLanes(
    seeds: FleetProgramDelegationSeed[],
    joinPolicy?: JoinPolicy,
  ): Promise<{ bindings: FleetProgramDelegationBinding[]; parentRunId?: string }>;
  /** Provision the lane worktree asynchronously (never block the daemon loop). */
  provisionLane(laneId: string): Promise<{ exitCode: number }>;
  /** Spawn the lane process (staggered daemon-side) and apply `lane-spawned`. */
  spawnLane(laneId: string): Promise<void>;
  /** Resolve when the lane reaches a terminal status; immediate if already terminal. */
  waitForLaneTerminal(laneId: string): Promise<void>;
  applyEvent(event: ConductorEvent): Promise<void>;
  getState(): ConductorState;
  snapshot(): HubDataset;
  journal(entry: ConductorJournalEntry): void;
  runCommand(
    command: string,
    opts: {
      cwd?: string;
      timeoutMs: number;
      effect: "verification" | "integration";
    },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Resolve one writable lane's immutable git head and ordered base-relative commit set. */
  inspectLaneCommits(input: {
    laneId: string;
    worktreePath: string;
    baseCommit: string;
    /** Literal file claims or recursive directory claims ending in `/**`. */
    claims: string[];
  }): Promise<{ headSha: string; commits: string[] }>;
  /** Persist one structured report beneath the run-owned cache directory. */
  publishReport(spec: FleetProgramReportSpec): Promise<{ path: string; timelineRecorded: boolean }>;
  /** Canonical verifier join. A failed/rejected verification throws. */
  joinFanout(input: {
    runId: string;
    joinPolicy: JoinPolicy;
    requireFleetVerification: boolean;
  }): Promise<{ winnerTaskId?: string; winnerTaskIds?: string[] }>;
  now(): string;
}

export class FleetProgramSpecError extends Error {}

const MAX_BRIEF_CHARS = 65_536;
const MAX_CLAIMS = 64;
const MAX_ANSWER_RULES_PER_LANE = 20;
export const MAX_PROGRAM_REPORT_BYTES = 256 * 1024;
const MAX_PROGRAM_REPORT_DEPTH = 32;
const MAX_PROGRAM_REPORT_VALUES = 8_192;
const MAX_PROGRAM_REPORT_ARRAY_ITEMS = 4_096;

function reportPayloadError(detail: string): FleetProgramSpecError {
  return new FleetProgramSpecError(`report: data ${detail}`);
}

/**
 * Prove that program report data is a bounded JSON tree before any recursive
 * sanitizer or canonical hasher sees it. Programs are trusted repository code,
 * but this boundary still must not turn a cycle, exotic object, or enormous
 * string into an unbounded daemon recursion/allocation.
 */
export function assertProgramReportData(
  data: unknown,
): asserts data is Record<string, unknown> {
  if (
    typeof data !== "object" ||
    data === null
  ) {
    throw reportPayloadError("must be a plain object");
  }
  if (isProxy(data)) throw reportPayloadError("contains a proxy");
  if (
    Array.isArray(data) ||
    (Object.getPrototypeOf(data) !== Object.prototype && Object.getPrototypeOf(data) !== null)
  ) {
    throw reportPayloadError("must be a plain object");
  }

  const seen = new WeakSet<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: data, depth: 0 }];
  let scheduledValueCount = 1;
  let conservativeBytes = 2;

  const addBytes = (bytes: number): void => {
    conservativeBytes += bytes;
    if (conservativeBytes > MAX_PROGRAM_REPORT_BYTES) {
      throw reportPayloadError(`exceeds ${MAX_PROGRAM_REPORT_BYTES} UTF-8 bytes`);
    }
  };

  const reserveValue = (): void => {
    scheduledValueCount += 1;
    if (scheduledValueCount > MAX_PROGRAM_REPORT_VALUES) {
      throw reportPayloadError(`exceeds ${MAX_PROGRAM_REPORT_VALUES} values`);
    }
  };

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.depth > MAX_PROGRAM_REPORT_DEPTH) {
      throw reportPayloadError(`exceeds depth ${MAX_PROGRAM_REPORT_DEPTH}`);
    }

    const value = current.value;
    if (value === null) {
      addBytes(4);
      continue;
    }
    switch (typeof value) {
      case "string":
        // Bound the raw UTF-8 tree before sanitizing. The host separately
        // enforces the exact post-redaction serialized size because escaping
        // can expand control characters.
        addBytes(Buffer.byteLength(value, "utf8") + 2);
        continue;
      case "boolean":
        addBytes(5);
        continue;
      case "number":
        if (!Number.isFinite(value)) {
          throw reportPayloadError("contains a non-finite number");
        }
        addBytes(32);
        continue;
      case "bigint":
      case "function":
      case "symbol":
      case "undefined":
        throw reportPayloadError(`contains unsupported ${typeof value}`);
      case "object":
        break;
      default:
        throw reportPayloadError("contains an unsupported value");
    }

    const object = value as object;
    if (isProxy(object)) {
      throw reportPayloadError("contains a proxy");
    }
    if (seen.has(object)) {
      throw reportPayloadError("must be an acyclic JSON tree without repeated object references");
    }
    seen.add(object);

    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw reportPayloadError("contains a non-plain array");
      }
      if (value.length > MAX_PROGRAM_REPORT_ARRAY_ITEMS) {
        throw reportPayloadError(`array exceeds ${MAX_PROGRAM_REPORT_ARRAY_ITEMS} items`);
      }
      if (Object.hasOwn(value, "map")) {
        throw reportPayloadError("contains a custom array map");
      }
      let populatedIndexes = 0;
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) {
          if (key in value) {
            throw reportPayloadError("contains an inherited array index");
          }
          continue;
        }
        if (!descriptor.enumerable || !("value" in descriptor)) {
          throw reportPayloadError("contains an accessor or non-enumerable array value");
        }
        populatedIndexes += 1;
        reserveValue();
        pending.push({ value: descriptor.value, depth: current.depth + 1 });
      }
      // JSON serialization ignores custom array keys, but the safe-envelope
      // sanitizer historically rejects enumerable ones. Enumerate without
      // materializing a complete key array and never read their values.
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length) continue;
        throw reportPayloadError("contains a custom array property");
      }
      addBytes(2 + Math.max(0, value.length - 1) + ((value.length - populatedIndexes) * 4));
      continue;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw reportPayloadError("contains a non-plain object");
    }
    let ownKeyCount = 0;
    addBytes(2);
    // for..in gives us a bounded, incremental walk. Symbols and non-enumerable
    // properties are intentionally ignored because both JSON serialization and
    // buildSafeEnvelope ignore them.
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      ownKeyCount += 1;
      if (ownKeyCount > 1) addBytes(1);
      if (key === "__proto__") {
        throw reportPayloadError("contains an unsafe key");
      }
      reserveValue();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) {
        throw reportPayloadError("contains an unstable property");
      }
      if (!descriptor.enumerable || !("value" in descriptor)) {
        throw reportPayloadError("contains an accessor or non-enumerable property");
      }
      addBytes(Buffer.byteLength(key, "utf8") + 3);
      pending.push({ value: descriptor.value, depth: current.depth + 1 });
    }
  }
}

/**
 * Validate and normalize a lane spec. Throws FleetProgramSpecError with a
 * stable message on any violation — the runner surfaces these verbatim.
 */
export function normalizeProgramLaneSpec(
  spec: FleetProgramLaneSpec,
  callIndex: number,
  defaults?: { category?: string; assignedActor?: string },
): NormalizedProgramLaneSpec {
  if (!spec || typeof spec !== "object") {
    throw new FleetProgramSpecError(`lane call ${callIndex}: spec must be an object`);
  }
  const brief = typeof spec.brief === "string" ? spec.brief.trim() : "";
  if (!brief) throw new FleetProgramSpecError(`lane call ${callIndex}: brief is required`);
  if (brief.length > MAX_BRIEF_CHARS) {
    throw new FleetProgramSpecError(`lane call ${callIndex}: brief exceeds ${MAX_BRIEF_CHARS} chars`);
  }
  const laneId = (spec.laneId ?? `lane-c${callIndex}`).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(laneId)) {
    throw new FleetProgramSpecError(`lane call ${callIndex}: laneId must be alphanumeric/dash, <=64 chars`);
  }
  if (
    spec.providerAdapter !== undefined
    && (typeof spec.providerAdapter !== "string" || !spec.providerAdapter.trim())
  ) {
    throw new FleetProgramSpecError(`lane call ${callIndex}: providerAdapter must be a non-empty string`);
  }
  const ownershipBundles = (spec.ownershipBundles ?? []).map((bundle) => String(bundle).trim()).filter(Boolean);
  let claims: string[];
  try {
    claims = expandFleetLaneOwnershipBundles(ownershipBundles, spec.claims ?? []);
  } catch (error) {
    throw new FleetProgramSpecError(
      `lane call ${callIndex}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (claims.length > MAX_CLAIMS) {
    throw new FleetProgramSpecError(`lane call ${callIndex}: more than ${MAX_CLAIMS} claims`);
  }
  const answerEntries = Object.entries(spec.answers ?? {});
  if (answerEntries.length > MAX_ANSWER_RULES_PER_LANE) {
    throw new FleetProgramSpecError(
      `lane call ${callIndex}: more than ${MAX_ANSWER_RULES_PER_LANE} answer rules`,
    );
  }
  const answers: ConductorAnswerRule[] = answerEntries.map(([questionEquals, answer]) => {
    const q = questionEquals.trim();
    const a = String(answer).trim();
    if (!q || !a) throw new FleetProgramSpecError(`lane call ${callIndex}: empty answer rule`);
    if (q.length > CONDUCTOR_MAX_ANSWER_CHARS || a.length > CONDUCTOR_MAX_ANSWER_CHARS) {
      throw new FleetProgramSpecError(
        `lane call ${callIndex}: answer rule exceeds ${CONDUCTOR_MAX_ANSWER_CHARS} chars`,
      );
    }
    return { questionEquals: q, answer: a };
  });
  let gate: ConductorGateRule | undefined;
  if (spec.gate !== undefined) {
    const raw = typeof spec.gate === "string" ? { command: spec.gate } : spec.gate;
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) throw new FleetProgramSpecError(`lane call ${callIndex}: gate command is empty`);
    if (command.length > CONDUCTOR_MAX_GATE_COMMAND_CHARS) {
      throw new FleetProgramSpecError(
        `lane call ${callIndex}: gate command exceeds ${CONDUCTOR_MAX_GATE_COMMAND_CHARS} chars`,
      );
    }
    gate = { command, ...(raw.timeoutMinutes !== undefined ? { timeoutMinutes: raw.timeoutMinutes } : {}) };
  }
  return {
    laneId,
    role: (spec.role ?? "executor").trim() || "executor",
    ...(spec.tier !== undefined ? { tier: spec.tier } : {}),
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.providerAdapter !== undefined ? { providerAdapter: spec.providerAdapter.trim() } : {}),
    brief,
    claims,
    ownershipBundles,
    answers,
    ...(gate ? { gate } : {}),
    ...(spec.category !== undefined ? { category: spec.category } : defaults?.category ? { category: defaults.category } : {}),
    ...(spec.assignedActor !== undefined
      ? { assignedActor: spec.assignedActor }
      : defaults?.assignedActor
        ? { assignedActor: defaults.assignedActor }
        : {}),
    ...(spec.metadata !== undefined ? { metadata: spec.metadata } : {}),
  };
}

/** Conductor lane seed for a normalized program lane (feeds `lanes-added`). */
export function conductorSeedForProgramLane(
  normalized: NormalizedProgramLaneSpec,
  binding: FleetProgramDelegationBinding,
  programPhase?: string,
): ConductorLaneSeed {
  return {
    laneId: normalized.laneId,
    taskId: binding.taskId,
    ...(binding.runId ? { runId: binding.runId } : {}),
    ...(programPhase ? { programPhase } : {}),
    ...(normalized.answers.length > 0 ? { answers: normalized.answers } : {}),
    ...(normalized.gate ? { gate: normalized.gate } : {}),
  };
}

export function isLaneSuccess(result: FleetProgramLaneResult | null | undefined): boolean {
  return (
    !!result &&
    result.laneStatus === "settled" &&
    result.runStatus === "succeeded" &&
    (!result.gate || result.gate.exitCode === 0)
  );
}
