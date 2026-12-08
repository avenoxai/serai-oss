import type { HubActor, WorkflowTask } from "./types.js";

export const FLEET_LANE_ROLES = [
  "explorer",
  "librarian",
  "planner",
  "metis",
  "momus",
  "executor",
  "qa",
  "code-reviewer",
  "gate-reviewer"
] as const;

export type FleetLaneRole = (typeof FLEET_LANE_ROLES)[number];

export const FLEET_LANE_CATEGORIES = ["quick", "standard", "deep", "gate"] as const;

export type FleetLaneCategory = (typeof FLEET_LANE_CATEGORIES)[number];

export const CODEX_FLEET_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type CodexFleetReasoningEffort = (typeof CODEX_FLEET_REASONING_EFFORTS)[number];

// Project default since 2026-09-05: codex delegate lanes run gpt-6-astra.
// Model history: gpt-5.5 -> gpt-5.6-sol (2026-07) -> gpt-6-astra.
// gpt-6-astra supports every effort in CODEX_FLEET_REASONING_EFFORTS and its own cache default is
// "medium", so the spawn command must always pass the resolved effort explicitly.
export const DEFAULT_CODEX_FLEET_MODEL = "gpt-6-astra";
export const DEFAULT_CODEX_FLEET_REASONING_EFFORT: CodexFleetReasoningEffort = "high";
export const DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER =
  `codex/${DEFAULT_CODEX_FLEET_MODEL}/${DEFAULT_CODEX_FLEET_REASONING_EFFORT}`;

function defaultCodexFleetAdapter(reasoningEffort: CodexFleetReasoningEffort): string {
  return `codex/${DEFAULT_CODEX_FLEET_MODEL}/${reasoningEffort}`;
}

// Imports follow the header on purpose: the skills cite fleet-lanes.ts:28 (DEFAULT_CODEX_FLEET_MODEL),
// and ES imports hoist wherever they sit. Claim matching and the completion contract live in the
// fleet-lanes/ leaves; this module keeps the role presets and lane policy and re-exports both.
import { claimsMayOverlap, normalizedClaims } from "./fleet-lanes/claims.js";
import {
  completionRequiredShape,
  completionResultExample,
  describeFleetLaneCompletionReadiness,
  isRecord,
  normalizedToken,
  summarizeFleetLaneJoinVerification,
  validateFleetLaneCompletionResult,
  type FleetCompletionReadiness,
  type FleetJoinVerification
} from "./fleet-lanes/completion-contract.js";

export type FleetCompletionField =
  | "summary"
  | "findings"
  | "planPath"
  | "acceptanceCriteria"
  | "riskRegister"
  | "commands"
  | "touchedFiles"
  | "diagnostics"
  | "evidenceRefs"
  | "verificationStatus"
  | "surfaceEvidence"
  | "adversarialCases"
  | "reviewDecision"
  | "reviewedTaskIds"
  | "reviewedHeads";

export interface FleetCompletionContract {
  schemaVersion: "fleet-completion.v1";
  requiredResultFields: FleetCompletionField[];
  description: string;
  externalVerifierRequired?: boolean;
}

export interface FleetLaneMetadata {
  schemaVersion: "fleet-lane.v1";
  laneRole?: FleetLaneRole;
  category: FleetLaneCategory;
  providerAdapter: string;
  readOnly: boolean;
  modelPolicy: {
    provider: string;
    model: string;
    reasoningEffort?: string;
    serviceTier: "standard";
  };
  completionContract: FleetCompletionContract;
  operatingRules: string[];
}

interface FleetLanePreset {
  role: FleetLaneRole;
  category: FleetLaneCategory;
  providerAdapter: string;
  readOnly: boolean;
  completionContract: FleetCompletionContract;
  operatingRules: string[];
}

export interface ResolveFleetLanePolicyInput {
  laneRole?: string;
  fleetCategory?: string;
  providerAdapter?: string;
  metadata?: Record<string, unknown>;
}

export interface ResolveFleetLanePolicyResult {
  laneRole?: FleetLaneRole;
  fleetCategory?: FleetLaneCategory;
  providerAdapter?: string;
  metadata?: Record<string, unknown>;
  fleet?: FleetLaneMetadata;
}

export interface FleetLaneClaimPreflightItem {
  laneRole?: string;
  fleetCategory?: string;
  providerAdapter?: string;
  laneClaims?: string[];
  metadata?: Record<string, unknown>;
  label?: string;
}

export interface FleetLaneClaimPolicy {
  allowMissingClaims?: boolean;
  allowOverlap?: boolean;
  reason?: string;
}

/**
 * The lane ladder, written once: role -> reasoning effort. Every role preset adapter below and
 * every consumer of the ladder (the supervisor's over-spend warning) reads it from here, so a role
 * cannot resolve at one effort in the preset table and be judged against another elsewhere.
 *
 * The 2026-09-05 move to astra (unqualified) also retired the separate quick-tier model:
 * quick lanes stay at `low` effort but ride DEFAULT_CODEX_FLEET_MODEL like every other lane, so
 * the fleet has exactly one model id. `metis` is a deep role and resolves at `max` with the other
 * deep/gate roles; it previously took the bare default adapter, which is the standard-tier effort.
 *
 * Project default since 2026-09-07: lanes mainly run at medium and high effort. astra is a
 * Fable-tier model, so `executor` resolves at `high`, not `xhigh`. That retired the 2026-07-16 xhigh-by-default
 * rule, which was a credit-burn-window directive on gpt-5.6-sol. `xhigh`/`max` stay available as an
 * explicit per-lane override; deep/gate presets keep `max`.
 */
const roleReasoningEfforts: Record<FleetLaneRole, CodexFleetReasoningEffort> = {
  explorer: "low",
  librarian: "low",
  planner: "max",
  metis: "max",
  momus: "max",
  executor: "high",
  qa: "medium",
  "code-reviewer": "max",
  "gate-reviewer": "max"
};

/** Reasoning effort a lane role's preset resolves to; undefined for a role the presets do not name. */
export function fleetLaneRoleReasoningEffort(role: string): CodexFleetReasoningEffort | undefined {
  // hasOwn, not a bare index: a plain-object lookup would answer `constructor` and friends.
  return Object.hasOwn(roleReasoningEfforts, role) ? roleReasoningEfforts[role as FleetLaneRole] : undefined;
}

const categoryAdapters: Record<FleetLaneCategory, string> = {
  quick: defaultCodexFleetAdapter("low"),
  standard: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER,
  deep: defaultCodexFleetAdapter("max"),
  gate: defaultCodexFleetAdapter("max")
};

function completionContract(
  requiredResultFields: FleetCompletionField[],
  description: string,
  externalVerifierRequired = false
): FleetCompletionContract {
  return {
    schemaVersion: "fleet-completion.v1",
    requiredResultFields,
    description,
    externalVerifierRequired
  };
}

const readOnlyRules = [
  "Stay read-only unless the orchestrator explicitly changes this lane.",
  "Cite concrete files, commands, docs, or source refs for every claim.",
  "Return findings with enough evidence for a separate executor or gate lane to verify."
];

const explicitSurfaceRule =
  "Hub commands in generated fleet briefs carry an explicit --surface value; that explicit surface is authoritative over inherited shell env markers.";

const verifierRules = [
  "Do not fix the code in this lane.",
  "Re-check the executor evidence before approving it.",
  "Return a clear reviewDecision and evidenceRefs.",
  "Approve only when verification passed: a verificationStatus of failed or blocked keeps the fleet not ready whatever reviewDecision says (verification_not_passed), so report reject or revise instead.",
  "Name the executor task ids covered by the review; use reviewedTaskIds [\"*\"] only for an explicit whole-fan-out gate.",
  "When an orchestrator supplies immutable executor heads, bind every reviewed task id to its exact full commit SHA in reviewedHeads.",
  "Cite executor evidence refs, diagnostic evidence refs, touched files, or result receipts so the join gate can anchor your approval."
];

const rolePresets: Record<FleetLaneRole, FleetLanePreset> = {
  explorer: {
    role: "explorer",
    category: "quick",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.explorer),
    readOnly: true,
    completionContract: completionContract(["summary", "findings", "evidenceRefs"], "Read-only codebase exploration with cited findings."),
    operatingRules: readOnlyRules
  },
  librarian: {
    role: "librarian",
    category: "quick",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.librarian),
    readOnly: true,
    completionContract: completionContract(["summary", "findings", "evidenceRefs"], "External or OSS research with primary-source evidence."),
    operatingRules: [
      ...readOnlyRules,
      "Pin source identity where relevant: URL, commit SHA, release tag, license, or document version."
    ]
  },
  planner: {
    role: "planner",
    category: "deep",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.planner),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "planPath", "acceptanceCriteria", "evidenceRefs"],
      "Strategic plan lane that writes or points at a concrete plan artifact."
    ),
    operatingRules: [
      ...readOnlyRules,
      "Do not implement product code.",
      "Name dependencies, wave order, acceptance criteria, and final verification."
    ]
  },
  metis: {
    role: "metis",
    category: "deep",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.metis),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "findings", "riskRegister", "evidenceRefs"],
      "Pre-planning critique that surfaces contradictions, ambiguity, and execution risks."
    ),
    operatingRules: readOnlyRules
  },
  momus: {
    role: "momus",
    category: "gate",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.momus),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "reviewDecision", "findings", "evidenceRefs"],
      "Plan review lane that approves, rejects, or requests revision with evidence."
    ),
    operatingRules: verifierRules
  },
  executor: {
    role: "executor",
    category: "standard",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.executor),
    readOnly: false,
    completionContract: completionContract(
      ["summary", "commands", "touchedFiles", "diagnostics", "evidenceRefs", "verificationStatus"],
      "Implementation lane with command evidence, touched files, diagnostic evidence, and verification status.",
      true
    ),
    operatingRules: [
      explicitSurfaceRule,
      "Make the smallest correct scoped change.",
      "Stay inside the lane claims unless you ask first.",
      "Record command evidence and touched files before completion.",
      "Run changed-file diagnostics or equivalent scoped checks, and include at least one passed diagnostics entry with command, scope, and evidenceRef before successful completion.",
      "Do not self-certify final fleet success; a separate verifier lane must review.",
      "Report verificationStatus honestly: failed or blocked is recorded, and it keeps this lane out of the fleet join even if a reviewer approves it."
    ]
  },
  qa: {
    role: "qa",
    category: "standard",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts.qa),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "surfaceEvidence", "adversarialCases", "verificationStatus"],
      "Manual or scenario QA lane with surface evidence and adversarial cases."
    ),
    operatingRules: [
      ...readOnlyRules,
      "Exercise real user or operator scenarios, not only static inspection."
    ]
  },
  "code-reviewer": {
    role: "code-reviewer",
    category: "gate",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts["code-reviewer"]),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "reviewDecision", "findings", "evidenceRefs", "reviewedTaskIds"],
      "Read-only code review lane with approve/reject decision, cited findings, and explicit executor coverage."
    ),
    operatingRules: verifierRules
  },
  "gate-reviewer": {
    role: "gate-reviewer",
    category: "gate",
    providerAdapter: defaultCodexFleetAdapter(roleReasoningEfforts["gate-reviewer"]),
    readOnly: true,
    completionContract: completionContract(
      ["summary", "reviewDecision", "evidenceRefs", "verificationStatus", "reviewedTaskIds"],
      "Final gate lane that approves or rejects the complete fleet result with explicit coverage."
    ),
    operatingRules: [
      ...verifierRules,
      "Check executor, code-review, and QA artifacts before approving."
    ]
  }
};

const roleAliases: Record<string, FleetLaneRole> = {
  plan: "planner",
  planning: "planner",
  review: "code-reviewer",
  reviewer: "code-reviewer",
  "code-review": "code-reviewer",
  gate: "gate-reviewer",
  "gate-review": "gate-reviewer",
  implementation: "executor",
  implementer: "executor",
  quality: "qa"
};

function readClaimPolicy(metadata?: Record<string, unknown>): FleetLaneClaimPolicy {
  const raw = metadata?.fleetClaimPolicy;
  if (!isRecord(raw)) return {};
  return {
    allowMissingClaims: raw.allowMissingClaims === true,
    allowOverlap: raw.allowOverlap === true,
    reason: typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined
  };
}

export function normalizeFleetLaneRole(value?: string): FleetLaneRole | undefined {
  if (!value) return undefined;
  const normalized = normalizedToken(value);
  if ((FLEET_LANE_ROLES as readonly string[]).includes(normalized)) return normalized as FleetLaneRole;
  // hasOwn, not a bare index: "constructor" would otherwise resolve to Object.prototype.constructor.
  return Object.hasOwn(roleAliases, normalized) ? roleAliases[normalized] : undefined;
}

/** Whether a known lane role (including aliases) is read-only. */
export function fleetLaneRoleIsReadOnly(role: string): boolean | undefined {
  const normalizedRole = normalizeFleetLaneRole(role);
  return normalizedRole ? rolePresets[normalizedRole].readOnly : undefined;
}

export function normalizeFleetLaneCategory(value?: string): FleetLaneCategory | undefined {
  if (!value) return undefined;
  const normalized = normalizedToken(value);
  if ((FLEET_LANE_CATEGORIES as readonly string[]).includes(normalized)) return normalized as FleetLaneCategory;
  return undefined;
}

function requiredFleetLaneRole(value?: string): FleetLaneRole | undefined {
  if (!value) return undefined;
  const role = normalizeFleetLaneRole(value);
  if (!role) throw new Error(`Unknown fleet lane role "${value}". Supported roles: ${FLEET_LANE_ROLES.join(", ")}.`);
  return role;
}

function requiredFleetLaneCategory(value?: string): FleetLaneCategory | undefined {
  if (!value) return undefined;
  const category = normalizeFleetLaneCategory(value);
  if (!category) throw new Error(`Unknown fleet category "${value}". Supported categories: ${FLEET_LANE_CATEGORIES.join(", ")}.`);
  return category;
}

function modelPolicyFromAdapter(adapter: string): FleetLaneMetadata["modelPolicy"] {
  const [provider, model, reasoningEffort] = adapter.split("/");
  return {
    provider: provider || "codex",
    model: model || adapter,
    reasoningEffort,
    serviceTier: "standard"
  };
}

function categoryContract(category: FleetLaneCategory): FleetCompletionContract {
  if (category === "gate") {
    return completionContract(["summary", "reviewDecision", "evidenceRefs"], "Gate lane completion with a decision and cited evidence.");
  }
  if (category === "quick") {
    return completionContract(["summary", "findings", "evidenceRefs"], "Quick read lane completion with findings and evidence.");
  }
  return completionContract(["summary", "evidenceRefs"], "Fleet lane completion with cited evidence.");
}

export function resolveFleetLanePolicy(input: ResolveFleetLanePolicyInput): ResolveFleetLanePolicyResult {
  const laneRole = requiredFleetLaneRole(input.laneRole);
  const preset = laneRole ? rolePresets[laneRole] : undefined;
  const fleetCategory = requiredFleetLaneCategory(input.fleetCategory) ?? preset?.category;

  if (!laneRole && !fleetCategory) {
    return {
      providerAdapter: input.providerAdapter,
      metadata: input.metadata
    };
  }

  const category = fleetCategory ?? "standard";
  const providerAdapter = input.providerAdapter ?? preset?.providerAdapter ?? categoryAdapters[category];
  const fleet: FleetLaneMetadata = {
    schemaVersion: "fleet-lane.v1",
    laneRole,
    category,
    providerAdapter,
    readOnly: preset?.readOnly ?? (category === "quick" || category === "gate"),
    modelPolicy: modelPolicyFromAdapter(providerAdapter),
    completionContract: preset?.completionContract ?? categoryContract(category),
    operatingRules: preset?.operatingRules ?? [
      "Stay within the delegated scope.",
      "Ask before crossing lane claims.",
      "Complete with cited evidence."
    ]
  };

  return {
    laneRole,
    fleetCategory: category,
    providerAdapter,
    metadata: {
      ...(input.metadata ?? {}),
      fleet
    },
    fleet
  };
}

function laneLabel(item: { index?: number; label?: string; fleet?: FleetLaneMetadata }): string {
  const prefix = item.label ?? (item.index === undefined ? "fleet lane" : `batch item ${item.index}`);
  const role = item.fleet?.laneRole ?? item.fleet?.category;
  return role ? `${prefix} (${role})` : prefix;
}

export function assertFleetLaneClaims(input: {
  fleet?: FleetLaneMetadata;
  laneClaims?: string[];
  metadata?: Record<string, unknown>;
  label?: string;
}): void {
  if (!input.fleet || input.fleet.readOnly) return;
  const claims = normalizedClaims(input.laneClaims);
  const claimPolicy = readClaimPolicy(input.metadata);
  if (claims.length === 0 && !claimPolicy.allowMissingClaims) {
    throw new Error(
      `Writable ${laneLabel(input)} requires laneClaims. Add laneClaims for the files or directories this lane may edit, or set metadata.fleetClaimPolicy.allowMissingClaims with a reason for an intentional exception.`
    );
  }
}

export function assertFleetBatchLaneClaims(input: {
  items: FleetLaneClaimPreflightItem[];
  metadata?: Record<string, unknown>;
}): void {
  const writeItems = input.items.map((item, index) => {
    const policy = resolveFleetLanePolicy({
      laneRole: item.laneRole,
      fleetCategory: item.fleetCategory,
      providerAdapter: item.providerAdapter,
      metadata: item.metadata ?? input.metadata
    });
    assertFleetLaneClaims({
      fleet: policy.fleet,
      laneClaims: item.laneClaims,
      metadata: item.metadata ?? input.metadata,
      label: laneLabel({ index, label: item.label, fleet: policy.fleet })
    });
    return {
      index,
      label: laneLabel({ index, label: item.label, fleet: policy.fleet }),
      fleet: policy.fleet,
      laneClaims: normalizedClaims(item.laneClaims),
      claimPolicy: readClaimPolicy(item.metadata ?? input.metadata)
    };
  }).filter((item) => item.fleet && !item.fleet.readOnly && item.laneClaims.length > 0);

  for (let leftIndex = 0; leftIndex < writeItems.length; leftIndex += 1) {
    const left = writeItems[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < writeItems.length; rightIndex += 1) {
      const right = writeItems[rightIndex]!;
      for (const leftClaim of left.laneClaims) {
        for (const rightClaim of right.laneClaims) {
          if (!claimsMayOverlap(leftClaim, rightClaim)) continue;
          if (left.claimPolicy.allowOverlap || right.claimPolicy.allowOverlap) continue;
          throw new Error(
            `Writable fleet lane claims overlap between ${left.label} (${leftClaim}) and ${right.label} (${rightClaim}). Split the laneClaims, sequence the lanes, or set metadata.fleetClaimPolicy.allowOverlap with a reason when the overlap is intentional.`
          );
        }
      }
    }
  }
}

export function readFleetLaneMetadata(metadata?: Record<string, unknown>): FleetLaneMetadata | undefined {
  const fleet = metadata?.fleet;
  if (!isRecord(fleet) || fleet.schemaVersion !== "fleet-lane.v1") return undefined;
  const category = normalizeFleetLaneCategory(typeof fleet.category === "string" ? fleet.category : undefined);
  const providerAdapter = typeof fleet.providerAdapter === "string" ? fleet.providerAdapter : undefined;
  const completionContract = fleet.completionContract;
  if (!category || !providerAdapter || !isRecord(completionContract)) return undefined;
  const requiredResultFields = Array.isArray(completionContract.requiredResultFields)
    ? completionContract.requiredResultFields.filter((field): field is FleetCompletionField => typeof field === "string")
    : [];
  if (requiredResultFields.length === 0) return undefined;
  return {
    schemaVersion: "fleet-lane.v1",
    laneRole: normalizeFleetLaneRole(typeof fleet.laneRole === "string" ? fleet.laneRole : undefined),
    category,
    providerAdapter,
    readOnly: fleet.readOnly === true,
    modelPolicy: isRecord(fleet.modelPolicy)
      ? {
          provider: typeof fleet.modelPolicy.provider === "string" ? fleet.modelPolicy.provider : "codex",
          model: typeof fleet.modelPolicy.model === "string" ? fleet.modelPolicy.model : providerAdapter,
          reasoningEffort: typeof fleet.modelPolicy.reasoningEffort === "string" ? fleet.modelPolicy.reasoningEffort : undefined,
          serviceTier: "standard"
        }
      : modelPolicyFromAdapter(providerAdapter),
    completionContract: {
      schemaVersion: "fleet-completion.v1",
      requiredResultFields,
      description: typeof completionContract.description === "string" ? completionContract.description : "Fleet lane completion contract.",
      externalVerifierRequired: completionContract.externalVerifierRequired === true
    },
    operatingRules: Array.isArray(fleet.operatingRules)
      ? fleet.operatingRules.filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0)
      : []
  };
}

export function fleetCompletionRequiredShape(task: WorkflowTask): Record<string, unknown> {
  return completionRequiredShape(readFleetLaneMetadata(task.metadata));
}

export function fleetCompletionResultExample(task: WorkflowTask): string {
  return completionResultExample(readFleetLaneMetadata(task.metadata));
}

export function validateFleetCompletionResult(input: {
  task: WorkflowTask;
  status: WorkflowTask["status"];
  safeResult?: Record<string, unknown>;
}): void {
  if (input.status !== "succeeded") return;
  validateFleetLaneCompletionResult(readFleetLaneMetadata(input.task.metadata), input);
}

/** Why a just-stored successful completion can never make the fleet ready; undefined when it can. */
export function describeFleetCompletionReadiness(input: {
  task: WorkflowTask;
  status: WorkflowTask["status"];
  safeResult?: Record<string, unknown>;
}): FleetCompletionReadiness | undefined {
  if (input.status !== "succeeded") return undefined;
  return describeFleetLaneCompletionReadiness(readFleetLaneMetadata(input.task.metadata), input.safeResult);
}

export function summarizeFleetJoinVerification(tasks: readonly WorkflowTask[], actors?: readonly HubActor[]): FleetJoinVerification {
  return summarizeFleetLaneJoinVerification(tasks.map((task) => ({ task, fleet: readFleetLaneMetadata(task.metadata) })), actors);
}

// The public half of each leaf. Named, not `export *`: the helpers the leaves share with this module
// (normalizers, matchers, the metadata-level entry points) stay off the @serai/core surface.
export {
  checkFleetLaneClaimPath,
  fleetLaneClaimCoversPath,
  fleetLaneClaimStaticPrefix,
  fleetLaneClaimsMayOverlap,
  normalizeFleetLaneClaims,
  type FleetLaneClaimPathCheck
} from "./fleet-lanes/claims.js";
export {
  FLEET_REVIEW_APPROVE_VERDICTS,
  FLEET_REVIEW_REJECT_VERDICTS,
  FLEET_VERIFICATION_NOT_PASSED_CODE,
  FleetCompletionContractViolationError,
  classifyFleetReviewDecision,
  classifyFleetVerificationStatus,
  fleetCompletionExample,
  fleetVerificationSatisfied,
  laneDiagnosticsTestCommand,
  laneDiagnosticsWorkspaces,
  planLaneDiagnostics,
  renderLaneDiagnosticsEntries,
  resolveFleetReadinessPrecedence,
  type FleetCompletionReadiness,
  type FleetJoinReasonCode,
  type FleetJoinVerification,
  type FleetReadinessPrecedence,
  type FleetReadinessReasonCode,
  type FleetReviewDecisionClass,
  type FleetVerificationStatusClass,
  type LaneDiagnosticsGroup,
  type LaneDiagnosticsPlan
} from "./fleet-lanes/completion-contract.js";
