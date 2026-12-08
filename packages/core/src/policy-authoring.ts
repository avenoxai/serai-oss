import { sha256 } from "./receipt.js";
import { isoInstantToEpochNanos } from "./iso-instant.js";
import {
  createDefaultPolicyBundle,
  getDefaultPolicyEngine,
  mostRestrictiveDecision,
  resolveMatchedRuleIds,
  type PolicyActionFamily,
  type PolicyBundle,
  type PolicyDecision,
  type PolicyDecisionBasis,
  type PolicyEffect,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult,
  type PolicyResourceKind,
  type PolicyRule
} from "./policy.js";
import type { AgentSurface, HubDataset, ResourceScope, SeatRole, UUID } from "./types.js";
export { mostRestrictiveDecision, resolveMatchedRuleIds } from "./policy.js";

/**
 * R08 — Live Cedar Policy Engine (smallest provable slice, per ADR-0016).
 *
 * The DB provisions five policy authoring tables (policy_bundles, policy_rules,
 * policy_test_cases, policy_simulation_runs, policy_decision_events). The runtime
 * hydrates the first two and applies an ACTIVE authored bundle as an add-only deny
 * overlay at both live tool-enforcement sites. Draft/archived bundles remain inert.
 * This module owns that PDP seam and preserves matched-rule identity for receipts.
 */

/** An authored `policy_bundles` row, normalized for the runtime. */
export interface PolicyBundleRecord {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  bundleKey: string;
  name: string;
  version: string;
  namespace: "Vegrun";
  status: "draft" | "active" | "archived";
  cedarSchema?: Record<string, unknown>;
  sourceReceiptId?: UUID;
  createdBy?: UUID;
  createdAt: string;
  updatedAt: string;
}

/** An authored `policy_rules` row, normalized for the runtime. */
export interface PolicyRuleRecord {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  bundleId: UUID;
  ruleKey: string;
  effect: PolicyEffect;
  resourceKind: PolicyResourceKind | "*";
  actionFamily: PolicyActionFamily | "*";
  cedarPolicy: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface SetPolicyBundleStatusInput {
  workspaceId: UUID;
  projectId?: UUID;
  bundleId: UUID;
  status: PolicyBundleRecord["status"];
  updatedAt?: string;
}

/** Scope selector for "which active authored bundle covers this request". */
export interface PolicyBundleScopeInput {
  workspaceId: UUID;
  projectId?: UUID;
}

/**
 * Map an authored `policy_rules` row to the runtime `PolicyRule` shape consumed
 * by the Cedar engine slicer/index. `"*"` resourceKind/actionFamily authored as
 * wildcards become `undefined` (the engine treats an absent facet as wildcard).
 */
export function policyRuleRecordToRule(record: PolicyRuleRecord): PolicyRule {
  return {
    id: record.ruleKey,
    description: typeof record.metadata?.description === "string" ? (record.metadata.description as string) : record.ruleKey,
    effect: record.effect,
    policyText: record.cedarPolicy,
    workspaceId: record.workspaceId,
    projectId: record.scope === "project" ? record.projectId : undefined,
    resourceKinds: record.resourceKind === "*" ? undefined : [record.resourceKind],
    actionFamilies: record.actionFamily === "*" ? undefined : [record.actionFamily],
    metadata: record.metadata
  };
}

/**
 * Pick the single most-specific ACTIVE authored bundle for a scope.
 *
 * Specificity: a project-scoped active bundle (matching workspace + project)
 * wins over a global active bundle for the same workspace. Draft and archived
 * bundles are ignored — they never affect runtime. If multiple candidates tie
 * on specificity, the most recently updated strict instant wins. Equal instants
 * tie by ID; malformed stored timestamps rank below valid ones and tie by ID.
 */
export function selectMostSpecificActiveBundle(
  bundles: PolicyBundleRecord[],
  scope: PolicyBundleScopeInput
): PolicyBundleRecord | undefined {
  const candidates = bundles.filter((bundle) => {
    if (bundle.status !== "active") return false;
    if (bundle.workspaceId !== scope.workspaceId) return false;
    if (bundle.scope === "project") {
      return Boolean(scope.projectId) && bundle.projectId === scope.projectId;
    }
    return true;
  });
  if (candidates.length === 0) return undefined;

  const rank = (bundle: PolicyBundleRecord): number => (bundle.scope === "project" ? 1 : 0);
  return candidates.reduce((best, current) => {
    const bestRank = rank(best);
    const currentRank = rank(current);
    if (currentRank !== bestRank) return currentRank > bestRank ? current : best;
    const bestTime = isoInstantToEpochNanos(best.updatedAt);
    const currentTime = isoInstantToEpochNanos(current.updatedAt);
    if ((currentTime === null) !== (bestTime === null)) return currentTime === null ? best : current;
    if (currentTime !== null && bestTime !== null && currentTime !== bestTime) {
      return currentTime > bestTime ? current : best;
    }
    return current.id > best.id ? current : best;
  });
}

/** The default-deny fallback bundle: matches every Tool execute but contains no permit. */
const DEFAULT_DENY_RULE: PolicyRule = {
  id: "authored.default_deny.no_active_bundle",
  description: "Default-deny: no active authored policy bundle covers this scope.",
  effect: "forbid",
  resourceKinds: ["Tool", "Memory", "Skill", "Receipt", "ContextSource", "Document"],
  actionFamilies: ["execute", "execute_without_approval", "read", "write", "delete"],
  policyText: ["forbid(principal, action, resource);"].join("\n")
};

/**
 * Build the default-deny fallback bundle used when no active authored bundle
 * exists. This is deliberately a forbid-only bundle so that, under the Cedar
 * forbid-overrides-permit model, the absence of authored policy denies — the
 * ADR-0016 default-deny posture. (Distinct from `createDefaultPolicyBundle()`,
 * which is the legacy permissive in-code bundle used by the current runtime.)
 */
export function createDefaultDenyBundle(): PolicyBundle {
  return {
    id: "bundle_authored_default_deny_v1",
    version: "default-deny",
    namespace: "Vegrun",
    description: "Default-deny fallback: deny when no active authored policy bundle exists.",
    rules: [DEFAULT_DENY_RULE]
  };
}

export interface ResolveAuthoredBundleInput extends PolicyBundleScopeInput {
  bundles: PolicyBundleRecord[];
  rules: PolicyRuleRecord[];
}

export interface ResolveAuthoredBundleResult {
  bundle: PolicyBundle;
  /** The authored bundle row that became runtime law, or undefined when the default-deny fallback applied. */
  activeRecord?: PolicyBundleRecord;
  /** True when no active authored bundle covered the scope and the default-deny fallback was used. */
  defaultDeny: boolean;
}

/**
 * Resolve the effective compiled bundle from authored rows for a request scope.
 *
 * Source order (ADR-0016 core invariant, slice 1-2 only):
 *   1. the most-specific ACTIVE authored bundle for (workspace, project?);
 *   2. otherwise the default-deny fallback bundle.
 *
 * Trust presets and the runtime default bundle are not applied here. The scoped
 * evaluator combines them with this result through the restrictive decision join.
 */
export function resolveAuthoredPolicyBundle(input: ResolveAuthoredBundleInput): ResolveAuthoredBundleResult {
  const active = selectMostSpecificActiveBundle(input.bundles, input);
  if (!active) {
    return { bundle: createDefaultDenyBundle(), defaultDeny: true };
  }

  const authoredRules = input.rules
    .filter((rule) => rule.bundleId === active.id)
    .map(policyRuleRecordToRule);

  return {
    bundle: {
      id: active.bundleKey,
      version: active.version,
      namespace: "Vegrun",
      description: active.name,
      rules: authoredRules,
      createdAt: active.createdAt
    },
    activeRecord: active,
    defaultDeny: false
  };
}

export interface AuthoredPolicyDecisionInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  actorSeatId?: UUID;
  surface?: AgentSurface;
  resource: PolicyEvaluationInput["resource"];
  actionFamily?: PolicyActionFamily;
  approvalPresent?: boolean;
  adminOptIn?: boolean;
  ownerLevelAction?: boolean;
  ownerElevationGranted?: boolean;
  context?: PolicyEvaluationInput["context"];
}

export interface AuthoredPolicyDecision {
  decision: PolicyDecision;
  reason: string;
  /** bundleKey of the active authored bundle, or the default-deny fallback id. */
  bundleId: string;
  bundleVersion: string;
  /**
   * Legacy Cedar positional ids ("policy0", "policy1", ...). Each pass has its own
   * numbering, so the merged ids cannot reliably index the merged slice. Use the
   * exact matchedRuleIds below for identity.
   */
  matchedPolicyIds: string[];
  /**
   * The operator-authored rule ids matched across all passes. Current Cedar resolves
   * these per pass and per statement; external engines exposing only legacy positions
   * retain their compatibility fallback. bindingRuleIds names the decisive pass.
   */
  matchedRuleIds: string[];
  /** The rule ids the slicer considered (the candidate set), in policy-set order. */
  slicedPolicyIds: string[];
  /** Whether the default-deny fallback (no active authored bundle) was used. */
  defaultDeny: boolean;
  /** The active authored bundle row id, when one applied. */
  activeBundleRecordId?: UUID;
  evaluationMs: number;
  basis?: PolicyDecisionBasis;
  bindingRuleIds?: string[];
}

/**
 * Pure, default-deny authored-policy evaluator.
 *
 * Resolves the effective bundle from authored rows, evaluates it through the
 * supplied (or default) Cedar engine with the existing two-pass execute /
 * execute_without_approval shape, and returns a typed decision carrying
 * matched-rule identity. Default-deny holds in two ways:
 *   - no active authored bundle → forbid-only fallback bundle → deny;
 *   - an active bundle with no matching permit → the engine's empty-slice path
 *     denies ("No sliced policy matched ...").
 */
export function evaluateAuthoredPolicy(input: {
  bundles: PolicyBundleRecord[];
  rules: PolicyRuleRecord[];
  request: AuthoredPolicyDecisionInput;
  engine: PolicyEngine;
}): AuthoredPolicyDecision {
  const resolved = resolveAuthoredPolicyBundle({
    bundles: input.bundles,
    rules: input.rules,
    workspaceId: input.request.workspaceId,
    projectId: input.request.projectId
  });

  const evaluation: PolicyEvaluationResult = input.engine.evaluate({
    workspaceId: input.request.workspaceId,
    projectId: input.request.projectId,
    actorId: input.request.actorId,
    actorRole: input.request.actorRole,
    actorSeatId: input.request.actorSeatId,
    surface: input.request.surface,
    resource: input.request.resource,
    actionFamily: input.request.actionFamily ?? "execute",
    approvalPresent: input.request.approvalPresent,
    adminOptIn: input.request.adminOptIn,
    ownerLevelAction: input.request.ownerLevelAction,
    ownerElevationGranted: input.request.ownerElevationGranted,
    context: input.request.context,
    bundle: resolved.bundle
  });
  const binding = evaluation.explanation?.contributions.find((contribution) => contribution.source === evaluation.explanation?.binding);

  return {
    decision: evaluation.decision,
    reason: evaluation.reason,
    bundleId: evaluation.bundleId,
    bundleVersion: evaluation.bundleVersion,
    matchedPolicyIds: evaluation.matchedPolicyIds,
    matchedRuleIds: evaluation.matchedRuleIds ?? resolveMatchedRuleIds(evaluation.matchedPolicyIds, evaluation.slicedPolicyIds),
    slicedPolicyIds: evaluation.slicedPolicyIds,
    defaultDeny: resolved.defaultDeny,
    activeBundleRecordId: resolved.activeRecord?.id,
    evaluationMs: evaluation.evaluationMs,
    basis: binding?.basis,
    bindingRuleIds: binding?.matchedRuleIds
  };
}

/**
 * Deterministic decision-cache key for an authored-policy verdict.
 *
 * The key includes the resolved bundle identity (id + version) and every
 * request facet the Cedar context can observe, so two requests that differ in
 * any policy-relevant input never collide, and activating/archiving a bundle
 * (which changes bundleVersion) invalidates the prior keys. Per ADR-0016, only
 * the verdict is cached; approval validation, reservation, and receipt writes
 * always re-run downstream — this helper does not gate those.
 */
export function policyDecisionCacheKey(input: {
  bundleId: string;
  bundleVersion: string;
  request: AuthoredPolicyDecisionInput;
}): string {
  const { request } = input;
  return sha256({
    bundleId: input.bundleId,
    bundleVersion: input.bundleVersion,
    workspaceId: request.workspaceId,
    projectId: request.projectId ?? null,
    actorId: request.actorId,
    actorRole: request.actorRole ?? null,
    actorSeatId: request.actorSeatId ?? null,
    resource: request.resource,
    actionFamily: request.actionFamily ?? "execute",
    approvalPresent: Boolean(request.approvalPresent),
    adminOptIn: Boolean(request.adminOptIn),
    ownerLevelAction: Boolean(request.ownerLevelAction),
    ownerElevationGranted: Boolean(request.ownerElevationGranted),
    context: request.context ?? null
  });
}

/** A cached authored-policy verdict. Only the verdict + identity is memoized — never approvals/receipts. */
export interface CachedAuthoredDecision {
  decision: PolicyDecision;
  reason: string;
  bundleId: string;
  bundleVersion: string;
  matchedRuleIds: string[];
  defaultDeny: boolean;
  activeBundleRecordId?: UUID;
  basis?: PolicyDecisionBasis;
  bindingRuleIds?: string[];
}

/**
 * A small, in-process decision cache for authored-policy verdicts.
 *
 * Keyed on (resolved bundle identity, principal, action, resource) via
 * `policyDecisionCacheKey`, so two requests that differ in any policy-relevant
 * facet never collide. Because the key folds in `bundleVersion`, activating /
 * archiving / re-versioning a bundle naturally produces fresh keys — but callers
 * must also be able to drop stale entries explicitly when a bundle changes in
 * place, which `invalidateBundle` / `invalidateAll` provide.
 *
 * Per ADR-0016 only the VERDICT is cached. Approval validation, reservation, and
 * receipt writes always re-run downstream — this cache never gates those.
 */
export class PolicyDecisionCache {
  private readonly entries = new Map<string, CachedAuthoredDecision>();
  /** Reverse index: bundle identity ("id@version") → the cache keys it produced, for O(1) invalidation. */
  private readonly keysByBundle = new Map<string, Set<string>>();
  private hits = 0;
  private misses = 0;

  private static bundleTag(bundleId: string, bundleVersion: string): string {
    return `${bundleId}@${bundleVersion}`;
  }

  get(input: { bundleId: string; bundleVersion: string; request: AuthoredPolicyDecisionInput }): CachedAuthoredDecision | undefined {
    const cached = this.entries.get(policyDecisionCacheKey(input));
    if (cached) this.hits += 1;
    else this.misses += 1;
    return cached;
  }

  set(input: { bundleId: string; bundleVersion: string; request: AuthoredPolicyDecisionInput }, decision: CachedAuthoredDecision): void {
    const key = policyDecisionCacheKey(input);
    this.entries.set(key, decision);
    const tag = PolicyDecisionCache.bundleTag(input.bundleId, input.bundleVersion);
    const bucket = this.keysByBundle.get(tag) ?? new Set<string>();
    bucket.add(key);
    this.keysByBundle.set(tag, bucket);
  }

  /**
   * Explicitly drop every cached verdict produced by a specific bundle identity.
   * Call this on a bundle status/version change so a re-activated or edited bundle
   * never serves a stale verdict, even within the same version string.
   */
  invalidateBundle(bundleId: string, bundleVersion: string): number {
    const tag = PolicyDecisionCache.bundleTag(bundleId, bundleVersion);
    const keys = this.keysByBundle.get(tag);
    if (!keys) return 0;
    let removed = 0;
    for (const key of keys) {
      if (this.entries.delete(key)) removed += 1;
    }
    this.keysByBundle.delete(tag);
    return removed;
  }

  /** Drop the entire cache (e.g. on a wholesale policy reload). */
  invalidateAll(): void {
    this.entries.clear();
    this.keysByBundle.clear();
  }

  stats(): { size: number; hits: number; misses: number } {
    return { size: this.entries.size, hits: this.hits, misses: this.misses };
  }
}

/** Process-wide authored verdict cache shared by the invoke and PreToolUse enforcement sites. */
export const authoredPolicyDecisionCache = new PolicyDecisionCache();

export interface AuthoredDenyOverlayInput {
  bundles: PolicyBundleRecord[];
  rules: PolicyRuleRecord[];
  request: AuthoredPolicyDecisionInput;
  engine: PolicyEngine;
  /**
   * DEFAULT OFF for this low-level helper: false/undefined returns the base without
   * touching the engine/cache. The live authoredOverlayForScope wrapper opts in
   * only when the selected active bundle has rules in the hydrated dataset.
   */
  enabled?: boolean;
  /** Optional decision cache. When supplied, the authored verdict is memoized + reused. */
  cache?: PolicyDecisionCache;
}

export interface AuthoredDenyOverlayResult {
  /** The combined decision after the deny-overrides check. Equal to `base` when disabled or when authored is less restrictive. */
  decision: PolicyDecision;
  /** The unmodified base decision the overlay was applied on top of. */
  base: PolicyDecision;
  /** True when the authored overlay actually tightened the verdict. */
  overridden: boolean;
  /** The authored verdict that was considered, when the overlay ran. */
  authored?: CachedAuthoredDecision;
  /** Whether the authored verdict came from the cache. */
  cacheHit: boolean;
  /** Whether the overlay was enabled. */
  enabled: boolean;
}

export interface AuthoredDenyOverride {
  (base: PolicyDecision): PolicyDecision;
  lastResult(): AuthoredDenyOverlayResult | undefined;
}

/**
 * Build the live authored deny overlay only when an ACTIVE bundle covers the request scope.
 *
 * Returning `undefined` is the brick guard: empty tables, an active-but-empty selected bundle,
 * draft-only data, archived bundles, and bundles belonging to another workspace/project never
 * opt the default-deny evaluator in.
 */
export function authoredOverlayForScope(input: {
  dataset: Pick<HubDataset, "policyBundles" | "policyRules">;
  request: AuthoredPolicyDecisionInput;
  engine?: PolicyEngine;
  cache?: PolicyDecisionCache;
}): AuthoredDenyOverride | undefined {
  const active = selectMostSpecificActiveBundle(input.dataset.policyBundles, input.request);
  if (!active || !input.dataset.policyRules.some((rule) => rule.bundleId === active.id)) return undefined;

  let lastResult: AuthoredDenyOverlayResult | undefined;
  const override = ((base: PolicyDecision) => {
    lastResult = applyAuthoredDenyOverlay(base, {
      bundles: input.dataset.policyBundles,
      rules: input.dataset.policyRules,
      request: input.request,
      engine: input.engine ?? getDefaultPolicyEngine(),
      enabled: true,
      cache: input.cache ?? authoredPolicyDecisionCache
    });
    return lastResult.decision;
  }) as AuthoredDenyOverride;
  override.lastResult = () => lastResult;
  return override;
}

/**
 * Apply the authored-policy overlay as a DENY-OVERRIDES additional check on top of
 * an already-computed base authz decision.
 *
 * Invariants:
 *   - DEFAULT OFF: with `enabled` unset/false this is a pure no-op returning `base`.
 *   - ADD-ONLY: the result is `mostRestrictiveDecision(base, authored)` — it can only
 *     move the verdict toward denial, never relax an existing `block`/`needs_approval`.
 *   - The authored verdict is computed by the pure `evaluateAuthoredPolicy` evaluator
 *     and (optionally) memoized in the supplied cache.
 */
export function applyAuthoredDenyOverlay(base: PolicyDecision, input: AuthoredDenyOverlayInput): AuthoredDenyOverlayResult {
  if (!input.enabled) {
    return { decision: base, base, overridden: false, cacheHit: false, enabled: false };
  }

  // Resolve the bundle identity first so the cache key matches the verdict the engine would produce.
  const resolved = resolveAuthoredPolicyBundle({
    bundles: input.bundles,
    rules: input.rules,
    workspaceId: input.request.workspaceId,
    projectId: input.request.projectId
  });
  const cacheArgs = {
    bundleId: resolved.bundle.id,
    bundleVersion: resolved.bundle.version,
    request: input.request
  };

  let authored = input.cache?.get(cacheArgs);
  let cacheHit = Boolean(authored);
  if (!authored) {
    const evaluated = evaluateAuthoredPolicy({
      bundles: input.bundles,
      rules: input.rules,
      request: input.request,
      engine: input.engine
    });
    authored = {
      decision: evaluated.decision,
      reason: evaluated.reason,
      bundleId: evaluated.bundleId,
      bundleVersion: evaluated.bundleVersion,
      matchedRuleIds: evaluated.matchedRuleIds,
      defaultDeny: evaluated.defaultDeny,
      activeBundleRecordId: evaluated.activeBundleRecordId,
      basis: evaluated.basis,
      bindingRuleIds: evaluated.bindingRuleIds
    };
    input.cache?.set(cacheArgs, authored);
    cacheHit = false;
  }

  const decision = mostRestrictiveDecision(base, authored.decision);
  return {
    decision,
    base,
    overridden: decision !== base,
    authored,
    cacheHit,
    enabled: true
  };
}

/** Test/fixture helper: synthesize an authored bundle record from a default-ish shape. */
export function authoredBundleRecord(
  overrides: Partial<PolicyBundleRecord> & Pick<PolicyBundleRecord, "id" | "workspaceId" | "bundleKey">
): PolicyBundleRecord {
  const now = "2026-06-20T00:00:00.000Z";
  const scope: ResourceScope = overrides.scope ?? (overrides.projectId ? "project" : "global");
  return {
    namespace: "Vegrun",
    name: overrides.name ?? overrides.bundleKey,
    version: overrides.version ?? "v1",
    status: overrides.status ?? "active",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    scope,
    ...overrides
  };
}

/** Test/fixture helper: synthesize an authored rule record. */
export function authoredRuleRecord(
  overrides: Partial<PolicyRuleRecord> &
    Pick<PolicyRuleRecord, "id" | "workspaceId" | "bundleId" | "ruleKey" | "effect" | "cedarPolicy">
): PolicyRuleRecord {
  const now = "2026-06-20T00:00:00.000Z";
  const scope: ResourceScope = overrides.scope ?? (overrides.projectId ? "project" : "global");
  return {
    resourceKind: overrides.resourceKind ?? "Tool",
    actionFamily: overrides.actionFamily ?? "execute",
    createdAt: overrides.createdAt ?? now,
    scope,
    ...overrides
  };
}
