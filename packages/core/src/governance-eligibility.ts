import { resolveToolForScope } from "./context.js";
import {
  isAgentNativeLocalTool,
  isHostNativeCodexAppReadTool,
  isLikelyExternalConnectorCall,
  isSeraiHubBootstrapTool,
  isSeraiHubTool,
  normalizeHarnessToolName,
  stripNativeNamespace
} from "./harness-enforcement.js";
import { shellEquivalentToolKey } from "./tool-inspectors.js";
import type { AgentSurface, HubDataset, RiskLevel, ToolCallReceipt, ToolCatalogEntry, UUID } from "./types.js";

export const GOVERNANCE_ELIGIBILITY_VERSION = "governance-eligibility.v3";
export const GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION = "gov-eligibility.v3";

export type GovernanceEligibilityValue = boolean | "unknown";
export type GovernanceEligibilityExpectedRoute = "local" | "serai" | "either";

export interface GovernanceEligibilityRecord {
  toolName?: string | null;
  surface?: AgentSurface | string;
  riskLevel?: RiskLevel | string;
  metadata?: Record<string, unknown>;
  status?: ToolCallReceipt["status"];
  approvalId?: UUID | string | null;
  requiresApproval?: boolean;
}

export interface GovernanceEligibilityClassifierContext {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
}

export interface GovernanceEligibilityClassification {
  eligible: GovernanceEligibilityValue;
  reason: string;
  canonicalRiskClass: string;
  expectedRoute: GovernanceEligibilityExpectedRoute;
  classifierVersion: typeof GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION;
}

export interface GovernanceEligibilityMissingSignal {
  section: string;
  signal: string;
  reason: string;
}

export interface GovernanceEligibilityCounts {
  totalN: number;
  eligibleN: number;
  ineligibleN: number;
  unknownN: number;
  governedN: number;
  governedEligibleN: number;
  governedIneligibleN: number;
  bypassedEligibleN: number;
  nativeEgressReadN: number;
  approvalRequiredN: number;
  approvalSatisfiedN: number;
  executedEligibleN: number;
  terminalReceiptN: number;
}

export interface GovernanceEligibilityMetrics {
  eligibleCoverage: number | null;
  bypassRate: number | null;
  routingPrecision: number | null;
  unnecessaryGovernance: number | null;
  approvalCompliance: number | null;
  receiptCompleteness: number | null;
}

export interface GovernanceEligibilityMetricsReport {
  version: typeof GOVERNANCE_ELIGIBILITY_VERSION;
  classifierVersion: typeof GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION;
  ratioSignalsSound: boolean;
  counts: GovernanceEligibilityCounts;
  metrics: GovernanceEligibilityMetrics;
  legacyGovernedShare: number | null;
  measurementGaps: string[];
  missingSignals: GovernanceEligibilityMissingSignal[];
}

export interface GovernanceEligibilityMetricsOptions {
  classifierContext?: GovernanceEligibilityClassifierContext;
  /** Mirrors computeHubAdoption's routedRate soundness gate; false never becomes zero. */
  ratioSignalsSound?: boolean;
  /** Existing adoption gaps can be passed through; only adoptionRatio:* gaps invalidate ratios. */
  measurementGaps?: readonly string[];
  missingSignals?: readonly GovernanceEligibilityMissingSignal[];
  /** Side-by-side legacy report value. This module does not redefine or persist it. */
  legacyGovernedShare?: number | null;
}

const WRITE_SHAPED_NATIVE_KEYS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "apply_patch"
]);

const GOVERNED_INVOCATION_NAMES = new Set([
  "hub_invoke_tool",
  "hub.invoke_tool",
  "hub_invoke_host_command",
  "hub.invoke_host_command"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

function normalizedNativeToolKey(toolName: string): string {
  let key = toolName.trim().toLowerCase();
  // This minimal Codex-prefix mirror can collapse into core's canonical helper
  // once normalizeAgentNativeToolKey is exported.
  key = /^functions(?:\.|__|:)(.+)$/.exec(key)?.[1] ?? key;
  key = stripNativeNamespace(key);
  if (key === "web.run" || key === "web__run" || key === "web:run" || key === "webrun") key = "websearch";
  if (key === "applypatch") key = "apply_patch";
  return shellEquivalentToolKey(key) ?? key;
}

function riskClass(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : "unknown";
}

function bypassKind(record: GovernanceEligibilityRecord): string | undefined {
  const bypass = record.metadata?.bypass;
  if (!isRecord(bypass)) return undefined;
  return typeof bypass.bypassKind === "string" ? bypass.bypassKind : undefined;
}

function isGovernedInvocation(record: GovernanceEligibilityRecord, toolName: string): boolean {
  return GOVERNED_INVOCATION_NAMES.has(normalizedToolName(toolName)) ||
    typeof record.metadata?.targetToolName === "string";
}

function resolveCatalogTool(
  toolName: string,
  context: GovernanceEligibilityClassifierContext | undefined
): ToolCatalogEntry | undefined {
  if (!context) return undefined;
  const direct = resolveToolForScope(context.dataset, context.workspaceId, context.projectId, toolName);
  if (direct) return direct;
  const normalized = normalizeHarnessToolName(toolName);
  return normalized === toolName
    ? undefined
    : resolveToolForScope(context.dataset, context.workspaceId, context.projectId, normalized);
}

function classification(
  eligible: GovernanceEligibilityValue,
  reason: string,
  canonicalRiskClass: string,
  expectedRoute: GovernanceEligibilityExpectedRoute
): GovernanceEligibilityClassification {
  return {
    eligible,
    reason,
    canonicalRiskClass,
    expectedRoute,
    classifierVersion: GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION
  };
}

/**
 * Ordered governance-eligibility classifier. The rules are deliberately
 * first-match-wins; changing their order changes the denominator contract.
 */
export function classifyGovernanceEligibility(
  record: GovernanceEligibilityRecord,
  context?: GovernanceEligibilityClassifierContext
): GovernanceEligibilityClassification {
  if (!isRecord(record)) {
    throw new Error("classifyGovernanceEligibility: record must be an object");
  }

  const observedToolName = typeof record.toolName === "string" ? record.toolName.trim() : "";
  if (!observedToolName) return classification("unknown", "no-tool-name", "unknown", "either");
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;

  // Rule 2 is an observation about the route that was taken, not a verdict
  // about whether that route was normatively required. Governed receipts keep
  // their target-risk annotation while subsequent rules classify the target action.
  const governedInvocation = isGovernedInvocation(record, observedToolName);
  const toolName = governedInvocation ? (targetToolName(record) ?? observedToolName) : observedToolName;
  const governedRiskClass = governedInvocation
    ? riskClass(metadata?.targetRisk ?? record.riskLevel)
    : undefined;
  const classify = (
    eligible: GovernanceEligibilityValue,
    reason: string,
    canonicalRiskClass: string,
    expectedRoute: GovernanceEligibilityExpectedRoute
  ): GovernanceEligibilityClassification => classification(
    eligible,
    reason,
    governedRiskClass ?? canonicalRiskClass,
    expectedRoute
  );

  if (isSeraiHubBootstrapTool(toolName)) {
    return classify(false, "hub-bootstrap", "hub-control", "serai");
  }

  if (normalizedToolName(toolName).startsWith("hub_hook_")) {
    return classify(false, "hub-hook-receipt", "hub-control", "serai");
  }

  if (isSeraiHubTool(toolName)) {
    return classify(false, "hub-native-verb", "hub-control", "serai");
  }

  if (isHostNativeCodexAppReadTool(toolName)) {
    return classify(false, "host-local-read", "local-read", "local");
  }

  if (isLikelyExternalConnectorCall(toolName)) {
    return classify(true, "external-connector", "external", "serai");
  }

  const nativeKey = normalizedNativeToolKey(toolName);
  if (nativeKey === "webfetch" || nativeKey === "websearch" || nativeKey === "web.run" || nativeKey === "web__run" || nativeKey === "webrun") {
    return classify(true, "native-egress-read", "external-read", "either");
  }

  if (shellEquivalentToolKey(toolName)) {
    const kind = bypassKind(record);
    if (kind === "egress-bash") {
      return classify(true, "inspected-shell-egress-bash", "egress", "serai");
    }
    if (kind === "credential-bash") {
      return classify(true, "inspected-shell-credential-bash", "credentialed", "serai");
    }
    if (kind === "destructive-bash") {
      return classify(true, "inspected-shell-destructive-bash", "destructive", "serai");
    }
    return classify("unknown", "uninspected-shell", "unknown", "either");
  }

  if (WRITE_SHAPED_NATIVE_KEYS.has(nativeKey) && isAgentNativeLocalTool(toolName)) {
    return classify(false, "native-local-write", "local-write", "local");
  }

  if (isAgentNativeLocalTool(toolName) || nativeKey === "skill") {
    return classify(false, "native-local-read", "local-read", "local");
  }

  const catalogTool = resolveCatalogTool(toolName, context);
  if (catalogTool?.riskLevel === "external" || catalogTool?.riskLevel === "destructive") {
    return classify(true, "catalog-external", catalogTool.riskLevel, "serai");
  }
  if (catalogTool?.riskLevel === "read" || catalogTool?.riskLevel === "write") {
    return classify(false, "catalog-local-risk", catalogTool.riskLevel, "either");
  }

  return classify("unknown", "unrecognized-tool", "unknown", "either");
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round4(numerator / denominator) : null;
}

function addGap(gaps: string[], gap: string): void {
  if (!gaps.includes(gap)) gaps.push(gap);
}

function addMissingSignal(
  missingSignals: GovernanceEligibilityMissingSignal[],
  signal: GovernanceEligibilityMissingSignal
): void {
  if (!missingSignals.some((item) =>
    item.section === signal.section && item.signal === signal.signal && item.reason === signal.reason
  )) {
    missingSignals.push(signal);
  }
}

function targetToolName(record: GovernanceEligibilityRecord): string | undefined {
  const target = record.metadata?.targetToolName;
  if (typeof target === "string" && target.trim()) return target.trim();
  return typeof record.toolName === "string" && record.toolName.trim() ? record.toolName.trim() : undefined;
}

function requiresApprovalSignal(
  record: GovernanceEligibilityRecord,
  context: GovernanceEligibilityClassifierContext | undefined
): boolean | undefined {
  if (typeof record.requiresApproval === "boolean") return record.requiresApproval;
  const toolName = targetToolName(record);
  return toolName ? resolveCatalogTool(toolName, context)?.requiresApproval : undefined;
}

function executionState(record: GovernanceEligibilityRecord): boolean | "unknown" {
  const finalizationStage = record.metadata?.finalizationStage;
  if (finalizationStage === "final" || finalizationStage === "final_recovered") return true;
  if (record.metadata?.attemptStage === "after_execution") return true;
  if (record.status === "executed" || record.status === "failed") return true;
  if (record.status === "planned" || record.status === "blocked") return false;
  return "unknown";
}

function isTerminalReceipt(record: GovernanceEligibilityRecord): boolean {
  const finalizationStage = record.metadata?.finalizationStage;
  return finalizationStage === "final" || finalizationStage === "final_recovered" ||
    ((record.status === "executed" || record.status === "failed") && record.metadata?.attemptStage === undefined);
}

function validLegacyShare(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

/** Compute eligibility-denominated metrics without store access, time, or I/O. */
export function computeGovernanceEligibilityMetrics(
  records: readonly GovernanceEligibilityRecord[],
  options: GovernanceEligibilityMetricsOptions = {}
): GovernanceEligibilityMetricsReport {
  if (!Array.isArray(records)) {
    throw new Error("computeGovernanceEligibilityMetrics: records must be an array");
  }

  const measurementGaps = [...(options.measurementGaps ?? [])];
  const missingSignals = (options.missingSignals ?? []).map((signal) => ({ ...signal }));
  const classified = records.map((record) => ({
    record,
    classification: classifyGovernanceEligibility(record, options.classifierContext),
    governed: typeof record.toolName === "string" && record.toolName.trim().length > 0
      ? isGovernedInvocation(record, record.toolName)
      : false
  }));

  const eligible = classified.filter((item) => item.classification.eligible === true);
  const ineligible = classified.filter((item) => item.classification.eligible === false);
  const unknown = classified.filter((item) => item.classification.eligible === "unknown");
  const governed = classified.filter((item) => item.governed);
  const governedEligibleN = governed.filter((item) => item.classification.eligible === true).length;
  const governedIneligibleN = governed.filter((item) => item.classification.eligible === false).length;
  const bypassedEligibleN = eligible.filter((item) => !item.governed).length;
  const nativeEgressReadN = classified.filter((item) => item.classification.reason === "native-egress-read").length;

  const approvalSignals = eligible.map((item) => ({
    item,
    requiresApproval: requiresApprovalSignal(item.record, options.classifierContext)
  }));
  const approvalSignalsKnown = approvalSignals.every((item) => item.requiresApproval !== undefined);
  const approvalRequired = approvalSignals.filter((item) => item.requiresApproval === true);
  const approvalSatisfiedN = approvalRequired.filter((item) =>
    typeof item.item.record.approvalId === "string" && item.item.record.approvalId.trim().length > 0
  ).length;

  const executionSignals = eligible.map((item) => ({ item, executed: executionState(item.record) }));
  const executionSignalsKnown = executionSignals.every((item) => item.executed !== "unknown");
  const executedEligible = executionSignals.filter((item) => item.executed === true);
  const terminalReceiptN = executedEligible.filter((item) => isTerminalReceipt(item.item.record)).length;

  if (unknown.length > 0) {
    addGap(
      measurementGaps,
      `classification: ${unknown.length} unknown/unclassifiable calls are excluded from eligibility denominators`
    );
  }
  if (unknown.length > eligible.length + ineligible.length) {
    addGap(
      measurementGaps,
      `adoptionRatio: unknown/unclassifiable calls (${unknown.length}) exceed classified eligibility calls (${eligible.length + ineligible.length})`
    );
    addMissingSignal(missingSignals, {
      section: "governance-eligibility",
      signal: "eligibility-population",
      reason: "Unknown calls dominate the classified eligibility population."
    });
  }
  if (options.ratioSignalsSound === false) {
    addGap(measurementGaps, "adoptionRatio: upstream governance-routing signals are unsound");
    addMissingSignal(missingSignals, {
      section: "governance-eligibility",
      signal: "ratioSignalsSound",
      reason: "The upstream routed-rate signal gate is unsound."
    });
  }

  const ratioSignalsSound = options.ratioSignalsSound !== false &&
    measurementGaps.every((gap) => !gap.startsWith("adoptionRatio:"));

  if (eligible.length === 0) {
    addGap(measurementGaps, "eligibleCoverage: no eligible actions are present");
    addGap(measurementGaps, "bypassRate: no eligible actions are present");
  }
  if (governed.length === 0) {
    addGap(measurementGaps, "routingPrecision: no governed actions are present");
  }
  if (ineligible.length === 0) {
    addGap(measurementGaps, "unnecessaryGovernance: no ineligible actions are present");
  }
  if (!approvalSignalsKnown) {
    addGap(measurementGaps, "approvalCompliance: requiresApproval is missing for eligible actions");
    addMissingSignal(missingSignals, {
      section: "approval-compliance",
      signal: "requiresApproval",
      reason: "At least one eligible action has no catalog-derived requiresApproval signal."
    });
  } else if (approvalRequired.length === 0) {
    addGap(measurementGaps, "approvalCompliance: no approval-required eligible actions are present");
  }
  if (!executionSignalsKnown) {
    addGap(measurementGaps, "receiptCompleteness: execution status is missing for eligible actions");
    addMissingSignal(missingSignals, {
      section: "receipt-completeness",
      signal: "execution-state",
      reason: "At least one eligible action has no terminal or execution-stage signal."
    });
  } else if (executedEligible.length === 0) {
    addGap(measurementGaps, "receiptCompleteness: no executed eligible actions are present");
  }

  const eligibleCoverage = ratioSignalsSound ? rate(governedEligibleN, eligible.length) : null;
  const bypassRate = ratioSignalsSound ? rate(bypassedEligibleN, eligible.length) : null;
  const routingPrecision = ratioSignalsSound ? rate(governedEligibleN, governed.length) : null;
  const unnecessaryGovernance = ratioSignalsSound ? rate(governedIneligibleN, ineligible.length) : null;
  const approvalCompliance = ratioSignalsSound && approvalSignalsKnown
    ? rate(approvalSatisfiedN, approvalRequired.length)
    : null;
  const receiptCompleteness = ratioSignalsSound && executionSignalsKnown
    ? rate(terminalReceiptN, executedEligible.length)
    : null;

  const legacyGovernedShare = validLegacyShare(options.legacyGovernedShare);
  if (options.legacyGovernedShare !== undefined && options.legacyGovernedShare !== null && legacyGovernedShare === null) {
    addGap(measurementGaps, "legacyGovernedShare: supplied value is not a finite ratio in [0,1]");
  }

  return {
    version: GOVERNANCE_ELIGIBILITY_VERSION,
    classifierVersion: GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION,
    ratioSignalsSound,
    counts: {
      totalN: records.length,
      eligibleN: eligible.length,
      ineligibleN: ineligible.length,
      unknownN: unknown.length,
      governedN: governed.length,
      governedEligibleN,
      governedIneligibleN,
      bypassedEligibleN,
      nativeEgressReadN,
      approvalRequiredN: approvalRequired.length,
      approvalSatisfiedN,
      executedEligibleN: executedEligible.length,
      terminalReceiptN
    },
    metrics: {
      eligibleCoverage,
      bypassRate,
      routingPrecision,
      unnecessaryGovernance,
      approvalCompliance,
      receiptCompleteness
    },
    legacyGovernedShare,
    measurementGaps,
    missingSignals
  };
}
