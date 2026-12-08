import type { BenchTraceCollector } from "./bench-trace/types.js";
import { resolvedTuningSnapshotIdentity } from "./tuning/validate.js";
import type { HubTuning, ResolvedTuningSnapshotIdentity } from "./tuning/types.js";
import type { HookEvaluationInput } from "./types.js";

export type HookTuningConsumer =
  | "postcompact-context"
  | "session-context-and-host-plan"
  | "prompt-context-and-host-plan"
  | "stop-closeout"
  | "precompact-skill-forge"
  | "pretool-failure-precedent"
  | "posttool-failure-precedent";

export type HookEvaluationMode = "full" | "decision-only";

export interface HookFailurePrecedentPlan {
  eventName: "PreToolUse" | "PostToolUse";
  canonicalToolName: string;
}

export interface HookEvaluationPlan {
  input: HookEvaluationInput;
  mode: HookEvaluationMode;
  tuningNeed:
    | { kind: "none" }
    | { kind: "consume"; consumers: readonly HookTuningConsumer[] };
  failurePrecedent?: HookFailurePrecedentPlan;
}

export interface OwnedResolvedTuningSnapshot {
  /** An invocation-private, recursively frozen clone. Never the resolver/store object. */
  value: HubTuning;
  identity: ResolvedTuningSnapshotIdentity;
}

export type HookExecutionContext = {
  plan: HookEvaluationPlan;
  tuning:
    | { kind: "not-consumed" }
    | ({ kind: "resolved"; consumers: readonly HookTuningConsumer[] } & OwnedResolvedTuningSnapshot);
  benchTrace?: BenchTraceCollector;
};

function clonePlainValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clonePlainValue(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, clonePlainValue(item)])
    ) as T;
  }
  return value;
}

function freezeDeep<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
  return Object.freeze(value);
}

/**
 * Own the resolver output without freezing or retaining a shared store/cache object.
 * Identity is derived only after the invocation-private clone is recursively frozen.
 */
export function ownResolvedTuningSnapshot(tuning: HubTuning): OwnedResolvedTuningSnapshot {
  const value = freezeDeep(clonePlainValue(tuning));
  return { value, identity: resolvedTuningSnapshotIdentity(value) };
}

export function createHookExecutionContext(
  plan: HookEvaluationPlan,
  resolvedTuning?: HubTuning,
  benchTrace?: BenchTraceCollector
): HookExecutionContext {
  if (plan.tuningNeed.kind === "none") {
    return { plan, tuning: { kind: "not-consumed" }, ...(benchTrace ? { benchTrace } : {}) };
  }
  if (!resolvedTuning) throw new Error("Hook evaluation plan requires a resolved tuning snapshot.");
  return {
    plan,
    tuning: {
      kind: "resolved",
      consumers: plan.tuningNeed.consumers,
      ...ownResolvedTuningSnapshot(resolvedTuning)
    },
    ...(benchTrace ? { benchTrace } : {})
  };
}

export function withHookBenchTrace(
  context: HookExecutionContext,
  benchTrace: BenchTraceCollector | undefined
): HookExecutionContext {
  return benchTrace ? { ...context, benchTrace } : context;
}

export function hookExecutionTuning(context: HookExecutionContext): HubTuning | undefined {
  return context.tuning.kind === "resolved" ? context.tuning.value : undefined;
}
