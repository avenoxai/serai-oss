import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import type * as Cedar from "@cedar-policy/cedar-wasm/nodejs";
import { redactThrownText } from "./diagnostics-redaction.js";
import {
  createDefaultPolicyBundle,
  decisionExplanation,
  resolveMatchedRuleIds,
  setDefaultPolicyEngine,
  type PolicyActionFamily,
  type PolicyAuthorizationEvidence,
  type PolicyBundle,
  type PolicyDraftValidationResult,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult,
  type PolicyResourceKind,
  type PolicyRule,
  type PolicySimulationCase,
  type PolicySimulationResult
} from "./policy.js";

const requireCedar = createRequire(import.meta.url);
let cedarModule: typeof Cedar | undefined;

function cedar(): typeof Cedar {
  cedarModule ??= requireCedar("@cedar-policy/cedar-wasm/nodejs") as typeof Cedar;
  return cedarModule;
}

export const VEGRUN_CEDAR_SCHEMA = {
  Vegrun: {
    entityTypes: {
      Actor: {
        shape: {
          type: "Record",
          attributes: {
            role: { type: "String", required: false },
            seatId: { type: "String", required: false }
          }
        }
      },
      Tool: {
        shape: {
          type: "Record",
          attributes: {
            riskLevel: { type: "String", required: false },
            requiresApproval: { type: "Boolean", required: false },
            workspaceId: { type: "String", required: false },
            projectId: { type: "String", required: false }
          }
        }
      },
      Memory: {
        shape: {
          type: "Record",
          attributes: {
            seatId: { type: "String", required: false },
            workspaceId: { type: "String", required: false },
            projectId: { type: "String", required: false }
          }
        }
      },
      Skill: { shape: { type: "Record", attributes: {} } },
      Receipt: { shape: { type: "Record", attributes: {} } },
      ContextSource: { shape: { type: "Record", attributes: {} } },
      Document: { shape: { type: "Record", attributes: {} } }
    },
    actions: {
      execute: {
        appliesTo: {
          principalTypes: ["Actor"],
          resourceTypes: ["Tool"],
          context: {
            type: "Record",
            attributes: {
              knownTool: { type: "Boolean" },
              requiresApproval: { type: "Boolean" },
              approvalPresent: { type: "Boolean" },
              riskLevel: { type: "String" },
              role: { type: "String" },
              sameSeat: { type: "Boolean" },
              adminOptIn: { type: "Boolean" },
              resourceKind: { type: "String" },
              actionFamily: { type: "String" },
              inspectorRecommendedAction: { type: "String" },
              inspectorMaxSeverity: { type: "String" },
              inspectorSignalCount: { type: "Long" },
              inspectorCredentialExposure: { type: "Boolean" },
              inspectorUnknownEgress: { type: "Boolean" },
              inspectorDestructiveShell: { type: "Boolean" },
              inspectorPromptInjection: { type: "Boolean" },
              inspectorRepetition: { type: "Boolean" },
              inspectorError: { type: "Boolean" },
              ownerLevelAction: { type: "Boolean" },
              ownerElevationGranted: { type: "Boolean" }
            }
          }
        }
      },
      execute_without_approval: {
        appliesTo: {
          principalTypes: ["Actor"],
          resourceTypes: ["Tool"],
          context: {
            type: "Record",
            attributes: {
              knownTool: { type: "Boolean" },
              requiresApproval: { type: "Boolean" },
              approvalPresent: { type: "Boolean" },
              riskLevel: { type: "String" },
              role: { type: "String" },
              sameSeat: { type: "Boolean" },
              adminOptIn: { type: "Boolean" },
              resourceKind: { type: "String" },
              actionFamily: { type: "String" },
              inspectorRecommendedAction: { type: "String" },
              inspectorMaxSeverity: { type: "String" },
              inspectorSignalCount: { type: "Long" },
              inspectorCredentialExposure: { type: "Boolean" },
              inspectorUnknownEgress: { type: "Boolean" },
              inspectorDestructiveShell: { type: "Boolean" },
              inspectorPromptInjection: { type: "Boolean" },
              inspectorRepetition: { type: "Boolean" },
              inspectorError: { type: "Boolean" },
              ownerLevelAction: { type: "Boolean" },
              ownerElevationGranted: { type: "Boolean" }
            }
          }
        }
      },
      read: {
        appliesTo: {
          principalTypes: ["Actor"],
          resourceTypes: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
          context: {
            type: "Record",
            attributes: {
              knownTool: { type: "Boolean" },
              requiresApproval: { type: "Boolean" },
              approvalPresent: { type: "Boolean" },
              riskLevel: { type: "String" },
              role: { type: "String" },
              sameSeat: { type: "Boolean" },
              adminOptIn: { type: "Boolean" },
              resourceKind: { type: "String" },
              actionFamily: { type: "String" },
              inspectorRecommendedAction: { type: "String" },
              inspectorMaxSeverity: { type: "String" },
              inspectorSignalCount: { type: "Long" },
              inspectorCredentialExposure: { type: "Boolean" },
              inspectorUnknownEgress: { type: "Boolean" },
              inspectorDestructiveShell: { type: "Boolean" },
              inspectorPromptInjection: { type: "Boolean" },
              inspectorRepetition: { type: "Boolean" },
              inspectorError: { type: "Boolean" },
              ownerLevelAction: { type: "Boolean" },
              ownerElevationGranted: { type: "Boolean" }
            }
          }
        }
      },
      write: {
        appliesTo: {
          principalTypes: ["Actor"],
          resourceTypes: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
          context: {
            type: "Record",
            attributes: {
              knownTool: { type: "Boolean" },
              requiresApproval: { type: "Boolean" },
              approvalPresent: { type: "Boolean" },
              riskLevel: { type: "String" },
              role: { type: "String" },
              sameSeat: { type: "Boolean" },
              adminOptIn: { type: "Boolean" },
              resourceKind: { type: "String" },
              actionFamily: { type: "String" },
              inspectorRecommendedAction: { type: "String" },
              inspectorMaxSeverity: { type: "String" },
              inspectorSignalCount: { type: "Long" },
              inspectorCredentialExposure: { type: "Boolean" },
              inspectorUnknownEgress: { type: "Boolean" },
              inspectorDestructiveShell: { type: "Boolean" },
              inspectorPromptInjection: { type: "Boolean" },
              inspectorRepetition: { type: "Boolean" },
              inspectorError: { type: "Boolean" },
              ownerLevelAction: { type: "Boolean" },
              ownerElevationGranted: { type: "Boolean" }
            }
          }
        }
      },
      delete: {
        appliesTo: {
          principalTypes: ["Actor"],
          resourceTypes: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
          context: {
            type: "Record",
            attributes: {
              knownTool: { type: "Boolean" },
              requiresApproval: { type: "Boolean" },
              approvalPresent: { type: "Boolean" },
              riskLevel: { type: "String" },
              role: { type: "String" },
              sameSeat: { type: "Boolean" },
              adminOptIn: { type: "Boolean" },
              resourceKind: { type: "String" },
              actionFamily: { type: "String" },
              inspectorRecommendedAction: { type: "String" },
              inspectorMaxSeverity: { type: "String" },
              inspectorSignalCount: { type: "Long" },
              inspectorCredentialExposure: { type: "Boolean" },
              inspectorUnknownEgress: { type: "Boolean" },
              inspectorDestructiveShell: { type: "Boolean" },
              inspectorPromptInjection: { type: "Boolean" },
              inspectorRepetition: { type: "Boolean" },
              inspectorError: { type: "Boolean" },
              ownerLevelAction: { type: "Boolean" },
              ownerElevationGranted: { type: "Boolean" }
            }
          }
        }
      }
    }
  }
} as Cedar.Schema;

interface AuthorizationPass {
  allowed: boolean;
  /** Fixed, hub-authored copy only (or empty). Engine diagnostics live in `errors`. */
  reason: string;
  cedarReasons: string[];
  matchedRuleIds: string[];
  slicedRuleIds: string[];
  errors: string[];
  /** Whole authorization-call failure, distinct from skipped-rule diagnostics. */
  failed?: boolean;
}

interface PreparedPolicySlice {
  preparsedPolicySetId: string;
  /** One entry per Cedar statement, including multiple statements in one authored row. */
  ruleIdsByPolicyPosition: string[];
}

type RuleIndex = Map<string, PolicyRule[]>;

const wildcard = "*";
const bundleCacheKeys = new WeakMap<PolicyBundle, string>();

function policyHash(input: string): string {
  return createHash("sha1").update(input).digest("hex");
}

function cedarEntity(type: string, id: string): Cedar.EntityUid {
  return { type: `Vegrun::${type}`, id };
}

function scopeValues(value?: string): string[] {
  return value ? [value, wildcard] : [wildcard];
}

function ruleIndexKey(input: {
  workspaceId: string;
  projectId: string;
  resourceKind: string;
  actionFamily: string;
}): string {
  return [
    input.workspaceId,
    input.projectId,
    input.resourceKind,
    input.actionFamily
  ].join("|");
}

function ruleSemanticKey(rule: PolicyRule): string {
  return JSON.stringify({
    id: rule.id,
    effect: rule.effect,
    workspaceId: rule.workspaceId ?? null,
    projectId: rule.projectId ?? null,
    resourceKinds: rule.resourceKinds ?? null,
    actionFamilies: rule.actionFamilies ?? null,
    policyText: rule.policyText.trim()
  });
}

function rulesSemanticHash(rules: PolicyRule[]): string {
  if (!Array.isArray(rules)) {
    throw new Error("Invalid Cedar rules: rules must be an array.");
  }
  return policyHash(rules.map(ruleSemanticKey).join("\n"));
}

function bundleCacheKey(bundle: PolicyBundle): string {
  const cached = bundleCacheKeys.get(bundle);
  if (cached) return cached;
  const key = `${bundle.id}@${bundle.version}:${rulesSemanticHash(bundle.rules)}`;
  bundleCacheKeys.set(bundle, key);
  return key;
}

function policyTextForRules(rules: PolicyRule[]): string {
  return rules.map((rule) => rule.policyText.trim()).filter(Boolean).join("\n\n");
}

function cedarMessages(errors: Cedar.DetailedError[] | undefined): string[] {
  return (errors ?? []).map((error) => error.message);
}

// Cedar evaluation diagnostics name the entity uid they failed on, and the uid is built from the
// caller-supplied actor / resource id. They are never part of the caller-facing reason: they ride
// on the result's `diagnostics` field, and each message is still redacted (secret spans, absolute
// paths) and capped before it is kept, because that field is returned and may be recorded.
function cedarDiagnosticMessages(errors: Cedar.DetailedError[] | undefined): string[] {
  return cedarMessages(errors).map((message) => redactThrownText(message));
}

/** The `diagnostics` property for a non-allow result: de-duplicated, omitted when empty. */
function diagnosticsField(...passes: AuthorizationPass[]): { diagnostics?: string[] } {
  const diagnostics = [...new Set(passes.flatMap((pass) => pass.errors))];
  return diagnostics.length > 0 ? { diagnostics } : {};
}

function authorizationEvidence(actionFamily: PolicyActionFamily, pass: AuthorizationPass): PolicyAuthorizationEvidence {
  return {
    actionFamily,
    allowed: pass.allowed,
    basis: pass.failed ? "evaluation_error" : pass.allowed ? "permit" : pass.cedarReasons.length > 0 ? "forbid" : "default_deny",
    evaluationErrorCount: pass.errors.length,
    matchedRuleIds: [...pass.matchedRuleIds]
  };
}

function decisionEvidence(
  bundle: PolicyBundle,
  decision: PolicyEvaluationResult["decision"],
  passes: PolicyAuthorizationEvidence[],
  approvalPresent = false
): Pick<PolicyEvaluationResult, "authorizationPasses" | "matchedRuleIds" | "explanation"> {
  const bindingPass = passes[passes.length - 1]!;
  return {
    authorizationPasses: passes,
    matchedRuleIds: [...new Set(passes.flatMap((pass) => pass.matchedRuleIds))],
    explanation: decisionExplanation({
      source: "cedar", decision,
      basis: approvalPresent ? "approval_present" : bindingPass.basis,
      bundleId: bundle.id, bundleVersion: bundle.version,
      matchedRuleIds: bindingPass.matchedRuleIds
    })
  };
}

function contextFor(input: PolicyEvaluationInput, actionFamily: PolicyActionFamily): Cedar.Context {
  const sameSeat = Boolean(input.actorSeatId && input.resource.ownerSeatId)
    ? input.actorSeatId === input.resource.ownerSeatId
    : true;
  const knownTool = input.resource.kind !== "Tool" || Boolean(input.resource.id && input.resource.riskLevel);
  return {
    knownTool,
    requiresApproval: Boolean(input.resource.requiresApproval),
    approvalPresent: Boolean(input.approvalPresent),
    riskLevel: input.resource.riskLevel ?? "read",
    role: typeof input.actorRole === "string" && input.actorRole.trim().length > 0 ? input.actorRole : "none",
    sameSeat,
    adminOptIn: Boolean(input.adminOptIn),
    ownerLevelAction: Boolean(input.ownerLevelAction),
    ownerElevationGranted: Boolean(input.ownerElevationGranted),
    resourceKind: input.resource.kind,
    actionFamily,
    inspectorRecommendedAction: typeof input.context?.inspectorRecommendedAction === "string" ? input.context.inspectorRecommendedAction : "allow",
    inspectorMaxSeverity: typeof input.context?.inspectorMaxSeverity === "string" ? input.context.inspectorMaxSeverity : "info",
    inspectorSignalCount: typeof input.context?.inspectorSignalCount === "number" ? input.context.inspectorSignalCount : 0,
    inspectorCredentialExposure: Boolean(input.context?.inspectorCredentialExposure),
    inspectorUnknownEgress: Boolean(input.context?.inspectorUnknownEgress),
    inspectorDestructiveShell: Boolean(input.context?.inspectorDestructiveShell),
    inspectorPromptInjection: Boolean(input.context?.inspectorPromptInjection),
    inspectorRepetition: Boolean(input.context?.inspectorRepetition),
    inspectorError: Boolean(input.context?.inspectorError)
  };
}

function compactAttrs(input: Record<string, Cedar.CedarValueJson | undefined>): Record<string, Cedar.CedarValueJson> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Record<string, Cedar.CedarValueJson>;
}

export function createCanonicalPolicyExamples(): Record<string, PolicyBundle> {
  return {
    editorMemory: {
      id: "bundle_example_editor_memory",
      version: "2026-05-20",
      namespace: "Vegrun",
      description: "Editors can write project memories but cannot delete them.",
      rules: [
        {
          id: "example.memory.write.editor_plus",
          description: "Editor and higher seats may write memories.",
          effect: "permit",
          resourceKinds: ["Memory"],
          actionFamilies: ["write"],
          policyText: [
            "permit(principal, action == Vegrun::Action::\"write\", resource)",
            "when {",
            "  context.resourceKind == \"Memory\" &&",
            "  (context.role == \"editor\" || context.role == \"admin\" || context.role == \"owner\")",
            "};"
          ].join("\n")
        },
        {
          id: "example.memory.delete.editor_forbid",
          description: "Editors cannot delete memories.",
          effect: "forbid",
          resourceKinds: ["Memory"],
          actionFamilies: ["delete"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"delete\", resource)",
            "when { context.resourceKind == \"Memory\" && context.role == \"editor\" };"
          ].join("\n")
        }
      ]
    },
    destructiveToolApproval: {
      id: "bundle_example_destructive_tool_approval",
      version: "2026-05-20",
      namespace: "Vegrun",
      description: "Destructive tool calls can execute only after approval.",
      rules: [
        ...createDefaultPolicyBundle().rules,
        {
          id: "example.tool.destructive_without_approval_forbid",
          description: "Destructive tools always require an approval receipt.",
          effect: "forbid",
          resourceKinds: ["Tool"],
          actionFamilies: ["execute_without_approval"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
            "when { context.resourceKind == \"Tool\" && context.riskLevel == \"destructive\" };"
          ].join("\n")
        }
      ]
    },
    crossSeatMemoryRead: {
      id: "bundle_example_cross_seat_memory_read",
      version: "2026-05-20",
      namespace: "Vegrun",
      description: "Cross-seat memory reads require admin opt-in unless the actor is admin or owner.",
      rules: [
        {
          id: "example.memory.read.same_seat_or_admin",
          description: "Memory reads are allowed for same-seat, admin opt-in, admin, or owner contexts.",
          effect: "permit",
          resourceKinds: ["Memory"],
          actionFamilies: ["read"],
          policyText: [
            "permit(principal, action == Vegrun::Action::\"read\", resource)",
            "when {",
            "  context.resourceKind == \"Memory\" &&",
            "  (context.sameSeat == true || context.adminOptIn == true || context.role == \"admin\" || context.role == \"owner\")",
            "};"
          ].join("\n")
        },
        {
          id: "example.memory.read.cross_seat_without_admin_opt_in_forbid",
          description: "Non-admin cross-seat memory reads need explicit admin opt-in.",
          effect: "forbid",
          resourceKinds: ["Memory"],
          actionFamilies: ["read"],
          policyText: [
            "forbid(principal, action == Vegrun::Action::\"read\", resource)",
            "when {",
            "  context.resourceKind == \"Memory\" &&",
            "  context.sameSeat == false &&",
            "  context.adminOptIn == false &&",
            "  context.role != \"admin\" &&",
            "  context.role != \"owner\"",
            "};"
          ].join("\n")
        }
      ]
    }
  };
}

const DEFAULT_CEDAR_CACHE_MAX_ENTRIES = 5_000;

export interface CedarPolicyEngineOptions {
  cacheMaxEntries?: number;
}

function normalizeCacheMaxEntries(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_CEDAR_CACHE_MAX_ENTRIES;
}

function getCached<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function setCached<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export class CedarPolicyEngine implements PolicyEngine {
  private readonly defaultBundle: PolicyBundle;
  private readonly cacheMaxEntries: number;
  private readonly ruleIndexCache = new Map<string, RuleIndex>();
  private readonly slicedRulesCache = new Map<string, PolicyRule[]>();
  private readonly preparsedPolicyCache = new Map<string, string>();
  private readonly preparsedSliceCache = new Map<string, PreparedPolicySlice>();
  private readonly entitySnapshotCache = new Map<string, Cedar.Entities>();
  private readonly authorizationCache = new Map<string, AuthorizationPass>();

  constructor(defaultBundle: PolicyBundle = createDefaultPolicyBundle(), options: CedarPolicyEngineOptions = {}) {
    this.defaultBundle = defaultBundle;
    this.cacheMaxEntries = normalizeCacheMaxEntries(options.cacheMaxEntries);
  }

  evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult {
    const startedAt = performance.now();
    const bundle = input.bundle ?? this.defaultBundle;
    const actionFamily = input.actionFamily ?? "execute";

    if (actionFamily !== "execute") {
      const pass = this.authorize(bundle, input, actionFamily);
      const evaluationMs = performance.now() - startedAt;
      return {
        decision: pass.allowed ? "allow" : "block",
        reason: pass.allowed
          ? `${actionFamily} is permitted by the Cedar policy bundle.`
          : `${actionFamily} is denied by the Cedar policy bundle.${pass.reason ? ` ${pass.reason}` : ""}`,
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: pass.allowed,
        matchedPolicyIds: pass.cedarReasons,
        slicedPolicyIds: pass.slicedRuleIds,
        evaluationMs,
        ...decisionEvidence(bundle, pass.allowed ? "allow" : "block", [authorizationEvidence(actionFamily, pass)]),
        ...(pass.allowed ? {} : diagnosticsField(pass))
      };
    }

    const execute = this.authorize(bundle, input, "execute");
    const executeEvidence = authorizationEvidence("execute", execute);
    if (!execute.allowed) {
      return {
        decision: "block",
        reason: `action.execute is denied by the Cedar policy bundle.${execute.reason ? ` ${execute.reason}` : ""}`,
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: false,
        executeWithoutApprovalAllowed: false,
        ...(execute.failed ? { reasonCode: "engine_failure" as const } : {}),
        matchedPolicyIds: execute.cedarReasons,
        slicedPolicyIds: execute.slicedRuleIds,
        evaluationMs: performance.now() - startedAt,
        ...decisionEvidence(bundle, "block", [executeEvidence]),
        ...diagnosticsField(execute)
      };
    }

    if (input.approvalPresent) {
      return {
        decision: "allow",
        reason: "action.execute is allowed and a matching approval receipt is present.",
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: true,
        executeWithoutApprovalAllowed: false,
        matchedPolicyIds: execute.cedarReasons,
        slicedPolicyIds: execute.slicedRuleIds,
        evaluationMs: performance.now() - startedAt,
        ...decisionEvidence(bundle, "allow", [executeEvidence], true)
      };
    }

    const executeWithoutApproval = this.authorize(bundle, input, "execute_without_approval");
    const slicedPolicyIds = [...new Set([...execute.slicedRuleIds, ...executeWithoutApproval.slicedRuleIds])];
    const matchedPolicyIds = [...new Set([...execute.cedarReasons, ...executeWithoutApproval.cedarReasons])];
    const evaluationMs = performance.now() - startedAt;
    const passes = [executeEvidence, authorizationEvidence("execute_without_approval", executeWithoutApproval)];

    // A failed authorization call is not evidence of an approval requirement. In particular,
    // governed yolo may waive that requirement, but cannot waive an unknown policy result.
    if (executeWithoutApproval.failed) {
      return {
        decision: "block",
        reason: "action.execute_without_approval could not be evaluated by the Cedar policy bundle.",
        reasonCode: "engine_failure",
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: false,
        executeWithoutApprovalAllowed: false,
        matchedPolicyIds,
        slicedPolicyIds,
        evaluationMs,
        ...decisionEvidence(bundle, "block", passes),
        ...diagnosticsField(execute, executeWithoutApproval)
      };
    }

    if (!executeWithoutApproval.allowed) {
      return {
        decision: "needs_approval",
        reason: `action.execute is allowed, but action.execute_without_approval is denied.${executeWithoutApproval.reason ? ` ${executeWithoutApproval.reason}` : ""}`,
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: true,
        executeWithoutApprovalAllowed: false,
        matchedPolicyIds,
        slicedPolicyIds,
        evaluationMs,
        ...decisionEvidence(bundle, "needs_approval", passes),
        ...diagnosticsField(execute, executeWithoutApproval)
      };
    }

    return {
      decision: "allow",
      reason: "action.execute and action.execute_without_approval are both allowed.",
      bundleId: bundle.id,
      bundleVersion: bundle.version,
      executeAllowed: true,
      executeWithoutApprovalAllowed: true,
      matchedPolicyIds,
      slicedPolicyIds,
      evaluationMs,
      ...decisionEvidence(bundle, "allow", passes)
    };
  }

  explain(input: PolicyEvaluationInput): string {
    const result = this.evaluate(input);
    return [
      `${result.decision}: ${result.reason}`,
      `bundle=${result.bundleId}@${result.bundleVersion}`,
      `sliced=${result.slicedPolicyIds.join(",") || "none"}`,
      `matched=${result.matchedPolicyIds.join(",") || "none"}`,
      `binding=${result.explanation?.contributions[0]?.basis ?? "policy_result"}`,
      `rules=${result.explanation?.contributions[0]?.matchedRuleIds?.join(",") || "none"}`
    ].join(" ");
  }

  validateDraft(policyText: string): PolicyDraftValidationResult {
    const runtime = cedar();
    const parse = runtime.checkParsePolicySet({ staticPolicies: policyText });
    const errors: string[] = [];
    const warnings: string[] = [];
    if (parse.type === "failure") {
      errors.push(...cedarMessages(parse.errors));
      return { valid: false, errors, warnings };
    }

    const validation = runtime.validate({
      schema: VEGRUN_CEDAR_SCHEMA,
      policies: { staticPolicies: policyText }
    });
    if (validation.type === "failure") {
      errors.push(...cedarMessages(validation.errors));
    } else {
      errors.push(...validation.validationErrors.map((error) => error.error.message));
      warnings.push(...validation.validationWarnings.map((warning) => warning.error.message));
      warnings.push(...cedarMessages(validation.otherWarnings));
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  simulate(cases: PolicySimulationCase[]): PolicySimulationResult[] {
    return cases.map((testCase) => {
      const result = this.evaluate(testCase.input);
      return {
        name: testCase.name,
        decision: result.decision,
        expected: testCase.expected,
        passed: testCase.expected === undefined ? undefined : result.decision === testCase.expected,
        result
      };
    });
  }

  cacheStats(): { ruleIndexes: number; slicedRules: number; preparsedPolicySets: number; entitySnapshots: number; authorizations: number } {
    return {
      ruleIndexes: this.ruleIndexCache.size,
      slicedRules: this.slicedRulesCache.size,
      preparsedPolicySets: this.preparsedPolicyCache.size,
      entitySnapshots: this.entitySnapshotCache.size,
      authorizations: this.authorizationCache.size
    };
  }

  private authorize(bundle: PolicyBundle, input: PolicyEvaluationInput, actionFamily: PolicyActionFamily): AuthorizationPass {
    const context = contextFor(input, actionFamily);
    const authorizationCacheKey = this.authorizationCacheKey(bundle, input, actionFamily, context);
    const cached = getCached(this.authorizationCache, authorizationCacheKey);
    if (cached) return cached;

    const rules = this.sliceRules(bundle, input, actionFamily);
    if (rules.length === 0) {
      const pass = {
        allowed: false,
        reason: "No sliced policy matched the workspace/project/resource/action scope.",
        cedarReasons: [],
        matchedRuleIds: [],
        slicedRuleIds: [],
        errors: []
      };
      setCached(this.authorizationCache, authorizationCacheKey, pass, this.cacheMaxEntries);
      return pass;
    }

    const prepared = this.ensurePreparsedPolicySetForRules(rules);
    const answer = cedar().statefulIsAuthorized({
      principal: cedarEntity("Actor", input.actorId),
      action: cedarEntity("Action", actionFamily),
      resource: cedarEntity(input.resource.kind, input.resource.id),
      context,
      validateRequest: false,
      preparsedPolicySetId: prepared.preparsedPolicySetId,
      entities: this.entitiesFor(input)
    });

    if (answer.type === "failure") {
      const pass = {
        allowed: false,
        failed: true,
        reason: "",
        cedarReasons: [],
        matchedRuleIds: [],
        slicedRuleIds: rules.map((rule) => rule.id),
        errors: cedarDiagnosticMessages(answer.errors)
      };
      setCached(this.authorizationCache, authorizationCacheKey, pass, this.cacheMaxEntries);
      return pass;
    }

    const pass = {
      allowed: answer.response.decision === "allow",
      reason: "",
      cedarReasons: answer.response.diagnostics.reason,
      matchedRuleIds: [...new Set(resolveMatchedRuleIds(answer.response.diagnostics.reason, prepared.ruleIdsByPolicyPosition))],
      slicedRuleIds: rules.map((rule) => rule.id),
      errors: cedarDiagnosticMessages(answer.response.diagnostics.errors.map((error) => error.error))
    };
    setCached(this.authorizationCache, authorizationCacheKey, pass, this.cacheMaxEntries);
    return pass;
  }

  private ensurePreparsedPolicySet(policyText: string): string {
    if (typeof policyText !== "string" || !policyText.trim()) {
      throw new Error("Invalid Cedar policy bundle: policyText must be a non-empty string.");
    }
    const cacheKey = policyHash(policyText);
    const existing = getCached(this.preparsedPolicyCache, cacheKey);
    if (existing) return existing;

    const preparsedPolicySetId = `serai_${cacheKey}`;
    const result = cedar().preparsePolicySet(preparsedPolicySetId, { staticPolicies: policyText });
    if (result.type === "failure") {
      throw new Error("Invalid Cedar policy bundle.");
    }
    setCached(this.preparsedPolicyCache, cacheKey, preparsedPolicySetId, this.cacheMaxEntries);
    return preparsedPolicySetId;
  }

  private ensurePreparsedPolicySetForRules(rules: PolicyRule[]): PreparedPolicySlice {
    if (!Array.isArray(rules)) {
      throw new Error("Invalid Cedar rules: rules must be an array.");
    }
    const cacheKey = rulesSemanticHash(rules);
    const existing = getCached(this.preparsedSliceCache, cacheKey);
    if (existing) return existing;
    const preparsedPolicySetId = this.ensurePreparsedPolicySet(policyTextForRules(rules));
    const ruleIdsByPolicyPosition: string[] = [];
    for (const rule of rules) {
      const parts = cedar().policySetTextToParts(rule.policyText);
      if (parts.type === "failure") throw new Error("Invalid Cedar policy bundle.");
      ruleIdsByPolicyPosition.push(...parts.policies.map(() => rule.id));
    }
    const prepared = { preparsedPolicySetId, ruleIdsByPolicyPosition };
    setCached(this.preparsedSliceCache, cacheKey, prepared, this.cacheMaxEntries);
    return prepared;
  }

  private entitiesFor(input: PolicyEvaluationInput): Cedar.Entities {
    // The entity snapshot is currently a pure function of actor + resource, but the
    // cache key still discriminates on the AMBIENT evaluation scope: a resource whose
    // attrs omit workspaceId/projectId must never share a cached entry across two
    // tenants' evaluations, even if a future attr starts depending on ambient scope.
    const cacheKey = JSON.stringify({
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      actorId: input.actorId,
      actorRole: input.actorRole,
      actorSeatId: input.actorSeatId,
      resource: input.resource
    });
    const cached = getCached(this.entitySnapshotCache, cacheKey);
    if (cached) return cached;

    const entities: Cedar.Entities = [
      {
        uid: cedarEntity("Actor", input.actorId),
        attrs: compactAttrs({
          role: input.actorRole,
          seatId: input.actorSeatId
        }),
        parents: []
      },
      {
        uid: cedarEntity(input.resource.kind, input.resource.id),
        attrs: compactAttrs({
          riskLevel: input.resource.riskLevel,
          requiresApproval: input.resource.requiresApproval,
          seatId: input.resource.ownerSeatId,
          workspaceId: input.resource.workspaceId,
          projectId: input.resource.projectId
        }),
        parents: []
      }
    ];

    setCached(this.entitySnapshotCache, cacheKey, entities, this.cacheMaxEntries);
    return entities;
  }

  private sliceRules(bundle: PolicyBundle, input: PolicyEvaluationInput, actionFamily: PolicyActionFamily): PolicyRule[] {
    const cacheKey = [
      bundleCacheKey(bundle),
      input.workspaceId,
      input.projectId ?? wildcard,
      input.resource.kind,
      actionFamily
    ].join("|");
    const cached = getCached(this.slicedRulesCache, cacheKey);
    if (cached) return cached;

    const index = this.indexForBundle(bundle);
    const lookupKeys: string[] = [];
    for (const workspaceId of scopeValues(input.workspaceId)) {
      for (const projectId of scopeValues(input.projectId)) {
        for (const resourceKind of [input.resource.kind, wildcard]) {
          for (const action of [actionFamily, wildcard]) {
            lookupKeys.push(ruleIndexKey({ workspaceId, projectId, resourceKind, actionFamily: action }));
          }
        }
      }
    }

    const seen = new Set<string>();
    const rules: PolicyRule[] = [];
    for (const key of lookupKeys) {
      for (const rule of index.get(key) ?? []) {
        if (seen.has(rule.id)) continue;
        seen.add(rule.id);
        rules.push(rule);
      }
    }
    setCached(this.slicedRulesCache, cacheKey, rules, this.cacheMaxEntries);
    return rules;
  }

  private authorizationCacheKey(
    bundle: PolicyBundle,
    input: PolicyEvaluationInput,
    actionFamily: PolicyActionFamily,
    context: Cedar.Context
  ): string {
    return [
      bundleCacheKey(bundle),
      actionFamily,
      input.workspaceId,
      input.projectId ?? wildcard,
      input.actorId,
      // Principal entity attrs include actorSeatId as principal.seatId; policies that inspect
      // principal.seatId must not share cached authorization results across seat changes.
      input.actorSeatId ?? "",
      input.resource.kind,
      input.resource.id,
      input.resource.riskLevel ?? "",
      input.resource.requiresApproval ? "approval" : "open",
      input.resource.ownerSeatId ?? "",
      input.resource.workspaceId ?? "",
      input.resource.projectId ?? "",
      context.knownTool,
      context.requiresApproval,
      context.approvalPresent,
      context.riskLevel,
      context.role,
      context.sameSeat,
      context.adminOptIn,
      // Owner-elevation facet: these are materialized from top-level input fields (not input.context),
      // so they must be keyed explicitly or the authorization cache poisons across calls that differ
      // only in whether an owner-level action is granted (e.g. an ungranted block then a granted allow).
      context.ownerLevelAction,
      context.ownerElevationGranted,
      context.resourceKind,
      context.actionFamily,
      JSON.stringify(input.context ?? {})
    ].join("|");
  }

  private indexForBundle(bundle: PolicyBundle): RuleIndex {
    const cacheKey = bundleCacheKey(bundle);
    const cached = getCached(this.ruleIndexCache, cacheKey);
    if (cached) return cached;

    const index: RuleIndex = new Map();
    for (const rule of bundle.rules) {
      const workspaceIds = [rule.workspaceId ?? wildcard];
      const projectIds = [rule.projectId ?? wildcard];
      const resourceKinds = rule.resourceKinds?.length ? rule.resourceKinds : [wildcard as PolicyResourceKind];
      const actionFamilies = rule.actionFamilies?.length ? rule.actionFamilies : [wildcard as PolicyActionFamily];

      for (const workspaceId of workspaceIds) {
        for (const projectId of projectIds) {
          for (const resourceKind of resourceKinds) {
            for (const actionFamily of actionFamilies) {
              const key = ruleIndexKey({ workspaceId, projectId, resourceKind, actionFamily });
              const bucket = index.get(key) ?? [];
              bucket.push(rule);
              index.set(key, bucket);
            }
          }
        }
      }
    }

    setCached(this.ruleIndexCache, cacheKey, index, this.cacheMaxEntries);
    return index;
  }
}

export const defaultCedarPolicyEngine = new CedarPolicyEngine();

setDefaultPolicyEngine(defaultCedarPolicyEngine);

export { evaluateToolPolicy } from "./policy.js";
