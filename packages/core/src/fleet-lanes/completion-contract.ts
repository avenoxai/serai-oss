// Fleet completion contract: the example shapes a lane's result must follow, the diagnostics plan,
// result validation, the review verdict vocabulary, and the join gate that decides when writable
// executor lanes are verified. Moved out of fleet-lanes.ts (A-FLEET-LANES-SPLIT). Everything here
// works on already-resolved FleetLaneMetadata; fleet-lanes.ts reads that metadata off a task and
// keeps the task-level entry points as one-line wrappers. Runtime imports reach only ./claims.js
// (the fleet-lanes.ts imports are type-only), so this leaf never forms an ESM cycle with its barrel.
import type { FleetCompletionContract, FleetCompletionField, FleetLaneMetadata } from "../fleet-lanes.js";
// Type-only on purpose: acceptance-contract.ts links zod, and this leaf is on the slim hook graph.
import type { AcceptanceActorOwnerRow } from "../verification/acceptance-contract.js";
import type { WorkflowTask } from "../types.js";
import { claimCoversCandidate, normalizePathSegments, normalizedClaim } from "./claims.js";

export interface FleetJoinVerification {
  schemaVersion: "fleet-join-verification.v1";
  required: boolean;
  ready: boolean;
  requiredExecutorTaskIds: string[];
  approvedVerifierTaskIds: string[];
  rejectedVerifierTaskIds: string[];
  unanchoredVerifierTaskIds: string[];
  unverifiedExecutorTaskIds: string[];
  /**
   * Succeeded lanes whose own verificationStatus is not `passed` (issue #189): an executor that
   * reports failed/blocked cannot be covered, and a verifier that approves without a passed
   * verification covers nobody. Any entry here keeps `ready` false whatever the review decision.
   */
  verificationNotPassedTaskIds: string[];
  /** Stable machine codes naming why `ready` is false; empty exactly when `ready` is true. */
  reasonCodes: FleetJoinReasonCode[];
  /**
   * Advisory only: reviewer/executor independence never changes `ready` or `reasonCodes`.
   *
   * Derived from hub-recorded facts, never from a lane's result. A task's actor is
   * `assignedActorId ?? actorId`: the one identity the hub lets claim and complete it
   * (`assertActorCanCompleteTask`), so an unassigned lane counts as its creator's. Owners come from
   * the actor directory the caller read under scope. The three lists are independent: a verifier
   * with one unresolved owner is still listed as same-owner for an executor whose owner resolved.
   * Present only when the caller supplied the directory.
   */
  independence?: {
    sameActorVerifierTaskIds: string[];
    sameOwnerVerifierTaskIds: string[];
    ownerUnresolvedTaskIds: string[];
  };
  /** Current fleet readers resolve review declarations, not executed checker identity/coverage. */
  proof?: {
    basis: "executor-anchored-review-declarations";
    verifierIdentity: "unavailable";
    independentChallengeCoverage: "unavailable";
    landingAuthority: false;
  };
  notes: string[];
}

export const FLEET_VERIFICATION_NOT_PASSED_CODE = "verification_not_passed";

export type FleetJoinReasonCode = typeof FLEET_VERIFICATION_NOT_PASSED_CODE | "verifier_rejected" | "executor_unverified";
export type FleetVerificationStatusClass = "passed" | "failed" | "blocked" | "missing" | "unknown";
export type FleetReviewDecisionClass = "approve" | "reject" | "missing" | "unknown";
export type FleetReadinessReasonCode = typeof FLEET_VERIFICATION_NOT_PASSED_CODE | "review_rejected" | "review_not_approved";

export interface FleetReadinessPrecedence {
  ready: boolean;
  verification: FleetVerificationStatusClass;
  decision: FleetReviewDecisionClass;
  /** Present exactly when `ready` is false. */
  reasonCode?: FleetReadinessReasonCode;
}

/** What a completing lane is told when its own result can never make the fleet ready. */
export interface FleetCompletionReadiness {
  schemaVersion: "fleet-completion-readiness.v1";
  ready: false;
  reasonCode: typeof FLEET_VERIFICATION_NOT_PASSED_CODE;
  verificationStatus: FleetVerificationStatusClass;
  reviewDecision?: FleetReviewDecisionClass;
  message: string;
}

/** Shared with fleet-lanes.ts so role, category, status and verdict tokens normalize one way. */
export function normalizedToken(value: string): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const completionExampleValues: Record<FleetCompletionField, unknown> = {
  summary: "done",
  findings: ["finding with evidence"],
  planPath: "path/to/plan.md",
  acceptanceCriteria: ["targeted verification passes"],
  riskRegister: ["risk and mitigation"],
  commands: ["pnpm test"],
  touchedFiles: ["path/to/file.ts"],
  diagnostics: [{
    status: "passed",
    command: "pnpm test",
    scope: "path/to/file.ts",
    evidenceRef: "path/to/test.ts"
  }],
  evidenceRefs: ["path/to/test.ts"],
  verificationStatus: "passed",
  surfaceEvidence: ["scenario passed"],
  adversarialCases: ["invalid input rejected"],
  reviewDecision: "approve",
  reviewedTaskIds: ["task_reviewed"],
  reviewedHeads: { task_reviewed: "0123456789abcdef0123456789abcdef01234567" }
};

/** The `--result` shape a lane's contract demands, filled with example values; summary-only without one. */
export function completionRequiredShape(fleet?: FleetLaneMetadata): Record<string, unknown> {
  const fields = fleet?.completionContract.requiredResultFields ?? ["summary"];
  return Object.fromEntries(fields.map((field) => [field, completionExampleValues[field]]));
}

export function completionResultExample(fleet?: FleetLaneMetadata): string {
  return `--result '${JSON.stringify(completionRequiredShape(fleet))}'`;
}

/**
 * The delegation brief's placeholder per completion field. A Record rather than an if-ladder: a new
 * FleetCompletionField without a placeholder fails typecheck instead of silently rendering "...".
 */
const completionPlaceholderValues: Record<FleetCompletionField, unknown> = {
  summary: "...",
  findings: "...",
  planPath: "...",
  acceptanceCriteria: "...",
  riskRegister: "...",
  commands: ["..."],
  touchedFiles: ["..."],
  diagnostics: [{ command: "...", scope: "...", status: "passed", evidenceRef: "..." }],
  evidenceRefs: ["..."],
  verificationStatus: "passed|failed|blocked",
  surfaceEvidence: "...",
  adversarialCases: ["..."],
  reviewDecision: "approve|reject|revise",
  reviewedTaskIds: ["..."],
  reviewedHeads: { task_executor: "0123456789abcdef0123456789abcdef01234567" }
};

export function fleetCompletionExample(contract: FleetCompletionContract): Record<string, unknown> {
  const example: Record<string, unknown> = {};
  for (const field of contract.requiredResultFields) {
    // Stored metadata may name a field outside the typed vocabulary; it keeps the bare placeholder.
    // Values are cloned because the brief rewrites example fields in place.
    example[field] = Object.hasOwn(completionPlaceholderValues, field) ? structuredClone(completionPlaceholderValues[field]) : "...";
  }
  return example;
}

export class FleetCompletionContractViolationError extends Error {
  readonly code = "completion_contract_violation";

  constructor(
    readonly taskId: string,
    readonly problems: string[],
    readonly requiredShape: Record<string, unknown>,
    message: string
  ) {
    super(message);
    this.name = "FleetCompletionContractViolationError";
  }
}

function hasUsefulValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

const passedDiagnosticStatuses = new Set(["pass", "passed", "clean", "ok", "success", "succeeded", "unchanged"]);
const repoWideDiagnosticScopes = new Set([".", "*", "**", "all", "full", "full-repo", "full-suite", "monorepo", "repo", "repository", "workspace"]);
const packageScopePaths: Record<string, string> = {
  "@serai/bench": "packages/bench",
  "@serai/cli": "apps/cli",
  "@serai/core": "packages/core",
  "@serai/mcp-server": "apps/mcp-server",
  "@serai/web": "apps/web"
};

/**
 * G167: assembling a completion contract's `diagnostics` by hand — mapping every touched file
 * to its owning workspace, picking a path-covering `scope`, and remembering the evidenceRef —
 * was fully manual, and read-only diff gates had no scoped runner at all. This is the pure
 * half of `hub lane diagnostics`: touched files in, per-workspace scoped test plan out.
 */
export interface LaneDiagnosticsGroup {
  /** pnpm workspace that owns these files, e.g. "@serai/core". */
  packageName: string;
  /** Repo-relative path used as the diagnostics `scope`; path-covers every file in the group. */
  scope: string;
  /** Scoped test command for the workspace. */
  command: string;
  files: string[];
}

export interface LaneDiagnosticsPlan {
  touchedFiles: string[];
  groups: LaneDiagnosticsGroup[];
  /** Touched files under no known workspace (docs, supabase/, scripts/, repo root). */
  unmapped: string[];
}

export function laneDiagnosticsWorkspaces(): Array<{ packageName: string; path: string }> {
  return Object.entries(packageScopePaths)
    .map(([packageName, path]) => ({ packageName, path }))
    // Deepest path first so a nested workspace wins over a shallower prefix.
    .sort((left, right) => right.path.length - left.path.length || left.path.localeCompare(right.path));
}

export function laneDiagnosticsTestCommand(packageName: string): string {
  return `pnpm --filter ${packageName} test`;
}

export function planLaneDiagnostics(input: { touchedFiles: string[] }): LaneDiagnosticsPlan {
  const workspaces = laneDiagnosticsWorkspaces();
  const touchedFiles = [...new Set(input.touchedFiles.map(normalizedClaim).filter(Boolean))].sort();
  const byPackage = new Map<string, LaneDiagnosticsGroup>();
  const unmapped: string[] = [];
  for (const file of touchedFiles) {
    const owner = workspaces.find(({ path }) => file === path || file.startsWith(`${path}/`));
    if (!owner) {
      unmapped.push(file);
      continue;
    }
    const group = byPackage.get(owner.packageName) ?? {
      packageName: owner.packageName,
      scope: owner.path,
      command: laneDiagnosticsTestCommand(owner.packageName),
      files: []
    };
    group.files.push(file);
    byPackage.set(owner.packageName, group);
  }
  return {
    touchedFiles,
    groups: [...byPackage.values()].sort((left, right) => left.packageName.localeCompare(right.packageName)),
    unmapped
  };
}

/**
 * Render a plan (plus each group's observed outcome) as the exact `diagnostics` array
 * `validateFleetCompletionResult` accepts: passed status + command + path-covering scope +
 * evidenceRef.
 */
export function renderLaneDiagnosticsEntries(
  plan: LaneDiagnosticsPlan,
  outcomes: Record<string, { status: string; evidenceRef: string }>
): Array<Record<string, unknown>> {
  return plan.groups.map((group) => {
    const outcome = outcomes[group.packageName];
    return {
      status: outcome?.status ?? "pending",
      command: group.command,
      scope: group.scope,
      evidenceRef: outcome?.evidenceRef ?? "",
      touchedFiles: group.files
    };
  });
}

function hasDiagnosticEvidenceRef(item: Record<string, unknown>): boolean {
  return hasUsefulValue(item.evidenceRef) || hasUsefulValue(item.evidenceRefs);
}

function passedDiagnosticEntries(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => {
    if (!isRecord(item)) return false;
    const status = typeof item.status === "string" ? normalizedToken(item.status) : "";
    return passedDiagnosticStatuses.has(status) && hasUsefulValue(item.command) && hasUsefulValue(item.scope) && hasDiagnosticEvidenceRef(item);
  });
}

function diagnosticScopeCandidates(scope: unknown): string[] {
  if (typeof scope !== "string") return [];
  const rawScopes = scope.split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean);
  const candidates = new Set<string>();
  for (const raw of rawScopes) {
    // Diagnostics commonly annotate an exact source path with the checked
    // symbol. The suffix is evidence detail, not part of the filesystem path.
    // Require whitespace around :: so ordinary path punctuation is unchanged.
    const pathScope = raw.split(/\s+::\s+/, 1)[0] ?? raw;
    // Preserve the explicit repo-wide token before path normalization removes dot segments.
    const normalizedRaw = pathScope === "." ? "." : normalizePathSegments(pathScope).replace(/\/$/, "");
    if (!normalizedRaw) continue;
    candidates.add(normalizedRaw);
    const packagePath = Object.hasOwn(packageScopePaths, normalizedRaw) ? packageScopePaths[normalizedRaw] : undefined;
    if (packagePath) candidates.add(packagePath);
  }
  return [...candidates];
}

function diagnosticScopeCoversTouchedFile(scope: unknown, touchedFile: string): boolean {
  const normalizedTouched = normalizedClaim(touchedFile);
  if (!normalizedTouched) return true;
  for (const candidate of diagnosticScopeCandidates(scope)) {
    if (repoWideDiagnosticScopes.has(normalizedToken(candidate))) return true;
    if (claimCoversCandidate(candidate, normalizedTouched)) return true;
  }
  return false;
}

function missingTouchedFileDiagnostics(result: Record<string, unknown>): string[] {
  const touchedFiles = arrayOfStrings(result.touchedFiles).map(normalizedClaim).filter(Boolean);
  if (touchedFiles.length === 0) return [];
  const diagnostics = passedDiagnosticEntries(result.diagnostics);
  if (diagnostics.length === 0) return touchedFiles;
  return touchedFiles.filter((file) => !diagnostics.some((diagnostic) => diagnosticScopeCoversTouchedFile(diagnostic.scope, file)));
}

/**
 * Validate a successful completion against the lane's resolved contract. fleet-lanes.ts
 * `validateFleetCompletionResult` skips unsuccessful completions and resolves the metadata.
 */
export function validateFleetLaneCompletionResult(
  fleet: FleetLaneMetadata | undefined,
  input: { task: WorkflowTask; safeResult?: Record<string, unknown> }
): void {
  const required = fleet?.completionContract.requiredResultFields ?? [];
  if (required.length === 0) return;

  const result = input.safeResult ?? {};
  const missing = required.filter((field) => !hasUsefulValue(result[field]));
  const role = fleet?.laneRole ?? "fleet";
  const rolePrefix = fleet?.laneRole ? `${fleet.laneRole} ` : "";
  const problems = missing.map((field) => `result.${field} is required for ${role} lanes`);
  const legacyClauses: string[] = [];
  if (missing.length > 0) {
    legacyClauses.push(`successful completion requires result fields: ${missing.join(", ")}`);
  }
  if (required.includes("verificationStatus") && !missing.includes("verificationStatus")) {
    const value = result.verificationStatus;
    if (typeof value !== "string" || !["passed", "failed", "blocked"].includes(normalizedToken(value))) {
      problems.push("result.verificationStatus must be passed, failed, or blocked");
      legacyClauses.push("successful completion verificationStatus must be passed, failed, or blocked");
    }
  }
  if (required.includes("diagnostics") && passedDiagnosticEntries(result.diagnostics).length === 0) {
    problems.push("diagnostics must include at least one passed entry with command, scope, and evidenceRef");
    legacyClauses.push("successful completion diagnostics must include at least one passed diagnostic entry with command, scope, and evidenceRef");
  }
  if (required.includes("diagnostics") && required.includes("touchedFiles")) {
    const uncovered = missingTouchedFileDiagnostics(result);
    if (uncovered.length > 0) {
      problems.push(...uncovered.map((file) =>
        `diagnostics must include at least one passed entry whose scope covers touched file ${file}`
      ));
      legacyClauses.push(`successful completion diagnostics must cover every touched file. Missing diagnostic coverage for: ${uncovered.join(", ")}`);
    }
  }
  if (required.includes("reviewDecision") && !isRecognizedReviewDecision(result)) {
    problems.push("result.reviewDecision must be a recognizable approve, reject, or revise verdict");
    legacyClauses.push("successful completion reviewDecision must be a recognizable approve, reject, or revise verdict");
  }
  if (fleet?.laneRole === "code-reviewer" && reviewedTaskIds(result).includes("*")) {
    problems.push('result.reviewedTaskIds ["*"] is reserved for gate-reviewer lanes');
    legacyClauses.push('reviewedTaskIds ["*"] is reserved for gate-reviewer lanes. Name the exact executor task ids covered by this review');
  }
  if (result.reviewedHeads !== undefined) {
    const rawHeads = result.reviewedHeads;
    const exactTaskIds = reviewedTaskIds(result).filter((taskId) => taskId !== "*");
    const entries = typeof rawHeads === "object" && rawHeads !== null && !Array.isArray(rawHeads)
      ? Object.entries(rawHeads)
      : [];
    const malformed = entries.some(([taskId, headSha]) =>
      !taskId.trim() ||
      typeof headSha !== "string" ||
      !/^[a-f0-9]{40}$/i.test(headSha.trim())
    );
    if (entries.length === 0 || malformed) {
      problems.push("result.reviewedHeads must map reviewed executor task ids to full commit SHAs");
      legacyClauses.push("when provided, reviewedHeads must bind reviewed executor task ids to immutable full commit SHAs");
    } else {
      const headTaskIds = entries.map(([taskId]) => taskId.trim()).sort();
      const expectedTaskIds = [...exactTaskIds].sort();
      if (
        headTaskIds.length !== expectedTaskIds.length ||
        headTaskIds.some((taskId, index) => taskId !== expectedTaskIds[index])
      ) {
        problems.push("result.reviewedHeads keys must exactly match result.reviewedTaskIds");
        legacyClauses.push("reviewedHeads cannot omit or add executor task ids");
      }
    }
  }
  if (problems.length > 0) {
    const requiredShape = completionRequiredShape(fleet);
    throw new FleetCompletionContractViolationError(
      input.task.id,
      problems,
      requiredShape,
      `Workflow task ${input.task.id} is a ${rolePrefix}fleet lane; ${legacyClauses.join("; ")}. ` +
      `Problems: ${problems.join("; ")}. Example: ${completionResultExample(fleet)}.`
    );
  }
}

function arrayOfStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return [];
}

function evidenceRefStrings(result?: Record<string, unknown>): string[] {
  return [...arrayOfStrings(result?.evidenceRefs), ...arrayOfStrings(result?.evidenceRef)];
}

function hasEvidence(result?: Record<string, unknown>): boolean {
  return evidenceRefStrings(result).length > 0;
}

function normalizedEvidenceValue(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.includes("/") || trimmed.includes("\\")
    ? normalizePathSegments(trimmed).replace(/\/$/, "")
    : trimmed;
}

function addEvidenceAnchor(anchors: Set<string>, value: unknown): void {
  for (const item of arrayOfStrings(value)) {
    const normalized = normalizedEvidenceValue(item);
    if (normalized) anchors.add(normalized);
  }
}

function executorEvidenceAnchors(task: WorkflowTask): Set<string> {
  const anchors = new Set<string>();
  if (task.resultReceiptId) anchors.add(task.resultReceiptId);
  const result = task.safeResult;
  if (!result) return anchors;

  addEvidenceAnchor(anchors, result.evidenceRefs);
  addEvidenceAnchor(anchors, result.evidenceRef);
  addEvidenceAnchor(anchors, result.touchedFiles);
  if (Array.isArray(result.diagnostics)) {
    for (const diagnostic of result.diagnostics) {
      if (!isRecord(diagnostic)) continue;
      addEvidenceAnchor(anchors, diagnostic.evidenceRefs);
      addEvidenceAnchor(anchors, diagnostic.evidenceRef);
      addEvidenceAnchor(anchors, diagnostic.scope);
    }
  }
  return anchors;
}

function verifierEvidenceAnchors(result?: Record<string, unknown>): Set<string> {
  return new Set(evidenceRefStrings(result).map(normalizedEvidenceValue).filter((item): item is string => Boolean(item)));
}

function verifierEvidenceAnchorsExecutor(verifierResult: Record<string, unknown> | undefined, executorTask: WorkflowTask): boolean {
  const verifierAnchors = verifierEvidenceAnchors(verifierResult);
  if (verifierAnchors.size === 0) return false;
  const executorAnchors = executorEvidenceAnchors(executorTask);
  for (const anchor of verifierAnchors) {
    if (executorAnchors.has(anchor)) return true;
  }
  return false;
}

function normalizedReviewDecision(result?: Record<string, unknown>): string | undefined {
  const value = result?.reviewDecision;
  if (typeof value !== "string") return undefined;
  return normalizedToken(value);
}

/**
 * The review verdict vocabulary, as normalized tokens (trimmed, lower-cased, `_`/space -> `-`).
 * An approve verdict anchors a join; a reject verdict blocks it. The delegation brief and the
 * post-compact restore restate a subset as prose; fleet-join-verification.test.ts holds that prose
 * to these sets.
 */
export const FLEET_REVIEW_APPROVE_VERDICTS: ReadonlySet<string> = new Set(["approve", "approved", "pass", "passed", "ready"]);
export const FLEET_REVIEW_REJECT_VERDICTS: ReadonlySet<string> = new Set(["reject", "rejected", "revise", "changes-requested", "blocked", "fail", "failed"]);

function isApprovedDecision(result?: Record<string, unknown>): boolean {
  return FLEET_REVIEW_APPROVE_VERDICTS.has(normalizedReviewDecision(result) ?? "");
}

function isRejectedDecision(result?: Record<string, unknown>): boolean {
  return FLEET_REVIEW_REJECT_VERDICTS.has(normalizedReviewDecision(result) ?? "");
}

function isRecognizedReviewDecision(result?: Record<string, unknown>): boolean {
  return isApprovedDecision(result) || isRejectedDecision(result);
}

function isAbsentValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim().length === 0);
}

/** Only the three validated tokens are recognized; any other present value is `unknown`. */
export function classifyFleetVerificationStatus(value: unknown): FleetVerificationStatusClass {
  if (isAbsentValue(value)) return "missing";
  if (typeof value !== "string") return "unknown";
  const token = normalizedToken(value);
  return token === "passed" || token === "failed" || token === "blocked" ? token : "unknown";
}

export function classifyFleetReviewDecision(value: unknown): FleetReviewDecisionClass {
  if (isAbsentValue(value)) return "missing";
  if (typeof value !== "string") return "unknown";
  const token = normalizedToken(value);
  if (FLEET_REVIEW_APPROVE_VERDICTS.has(token)) return "approve";
  if (FLEET_REVIEW_REJECT_VERDICTS.has(token)) return "reject";
  return "unknown";
}

/**
 * True when a lane's own verification does not stand in the way of readiness: it `passed`, or the
 * lane's contract does not declare verificationStatus and the result carries none. A present value
 * that is not `passed` never satisfies it, declared or not.
 */
export function fleetVerificationSatisfied(verificationStatus: unknown, verificationRequired = true): boolean {
  const verification = classifyFleetVerificationStatus(verificationStatus);
  return verification === "passed" || (verification === "missing" && !verificationRequired);
}

/**
 * The verificationStatus x reviewDecision precedence table (issue #189, fail closed). An approve
 * verdict makes a lane ready only when verification passed; failed, blocked, and unrecognized
 * statuses block whatever the reviewer decided, and so does a missing status unless the caller
 * states that the lane's contract does not declare one (`verificationRequired: false`). A reject
 * verdict keeps its own code so the reviewer's stated decision is never rewritten.
 */
export function resolveFleetReadinessPrecedence(input: {
  verificationStatus: unknown;
  reviewDecision: unknown;
  verificationRequired?: boolean;
}): FleetReadinessPrecedence {
  const verification = classifyFleetVerificationStatus(input.verificationStatus);
  const decision = classifyFleetReviewDecision(input.reviewDecision);
  const reasonCode: FleetReadinessReasonCode | undefined = decision === "reject"
    ? "review_rejected"
    : !fleetVerificationSatisfied(input.verificationStatus, input.verificationRequired ?? true)
    ? FLEET_VERIFICATION_NOT_PASSED_CODE
    : decision !== "approve"
    ? "review_not_approved"
    : undefined;
  return { ready: reasonCode === undefined, verification, decision, ...(reasonCode ? { reasonCode } : {}) };
}

function contractDeclaresVerificationStatus(fleet: FleetLaneMetadata): boolean {
  return fleet.completionContract.requiredResultFields.includes("verificationStatus");
}

/**
 * Completion-time half of the rule: the result is stored as the honest record it is, and the caller
 * is told with a stable code when that record can never make the fleet ready. Undefined when the
 * lane's verification does not block readiness.
 */
export function describeFleetLaneCompletionReadiness(
  fleet: FleetLaneMetadata | undefined,
  safeResult: Record<string, unknown> | undefined
): FleetCompletionReadiness | undefined {
  if (!fleet) return undefined;
  const verifier = isVerifierLane(fleet);
  if (!verifier && !(fleet.readOnly === false && fleet.completionContract.externalVerifierRequired === true)) return undefined;
  const verificationRequired = contractDeclaresVerificationStatus(fleet);
  if (fleetVerificationSatisfied(safeResult?.verificationStatus, verificationRequired)) return undefined;
  const verification = classifyFleetVerificationStatus(safeResult?.verificationStatus);
  const decision = verifier ? classifyFleetReviewDecision(safeResult?.reviewDecision) : undefined;
  if (decision === "reject") return undefined;
  return {
    schemaVersion: "fleet-completion-readiness.v1",
    ready: false,
    reasonCode: FLEET_VERIFICATION_NOT_PASSED_CODE,
    verificationStatus: verification,
    ...(decision ? { reviewDecision: decision } : {}),
    message: verifier
      ? `Completion recorded, but verificationStatus is ${verification}: this review cannot make the fleet ready, whatever its reviewDecision. Only verificationStatus passed with an approve verdict does.`
      : `Completion recorded, but verificationStatus is ${verification}: this lane cannot be verified for the fleet join, even if a reviewer approves it.`
  };
}

function reviewedTaskIds(result?: Record<string, unknown>): string[] {
  return [...new Set([
    ...arrayOfStrings(result?.reviewedTaskIds),
    ...arrayOfStrings(result?.reviewedTaskId)
  ])];
}

function isVerifierLane(fleet: FleetLaneMetadata | undefined): boolean {
  return fleet?.laneRole === "code-reviewer" || fleet?.laneRole === "gate-reviewer";
}

/**
 * The owning user of an actor, by the rule `resolveAcceptanceOwners` applies
 * (verification/acceptance-contract.ts): exactly one directory row in this workspace carrying a
 * non-blank owner; a missing, foreign-workspace, ownerless or ambiguous actor does not resolve.
 * Restated here rather than imported because that module links zod and this leaf runs on every
 * hook fire; fleet-join-verification.test.ts pins the two against each other.
 */
function laneActorOwner(
  actors: readonly AcceptanceActorOwnerRow[],
  workspaceId: string,
  actorId: string
): string | undefined {
  const rows = actors.filter((actor) => actor.workspaceId === workspaceId && actor.id === actorId);
  const owner = rows.length === 1 ? rows[0]!.ownerId : undefined;
  return typeof owner === "string" && owner.trim() ? owner : undefined;
}

/** The join gate over each task paired with its resolved fleet metadata (fleet-lanes.ts resolves it). */
export function summarizeFleetLaneJoinVerification(
  lanes: ReadonlyArray<{ task: WorkflowTask; fleet?: FleetLaneMetadata }>,
  actors?: readonly AcceptanceActorOwnerRow[]
): FleetJoinVerification {
  const fleetTasks = lanes
    .filter((item): item is { task: WorkflowTask; fleet: FleetLaneMetadata } => Boolean(item.fleet));

  const requiredExecutorTaskIds = fleetTasks
    .filter((item) =>
      item.task.status === "succeeded" &&
      item.fleet.completionContract.externalVerifierRequired === true &&
      item.fleet.readOnly === false
    )
    .map((item) => item.task.id);

  const verificationNotPassedTaskIds = fleetTasks
    .filter((item) =>
      requiredExecutorTaskIds.includes(item.task.id) &&
      !fleetVerificationSatisfied(item.task.safeResult?.verificationStatus, contractDeclaresVerificationStatus(item.fleet))
    )
    .map((item) => item.task.id);
  const coverableExecutorTaskIds = requiredExecutorTaskIds.filter((taskId) => !verificationNotPassedTaskIds.includes(taskId));

  const requiredSet = new Set(requiredExecutorTaskIds);
  const requiredTasksById = new Map(fleetTasks.map((item) => [item.task.id, item.task]));
  const approvedVerifierTaskIds: string[] = [];
  const rejectedVerifierTaskIds: string[] = [];
  const unanchoredVerifierTaskIds: string[] = [];
  const coveredExecutorTaskIds = new Set<string>();
  const sameActorVerifierTaskIds: string[] = [];
  const sameOwnerVerifierTaskIds: string[] = [];
  const ownerUnresolvedTaskIds: string[] = [];
  let independenceCheckedVerifierCount = 0;

  for (const { task, fleet } of fleetTasks) {
    if (!isVerifierLane(fleet) || task.status !== "succeeded") continue;
    const reviewed = reviewedTaskIds(task.safeResult);
    const coversAll = fleet.laneRole === "gate-reviewer" && reviewed.includes("*");
    const targetExecutorTaskIds = coversAll
      ? requiredExecutorTaskIds
      : requiredExecutorTaskIds.length === 1 && reviewed.length === 0
      ? [requiredExecutorTaskIds[0]!]
      : reviewed.filter((taskId) => requiredSet.has(taskId));
    if (actors && targetExecutorTaskIds.length > 0) {
      const verifierActorId = task.assignedActorId ?? task.actorId;
      const executorActorIds = targetExecutorTaskIds.map((taskId) => {
        const executor = requiredTasksById.get(taskId)!;
        return executor.assignedActorId ?? executor.actorId;
      });
      independenceCheckedVerifierCount += 1;
      if (executorActorIds.includes(verifierActorId)) sameActorVerifierTaskIds.push(task.id);
      const reviewerOwnerId = laneActorOwner(actors, task.workspaceId, verifierActorId);
      const executorOwnerIds = executorActorIds.map((actorId) => laneActorOwner(actors, task.workspaceId, actorId));
      if (!reviewerOwnerId || executorOwnerIds.some((ownerId) => !ownerId)) ownerUnresolvedTaskIds.push(task.id);
      // Not an `else`: an unresolved owner elsewhere must not hide a collision that did resolve.
      if (reviewerOwnerId && executorOwnerIds.includes(reviewerOwnerId)) sameOwnerVerifierTaskIds.push(task.id);
    }
    if (isRejectedDecision(task.safeResult)) {
      rejectedVerifierTaskIds.push(task.id);
      continue;
    }
    // Issue #189: an approve verdict never outranks the verifier's own verification status.
    const precedence = resolveFleetReadinessPrecedence({
      verificationStatus: task.safeResult?.verificationStatus,
      reviewDecision: task.safeResult?.reviewDecision,
      verificationRequired: contractDeclaresVerificationStatus(fleet)
    });
    if (
      precedence.reasonCode === FLEET_VERIFICATION_NOT_PASSED_CODE &&
      (precedence.decision === "approve" || precedence.verification !== "missing")
    ) {
      verificationNotPassedTaskIds.push(task.id);
      continue;
    }
    if (!precedence.ready || !hasEvidence(task.safeResult)) continue;

    const anchoredExecutorTaskIds = targetExecutorTaskIds.filter((taskId) => {
      const executorTask = coverableExecutorTaskIds.includes(taskId) ? requiredTasksById.get(taskId) : undefined;
      return executorTask ? verifierEvidenceAnchorsExecutor(task.safeResult, executorTask) : false;
    });
    if (anchoredExecutorTaskIds.length === 0) {
      unanchoredVerifierTaskIds.push(task.id);
      continue;
    }
    approvedVerifierTaskIds.push(task.id);
    for (const taskId of anchoredExecutorTaskIds) {
      coveredExecutorTaskIds.add(taskId);
    }
  }

  const unverifiedExecutorTaskIds = requiredExecutorTaskIds.filter((taskId) => !coveredExecutorTaskIds.has(taskId));
  const notes: string[] = [];
  if (requiredExecutorTaskIds.length > 0) {
    notes.push(`${requiredExecutorTaskIds.length} successful writable fleet executor lane(s) require external verifier approval.`);
  }
  if (approvedVerifierTaskIds.length > 0) {
    notes.push(`${approvedVerifierTaskIds.length} verifier lane(s) approved with executor-anchored evidence.`);
  }
  if (unanchoredVerifierTaskIds.length > 0) {
    notes.push(`Verifier task(s) lacked executor-anchored evidence: ${unanchoredVerifierTaskIds.join(", ")}.`);
  }
  if (unverifiedExecutorTaskIds.length > 0) {
    notes.push(`Unverified executor task(s): ${unverifiedExecutorTaskIds.join(", ")}.`);
  }
  if (rejectedVerifierTaskIds.length > 0) {
    notes.push(`Rejected verifier task(s): ${rejectedVerifierTaskIds.join(", ")}.`);
  }
  if (verificationNotPassedTaskIds.length > 0) {
    // First, so surfaces that show only the leading notes still name the blocking reason.
    notes.unshift(
      `Verification not passed (${FLEET_VERIFICATION_NOT_PASSED_CODE}): ${verificationNotPassedTaskIds.join(", ")}. ` +
      "A review approval cannot make these ready."
    );
  }
  if (notes.length === 0) {
    notes.push("No successful writable fleet executor lanes require external verifier approval.");
  }
  // After the default note, and only when a verifier was actually checked: the advisory line must
  // never stand in for "nothing to verify", and a group with no verifier has nothing to report.
  if (actors && independenceCheckedVerifierCount > 0) {
    notes.push(
      "Reviewer independence is advisory and does not affect fleet join readiness: " +
      `${sameActorVerifierTaskIds.length} same-actor, ${sameOwnerVerifierTaskIds.length} same-owner, ` +
      `${ownerUnresolvedTaskIds.length} owner-unresolved verifier task(s).`
    );
  }

  const reasonCodes: FleetJoinReasonCode[] = [
    ...(verificationNotPassedTaskIds.length > 0 ? [FLEET_VERIFICATION_NOT_PASSED_CODE] as const : []),
    ...(rejectedVerifierTaskIds.length > 0 ? ["verifier_rejected"] as const : []),
    ...(unverifiedExecutorTaskIds.length > 0 ? ["executor_unverified"] as const : [])
  ];

  return {
    schemaVersion: "fleet-join-verification.v1",
    required: requiredExecutorTaskIds.length > 0,
    ready: reasonCodes.length === 0,
    requiredExecutorTaskIds,
    approvedVerifierTaskIds,
    rejectedVerifierTaskIds,
    unanchoredVerifierTaskIds,
    unverifiedExecutorTaskIds,
    verificationNotPassedTaskIds,
    reasonCodes,
    ...(actors ? { independence: { sameActorVerifierTaskIds, sameOwnerVerifierTaskIds, ownerUnresolvedTaskIds } } : {}),
    // Never read a lane-authored verifierProof or cache digest as host admission.
    proof: { basis: "executor-anchored-review-declarations", verifierIdentity: "unavailable",
      independentChallengeCoverage: "unavailable", landingAuthority: false },
    notes
  };
}
