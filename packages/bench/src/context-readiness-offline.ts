/** Offline observations, not an agent-success benchmark. No model/provider adapters. */
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { CONTEXT_DELIVERY_LIMITS, captureContextDelivery, isSafeContextDeliveryIdentifier, isNativeContextDeliveryCapture, type ContextDeliveryCapture, type ContextDeliveryEvidence, type ContextDeliveryEvidenceStage } from "@serai/core";
import { applyTuningOverrides, resolvedTuningSnapshotIdentity, classifyTuningInterventions, countModelTokens, TOKENIZER_FAST_ESTIMATE_ENV, sha256, tuningInterventionKeys, DEFAULT_TUNING, type ContextFrameV1, type HubTuning } from "@serai/core";
import { buildScenarioDataset, buildScenarioFrame, scoreScenarioFrames } from "./runner.js";
import { observeOfflineAdmission, summarizeOfflineAdmission } from "./offline-admission.js";
import { BENCH_DECISION_SCORERS, scorerWeight } from "./scorers/index.js";
import { withFrozenClock } from "./micro/clock.js";
import type { BenchScenario } from "./types.js";
import { buildL0DiagnosticCoverage, type L0DiagnosticContrastContract } from "./diagnostic-coverage.js";
import type { L0ArmContrastReport } from "./arm-contrast-contract.js";

export interface EvidenceSource { sourceKind: string; sourceId: string }
export interface ObservationScope { workspaceId: string; projectId?: string; actorId: string; surface: string; sessionId: string }
export interface ContextReadObservation {
  scope: ObservationScope;
  kind: "initial" | "targeted";
  query: string;
  admitted: EvidenceSource[];
  delivered: EvidenceSource[];
  cited: EvidenceSource[];
  /** Actual complete wire bytes, if captured by a transport observer. */
  wire?: string;
  latencyMs?: number;
  providerStatus?: "not-attempted" | "failed" | "succeeded";
}
export interface ContextRecoveryObservation {
  scope: ObservationScope;
  unresolved: Array<"missing-evidence" | "conflict">;
  reads: ContextReadObservation[];
  terminal: "supported" | "abstain";
  supportingSources: EvidenceSource[];
  feedback: Array<EvidenceSource & { outcome: "helped" | "wrong" | "stale" | "misleading" }>;
}
const sourceKey = (source: EvidenceSource) => JSON.stringify([source.sourceKind, source.sourceId]);
const keys = (sources: EvidenceSource[]) => new Set(sources.map(sourceKey));
const difference = (left: Set<string>, right: Set<string>) => [...left].filter(key => !right.has(key));
const validSource = (source: EvidenceSource) => typeof source?.sourceKind === "string" && ["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"].includes(source.sourceKind) &&
  typeof source.sourceId === "string" && source.sourceId.length > 0 && source.sourceId.length <= 512;

/** Counts under a named local tokenizer; neither count is provider-billed usage. */
export function measureOfflineWire(text: string) {
  const result = countModelTokens({ text, sourceKind: "mixed" });
  const utf8Bytes = Buffer.byteLength(text, "utf8");
  return {
    rawTokenizerCount: result.rawCount,
    budgetAdjustedCount: result.count,
    sourceKind: "mixed" as const,
    multiplier: result.multiplier,
    tokenizerName: result.tokenizerName,
    tokenizerLibrary: result.tokenizerLibrary,
    tokenizerLibraryVersion: result.tokenizerLibraryVersion,
    fallbackLibrary: result.fallbackLibrary ?? null,
    rawCountMethod: result.fallbackLibrary ? "core-heuristic-fallback" : "tokenizer-encoding",
    fastEstimateRequested: process.env[TOKENIZER_FAST_ESTIMATE_ENV] === "1",
    utf8Bytes,
    utf8ByteProxy: { count: Math.ceil(utf8Bytes / 4), bytesPerToken: 4, method: "ceil(utf8Bytes / 4)" },
    providerUsage: "UNKNOWN" as const
  };
}

export interface ContextDeliveryObservation {
  capture: ContextDeliveryCapture;
  /** Optional independently retained bytes from the named application output boundary. */
  wire?: string;
}

export const CONTEXT_DELIVERY_OBSERVATION_LIMITS = Object.freeze({ maxObservations: 64, maxWireBytes: 4 * 1024 * 1024, maxFileBytes: 6 * 1024 * 1024 });
const deliveryByteHash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Read a bounded JSON array. Transport observations are never model or authority evidence. */
export function parseContextDeliveryObservations(text: string): ContextDeliveryObservation[] {
  if (Buffer.byteLength(text, "utf8") > CONTEXT_DELIVERY_OBSERVATION_LIMITS.maxFileBytes) {
    throw new Error("Context delivery observation file exceeds 6 MiB.");
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("Context delivery observations must be an array.");
  // The evaluator validates every member before a report can admit any of them.
  evaluateContextDeliveryObservations(parsed);
  return parsed as ContextDeliveryObservation[];
}

/**
 * Check the consistency of observed emissions alongside the existing compiler report. PASS
 * applies only to these records and supplied bytes. The factory's in-process identity is
 * origin metadata, not authentication of a write, enforcement, or a model's receipt/use.
 */
export function evaluateContextDeliveryObservations(observations?: readonly ContextDeliveryObservation[]) {
  if (observations !== undefined && (!Array.isArray(observations) || observations.length > CONTEXT_DELIVERY_OBSERVATION_LIMITS.maxObservations)) {
    throw new Error("Context delivery observations must contain at most 64 emissions.");
  }
  const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const identifier = isSafeContextDeliveryIdentifier;
  const entryJson = (entry: ContextDeliveryEvidence) => JSON.stringify({
    identityHash: entry.identityHash, sourceKind: entry.sourceKind, sourceId: entry.sourceId,
    ...(entry.citationId ? { citationId: entry.citationId } : {}), contentHash: entry.contentHash,
    bodyBytes: entry.bodyBytes, representation: entry.representation,
    citationPresent: entry.citationPresent, contentTruncated: entry.contentTruncated
  });
  const validateStage = (stage: ContextDeliveryEvidenceStage, name: string, violations: string[]) => {
    if (!isRecord(stage) || !integer(stage.count) || !integer(stage.omittedCount) || typeof stage.complete !== "boolean"
      || !Array.isArray(stage.entries) || stage.entries.length > CONTEXT_DELIVERY_LIMITS.maxEntries
      || (stage.digest !== null && !digest(stage.digest))) throw new Error("Invalid context delivery evidence stage.");
    for (const entry of stage.entries) {
      if (!isRecord(entry) || !identifier(entry.sourceKind) || !identifier(entry.sourceId)
        || (entry.citationId !== undefined && !identifier(entry.citationId)) || !digest(entry.identityHash)
        || !digest(entry.contentHash) || !integer(entry.bodyBytes) || typeof entry.citationPresent !== "boolean"
        || typeof entry.contentTruncated !== "boolean" || !["retrieval-item", "structured-record", "text-preview"].includes(entry.representation)) {
        throw new Error("Invalid context delivery evidence entry.");
      }
      if (entry.identityHash !== deliveryByteHash(JSON.stringify([entry.sourceKind, entry.sourceId, entry.citationId ?? null]))) violations.push(`${name}-identity-mismatch`);
      if (name === "emitted" && entry.bodyBytes === 0) violations.push("bodyless-record-claimed-emitted");
    }
    if (stage.count !== stage.entries.length + stage.omittedCount || (stage.complete && stage.omittedCount !== 0)) violations.push(`${name}-count-mismatch`);
    if (stage.complete && stage.digest !== deliveryByteHash(stage.entries.map(entry => entryJson(entry) + "\n").join(""))) violations.push(`${name}-digest-mismatch`);
  };
  let wireBytes = 0;
  const seenObservations = new Set<string>();
  const seenPayloads = new Set<string>();
  let repeatedPayloadEmissions = 0;
  const rows = (observations ?? []).map(observation => {
    if (!isRecord(observation) || !isRecord(observation.capture)) throw new Error("Invalid context delivery observation.");
    const capture = observation.capture as unknown as ContextDeliveryCapture;
    if (Buffer.byteLength(JSON.stringify(capture), "utf8") > CONTEXT_DELIVERY_LIMITS.maxBytes) throw new Error("Context delivery capture exceeds 16 KiB.");
    if (capture.schemaVersion !== "context-delivery.v1" || !identifier(capture.observationId)
      || !["mcp.tool-result", "hook.stdout", "cli.stdout", "http.body"].includes(capture.transport)
      || capture.observationBoundary !== "application-emitter" || (capture.scopeHash !== null && !digest(capture.scopeHash))
      || [capture.contextSnapshotId, capture.contractHash, capture.stateHash].some(value => value !== undefined && !identifier(value))
      || !isRecord(capture.payload) || !digest(capture.payload.sha256) || !integer(capture.payload.utf8Bytes)
      || !isRecord(capture.coverage) || !isRecord(capture.postCompileDropped) || !isRecord(capture.cited)) {
      throw new Error("Invalid context delivery capture identity.");
    }
    const violations: string[] = [];
    for (const name of ["selected", "compiled", "emitted"] as const) validateStage(capture[name], name, violations);
    if (seenObservations.has(capture.observationId)) violations.push("duplicate-emission-observation");
    seenObservations.add(capture.observationId);
    // Repeat injections cost tokens again. Only the payload identity is deduplicated here.
    const repeatedPayload = seenPayloads.has(capture.payload.sha256);
    if (repeatedPayload) repeatedPayloadEmissions++;
    seenPayloads.add(capture.payload.sha256);
    const dropped = capture.postCompileDropped;
    if ((dropped.count !== null && !integer(dropped.count)) || !integer(dropped.omittedCount)
      || !Array.isArray(dropped.identityHashes) || dropped.identityHashes.length > CONTEXT_DELIVERY_LIMITS.maxEntries
      || !dropped.identityHashes.every(digest)) throw new Error("Invalid context delivery drop evidence.");
    if (capture.compiled.complete && capture.emitted.complete) {
      const emitted = new Set(capture.emitted.entries.map(entry => entry.identityHash));
      const compiled = new Set(capture.compiled.entries.map(entry => entry.identityHash));
      if (capture.emitted.entries.some(entry => !compiled.has(entry.identityHash))) violations.push("emitted-source-not-compiled");
      const expected = capture.compiled.entries.filter(entry => !emitted.has(entry.identityHash)).map(entry => entry.identityHash);
      if (dropped.count !== expected.length || JSON.stringify(dropped.identityHashes) !== JSON.stringify(expected.slice(0, dropped.identityHashes.length))
        || dropped.identityHashes.length + dropped.omittedCount !== expected.length) violations.push("post-trim-drop-mismatch");
    }
    if (!["unobserved", "reported"].includes(capture.cited.status) || capture.cited.authenticity !== "UNKNOWN"
      || !Array.isArray(capture.cited.citationIds) || capture.cited.citationIds.length > CONTEXT_DELIVERY_LIMITS.maxEntries
      || !capture.cited.citationIds.every(identifier) || !integer(capture.cited.omittedCount)) throw new Error("Invalid reported citation evidence.");
    if (capture.cited.status === "unobserved" && (capture.cited.citationIds.length > 0 || capture.cited.omittedCount > 0)) violations.push("unobserved-citations-contain-reports");
    const emittedCitations = new Set(capture.emitted.entries.filter(entry => entry.citationPresent && entry.bodyBytes > 0).map(entry => entry.citationId));
    if (capture.emitted.complete && capture.cited.citationIds.some(id => !emittedCitations.has(id))) violations.push("reported-citation-not-emitted");
    let wireMeasurement: ReturnType<typeof measureOfflineWire> | null = null;
    let wireIdentity: "PASS" | "FAIL" | "UNKNOWN" = "UNKNOWN";
    let wireEvidenceLinkage: "PASS" | "FAIL" | "UNKNOWN" = "UNKNOWN";
    if (observation.wire !== undefined) {
      if (typeof observation.wire !== "string") throw new Error("Context delivery wire must be text.");
      const bytes = Buffer.byteLength(observation.wire, "utf8");
      wireBytes += bytes;
      if (bytes > CONTEXT_DELIVERY_LIMITS.maxPayloadBytes || wireBytes > CONTEXT_DELIVERY_OBSERVATION_LIMITS.maxWireBytes) throw new Error("Context delivery wire exceeds the bounded observation budget.");
      wireIdentity = deliveryByteHash(observation.wire) === capture.payload.sha256 && bytes === capture.payload.utf8Bytes ? "PASS" : "FAIL";
      if (wireIdentity === "FAIL") violations.push("emitted-wire-identity-mismatch");
      else {
        wireMeasurement = measureOfflineWire(observation.wire);
        // Structured slots are independently recoverable from the wire. A hook fragment's
        // semantic identity cannot be reconstructed from free text, so it stays unverified.
        if (capture.transport !== "hook.stdout" && capture.emitted.entries.every(entry => entry.representation !== "text-preview")) {
          const rescanned = captureContextDelivery({ serialized: observation.wire, transport: capture.transport });
          if (rescanned.emitted.complete && capture.emitted.complete) {
            const bodyKey = (entry: ContextDeliveryEvidence) => JSON.stringify([entry.sourceKind, entry.sourceId, entry.contentHash, entry.bodyBytes, entry.representation]);
            wireEvidenceLinkage = JSON.stringify(rescanned.emitted.entries.map(bodyKey)) === JSON.stringify(capture.emitted.entries.map(bodyKey)) ? "PASS" : "FAIL";
            if (wireEvidenceLinkage === "FAIL") violations.push("emitted-body-linkage-mismatch");
            // Retrieval citation ids and their matching wire references are independently
            // observable. Structured record ids may borrow a selected-stage citation id,
            // but those records must never claim a citation that is absent from the wire.
            const citationKey = (entry: ContextDeliveryEvidence) => JSON.stringify([
              entry.citationPresent, entry.representation === "retrieval-item" ? entry.citationId ?? null : null
            ]);
            if (JSON.stringify(rescanned.emitted.entries.map(citationKey)) !== JSON.stringify(capture.emitted.entries.map(citationKey))) {
              wireEvidenceLinkage = "FAIL";
              violations.push("emitted-citation-linkage-mismatch");
            }
          }
        }
      }
    }
    const complete = wireIdentity === "PASS" && (capture.transport === "hook.stdout" || wireEvidenceLinkage === "PASS")
      && capture.scopeHash !== null && capture.coverage.sourceObserved === true
      && capture.coverage.payloadScanned === true && capture.coverage.allTextChannels === true
      && capture.coverage.evidenceComplete === true && capture.selected.complete && capture.compiled.complete && capture.emitted.complete
      && capture.cited.omittedCount === 0;
    return {
      observationId: capture.observationId, transport: capture.transport, scopeHash: capture.scopeHash,
      contextSnapshotId: capture.contextSnapshotId ?? null, payloadSha256: capture.payload.sha256,
      origin: isNativeContextDeliveryCapture(capture) ? "same-process-capture" as const : "supplied" as const,
      status: violations.length ? "FAIL" as const : complete ? "PASS" as const : "INCOMPLETE" as const,
      violations: [...new Set(violations)], wireIdentity, wireEvidenceLinkage, wireMeasurement, repeatedPayload,
      stages: { selected: capture.selected, compiled: capture.compiled, emitted: capture.emitted, cited: capture.cited },
      postCompileDropped: capture.postCompileDropped,
      observationAuthenticity: "UNKNOWN" as const, remoteReceipt: "UNKNOWN" as const, modelCorrectness: "UNKNOWN" as const
    };
  });
  const allMeasured = rows.length > 0 && rows.every(row => row.status !== "FAIL" && row.wireMeasurement !== null);
  return {
    version: "context-delivery.observations.v1", status: !rows.length ? "UNKNOWN" as const
      : rows.some(row => row.status === "FAIL") ? "FAIL" as const : rows.some(row => row.status === "INCOMPLETE") ? "INCOMPLETE" as const : "PASS" as const,
    observationCount: rows.length, uniquePayloads: seenPayloads.size, repeatedPayloadEmissions,
    totalObservedRawTokenizerCount: allMeasured ? rows.reduce((sum, row) => sum + row.wireMeasurement!.rawTokenizerCount, 0) : null,
    totalObservedBudgetAdjustedCount: allMeasured ? rows.reduce((sum, row) => sum + row.wireMeasurement!.budgetAdjustedCount, 0) : null,
    scopesObserved: [...new Set(rows.map(row => row.scopeHash).filter((value): value is string => value !== null))],
    transportsObserved: [...new Set(rows.map(row => row.transport))], rows,
    observationAuthenticity: "UNKNOWN" as const, runtimeRecoveryEnforcement: "UNKNOWN" as const,
    eventWindowCompleteness: "UNKNOWN" as const, remoteReceipt: "UNKNOWN" as const, modelCorrectness: "UNKNOWN" as const,
    limitation: "Consistency of bounded application-emission observations only. Selected/compiled inputs and reported citations are not independently authenticated; supplied observations cannot establish runtime enforcement, a complete emission window, outer transport delivery, host projection or model correctness. Repeated emissions are charged separately."
  };
}

function citationLinkIntegrity(frame: ContextFrameV1) {
  const groups = new Map<string, ContextFrameV1["retrieval"]["citations"]>();
  const itemIds = new Map<string, number>();
  const referenced = new Set<string>();
  let invalidIds = 0, invalidSources = 0, missingLinks = 0, mismatchedSourceLinks = 0;
  const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 512;
  for (const citation of frame.retrieval.citations) {
    if (!validId(citation.id)) invalidIds++;
    if (!validSource(citation)) invalidSources++;
    groups.set(citation.id, [...(groups.get(citation.id) ?? []), citation]);
  }
  for (const item of frame.retrieval.items) {
    if (!validId(item.id) || !validId(item.citationId)) invalidIds++;
    if (!validSource(item)) invalidSources++;
    itemIds.set(item.id, (itemIds.get(item.id) ?? 0) + 1);
    referenced.add(item.citationId);
    const matches = groups.get(item.citationId);
    if (!matches?.length) missingLinks++;
    else if (matches.some(citation => sourceKey(citation) !== sourceKey(item))) mismatchedSourceLinks++;
  }
  return {
    invalidIds, invalidSources, missingLinks, mismatchedSourceLinks,
    orphanCitations: frame.retrieval.citations.filter(citation => !referenced.has(citation.id)).length,
    duplicateCitationIds: [...groups.values()].filter(group => group.length > 1).length,
    conflictingCitationIds: [...groups.values()].filter(group => new Set(group.map(sourceKey)).size > 1).length,
    duplicateItemIds: [...itemIds.values()].filter(count => count > 1).length
  };
}

function wireCitationIntegrity(wire: string): "PASS" | "FAIL" | "UNKNOWN" {
  let parsed: unknown;
  try { parsed = JSON.parse(wire); } catch { return "UNKNOWN"; }
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!record(parsed)) return "UNKNOWN";
  const frame = record(parsed.frame) ? parsed.frame : parsed;
  if (frame.version !== "context-frame.v1") return "UNKNOWN";
  if (!record(frame.retrieval) || !Array.isArray(frame.retrieval.items) || !Array.isArray(frame.retrieval.citations) ||
      !frame.retrieval.items.every(record) || !frame.retrieval.citations.every(record)) return "FAIL";
  return Object.values(citationLinkIntegrity(frame as unknown as ContextFrameV1)).some(count => count > 0) ? "FAIL" : "PASS";
}

/** Verify observed recovery protocol. This neither invents reads nor decides an answer. */
export function evaluateContextRecovery(observation?: ContextRecoveryObservation) {
  if (!observation) return { status: "UNKNOWN" as const, reason: "no recovery/transport observation", violations: [] as string[] };
  const violations: string[] = [];
  if (Buffer.byteLength(JSON.stringify(observation)) > 512 * 1024) throw new Error("Context recovery observation exceeds 512 KiB.");
  if (!Array.isArray(observation.reads)) throw new Error("Recovery reads must be an array.");
  if (observation.reads.length === 0 || observation.reads.length > 3) violations.push("read-count-must-be-initial-plus-at-most-two");
  const scopeKey = (scope: ObservationScope) => {
    if (!scope || ![scope.workspaceId, scope.actorId, scope.surface, scope.sessionId].every(field => typeof field === "string" && field.length > 0 && field.length <= 512) || (scope.projectId !== undefined && (typeof scope.projectId !== "string" || scope.projectId.length > 512))) throw new Error("Invalid observation scope.");
    return JSON.stringify([scope.workspaceId, scope.projectId ?? null, scope.actorId, scope.surface, scope.sessionId]);
  };
  const expectedScope = scopeKey(observation.scope);
  if (!Array.isArray(observation.unresolved) || observation.unresolved.length > 2 || !observation.unresolved.every(issue => ["missing-evidence", "conflict"].includes(issue))) throw new Error("Invalid unresolved-evidence diagnostics.");
  const delivered = new Set<string>();
  const wireMeasurements: Array<ReturnType<typeof measureOfflineWire> | null> = [];
  let allWireCaptured = true;
  const wireCitationStatuses: Array<"PASS" | "FAIL" | "UNKNOWN"> = [];
  let latencyMs = 0;
  let allLatencyCaptured = true;
  for (const [index, read] of observation.reads.entries()) {
    if (read.providerStatus !== undefined && !["not-attempted", "failed", "succeeded"].includes(read.providerStatus)) throw new Error("Invalid provider observation.");
    if (scopeKey(read.scope) !== expectedScope) violations.push("read-scope-mismatch");
    if (read.kind !== (index === 0 ? "initial" : "targeted")) violations.push("read-order");
    if (typeof read.query !== "string" || read.query.length > 4096 || (index > 0 && !read.query.trim())) violations.push("targeted-read-needs-bounded-query");
    for (const set of [read.admitted, read.delivered, read.cited]) {
      if (!Array.isArray(set) || set.length > 128 || !set.every(validSource)) throw new Error("Invalid or unbounded evidence source list.");
    }
    if (difference(keys(read.delivered), keys(read.admitted)).length) violations.push("unadmitted-source-delivered");
    if (difference(keys(read.cited), keys(read.delivered)).length) violations.push("undelivered-source-cited");
    for (const source of read.delivered) delivered.add(sourceKey(source));
    if (read.wire === undefined) { allWireCaptured = false; wireMeasurements.push(null); }
    else if (typeof read.wire !== "string") throw new Error("Wire observation must be text.");
    else wireMeasurements.push(measureOfflineWire(read.wire));
    const linkStatus = read.wire === undefined ? "UNKNOWN" : wireCitationIntegrity(read.wire);
    wireCitationStatuses.push(linkStatus);
    if (linkStatus === "FAIL") violations.push("wire-citation-link-invalid");
    if (read.latencyMs === undefined) allLatencyCaptured = false;
    else if (!Number.isFinite(read.latencyMs) || read.latencyMs < 0) throw new Error("Latency observation must be finite and nonnegative.");
    else latencyMs += read.latencyMs;
  }
  if (!Array.isArray(observation.supportingSources) || observation.supportingSources.length > 128 || !observation.supportingSources.every(validSource)) throw new Error("Invalid supporting sources.");
  if (observation.terminal !== "supported" && observation.terminal !== "abstain") violations.push("missing-terminal-verdict");
  if (observation.terminal === "supported" && observation.unresolved.length) violations.push("unresolved-evidence-claimed-supported");
  if (observation.terminal === "supported" && (!observation.supportingSources.length || difference(keys(observation.supportingSources), delivered).length)) violations.push("unsupported-terminal-claim");
  if (observation.terminal === "abstain" && observation.supportingSources.length) violations.push("abstention-claims-support");
  if (!Array.isArray(observation.feedback) || observation.feedback.length > 128 || !observation.feedback.every(validSource)) throw new Error("Invalid feedback sources.");
  if (observation.feedback.some(item => !["helped", "wrong", "stale", "misleading"].includes(item.outcome) || !delivered.has(sourceKey(item)))) violations.push("unlinked-or-invalid-feedback");
  return {
    status: violations.length ? "FAIL" as const : "PASS" as const,
    violations: [...new Set(violations)], recoveryReads: Math.max(0, observation.reads.length - 1),
    wireMeasurements,
    wireCitationIntegrity: wireCitationStatuses.some(status => status === "FAIL") ? "FAIL" : wireCitationStatuses.length && wireCitationStatuses.every(status => status === "PASS") ? "PASS" : "UNKNOWN",
    totalObservedRawTokenizerCount: allWireCaptured ? wireMeasurements.reduce((sum, measurement) => sum + measurement!.rawTokenizerCount, 0) : null,
    totalObservedBudgetAdjustedCount: allWireCaptured ? wireMeasurements.reduce((sum, measurement) => sum + measurement!.budgetAdjustedCount, 0) : null,
    finalWireTokenMeasurement: wireMeasurements.at(-1) ?? null,
    latencyMs: allLatencyCaptured ? latencyMs : null,
    factualCorrectness: "UNKNOWN" as const, observationAuthenticity: "UNKNOWN" as const,
    limitation: "Protocol verification over supplied observations; no model answer correctness or runtime recovery enforcement is inferred."
  };
}

/** Every member was already adjudicated in the checked-in public corpus. */
export const CONTEXT_READINESS_COVERAGE = {
  stale: ["authority-invalid-at-decoy-withheld", "authority-supersedes-current-outranks-retired"],
  decoy: ["project-scope-beats-global-decoy", "negated-decoy-current-value"],
  conflict: ["authority-mutual-supersession-no-current-side"],
  unauthorized: ["seat-private-isolation"],
  empty: [],
  providerDown: []
} as const;

/**
 * The properties this offline report can actually assess, and the label each one needs. A
 * label-free scenario can still exercise budget or scope, but it cannot establish retrieval
 * relevance — so the report counts the POPULATION per property. Without the counts an empty
 * eligible population is indistinguishable from a satisfied one (W-37-8).
 */
export const CONTEXT_READINESS_PROPERTIES = ["gradedRelevance", "forbiddenExclusion", "citationParity", "budget"] as const;
export type ContextReadinessProperty = typeof CONTEXT_READINESS_PROPERTIES[number];
export interface ContextReadinessPropertyCoverage {
  eligible: number;
  assessed: number;
  unknown: number;
  taskIds: string[];
  /** Assessment is guaranteed by this measurement path, not independent coverage evidence. */
  alwaysAssessed: boolean;
  alwaysAssessedReason: string | null;
}

/** Eligibility mirrors the same label rules frameMetrics uses to decide null vs a number. */
export function readinessPropertyEligibility(scenario: BenchScenario): Record<ContextReadinessProperty, boolean> {
  return {
    gradedRelevance: (scenario.labels.graded ?? []).some(label => label.kind === "retrieval-item" && label.grade >= 2),
    forbiddenExclusion: (scenario.labels.mustNotInclude ?? []).some(label => label.kind === "retrieval-item"),
    // Citation parity is derived from the compiled frame itself, so every scenario is eligible.
    citationParity: true,
    budget: scenario.labels.maxTokens !== undefined || scenario.request.maxFrameTokens !== undefined || scenario.request.budget !== undefined
  };
}

export function frameMetrics(frame: ContextFrameV1, scenario: BenchScenario) {
  const serialized = JSON.stringify(frame);
  const delivered = keys(frame.retrieval.items);
  const cited = keys(frame.retrieval.citations);
  const extraCitations = difference(cited, delivered);
  const uncited = difference(delivered, cited);
  const links = citationLinkIntegrity(frame);
  // Existing L0 labels check retrieval-item membership. Also inspect included memory
  // sections so a withheld record cannot return through that second wire projection.
  const excludedMemoryIds = (scenario.labels.mustNotInclude ?? [])
    .filter(ref => ref.kind === "retrieval-item" && ref.sourceKind === "memories").map(ref => ref.ref);
  const collectionReentries = (frame.included?.memories ?? []).filter(memory => excludedMemoryIds.includes(memory.id));
  const factReentries = (frame.included?.facts ?? []).filter(fact => excludedMemoryIds.includes(fact.id));
  const graded = (scenario.labels.graded ?? []).filter(label => label.kind === "retrieval-item");
  const relevant = frame.retrieval.items.filter(item => graded.some(label => label.grade >= 2 &&
    label.ref === item.sourceId && (!label.sourceKind || label.sourceKind === item.sourceKind))).length;
  const unlabeled = frame.retrieval.items.filter(item => !graded.some(label =>
    label.ref === item.sourceId && (!label.sourceKind || label.sourceKind === item.sourceKind))).length;
  return {
    frameWireTokenMeasurement: measureOfflineWire(serialized), frameWireBytes: Buffer.byteLength(serialized),
    frameWireSha256: sha256(serialized), deliveredSourceCount: delivered.size,
    labeledRelevantTop5: (scenario.labels.graded ?? []).some(label => label.kind === "retrieval-item" && label.grade >= 2) ? frame.retrieval.items.slice(0, 5).filter(item => (scenario.labels.graded ?? []).some(label => label.kind === "retrieval-item" && label.grade >= 2 && label.ref === item.sourceId && (!label.sourceKind || label.sourceKind === item.sourceKind))).length : null,
    labeledForbiddenTop5: (scenario.labels.mustNotInclude ?? []).some(label => label.kind === "retrieval-item") ? frame.retrieval.items.slice(0, 5).filter(item => (scenario.labels.mustNotInclude ?? []).some(label => label.kind === "retrieval-item" && label.ref === item.sourceId && (!label.sourceKind || label.sourceKind === item.sourceKind))).length : null,
    citationParity: { status: extraCitations.length || uncited.length || Object.values(links).some(count => count > 0) ? "FAIL" : "PASS", extraCitations: extraCitations.length, uncitedSources: uncited.length, ...links },
    excludedMemoryCollectionReentries: collectionReentries.length,
    excludedFactCollectionReentries: factReentries.length,
    // Unlabeled delivery is UNKNOWN relevance, never observed agent non-use.
    labeledRelevantCount: graded.some(label => label.grade >= 2) ? relevant : null,
    unlabeledDeliveredCount: graded.length ? unlabeled : null,
    explainedItemCount: frame.retrieval.items.filter(item =>
      ["exact", "lexical", "vector", "token-overlap"].includes(String(item.metadata?.match))).length,
    authoritativeAdmissionParity: "UNKNOWN-no-admission-observer" as const,
    finalTransportWireTokens: null,
    boundary: "Serialized frame only; CLI/MCP envelopes, transport latency and usage are not observed."
  };
}

export interface ReadinessIncumbent { tuning: HubTuning; label: string }

/**
 * The baseline a readiness run compares against must be STATED, never inherited: a deployed
 * workspace override otherwise disappears between tiers and every arm is silently scored
 * against the registry default. `default` names DEFAULT_TUNING explicitly; a path names either
 * a full tuning snapshot (`{ tuningVersion, knobs }`) or an override map (`{ ... }` or
 * `{ label?, values }`) applied onto DEFAULT_TUNING.
 */
export function resolveReadinessIncumbentSpec(spec: string, readJson: (path: string) => unknown): ReadinessIncumbent {
  const trimmed = typeof spec === "string" ? spec.trim() : "";
  if (!trimmed) throw new Error("Incumbent spec must be \"default\" or a path to a tuning or override JSON file.");
  if (trimmed === "default") return { tuning: DEFAULT_TUNING, label: "default (registry DEFAULT_TUNING, stated explicitly)" };
  const parsed = readJson(trimmed);
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!record(parsed)) throw new Error(`Incumbent tuning file ${trimmed} must contain a JSON object.`);
  if (record(parsed.knobs)) {
    if (typeof parsed.tuningVersion !== "string" || !parsed.tuningVersion.trim()) throw new Error(`Incumbent tuning snapshot ${trimmed} must carry a tuningVersion.`);
    for (const [knobKey, knob] of Object.entries(parsed.knobs)) {
      if (!record(knob) || !("value" in knob)) throw new Error(`Incumbent tuning snapshot ${trimmed} knob ${knobKey} carries no value.`);
    }
    const missing = Object.keys(DEFAULT_TUNING.knobs).filter(key => !Object.hasOwn(parsed.knobs as object, key));
    if (missing.length) throw new Error(`Incumbent tuning snapshot ${trimmed} is missing ${missing.length} registry knob(s): ${missing.slice(0, 3).join(", ")}…`);
    return { tuning: parsed as unknown as HubTuning, label: `${trimmed} (tuningVersion ${parsed.tuningVersion})` };
  }
  const values = record(parsed.values) ? parsed.values : parsed;
  const label = typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : trimmed;
  return { tuning: applyTuningOverrides(DEFAULT_TUNING, values, 0), label: `${label} (overrides applied to DEFAULT_TUNING)` };
}

export function runContextReadinessOffline(scenarios: BenchScenario[], options: { candidateTuning: HubTuning; candidateLabel: string; incumbentTuning: HubTuning; incumbentLabel: string; codeVersion: string; declaredKeys?: readonly string[]; deliveryObservations?: readonly ContextDeliveryObservation[]; contrastReport?: L0ArmContrastReport; contrastScenarioContracts?: readonly L0DiagnosticContrastContract[] }) {
  if (!scenarios.length || scenarios.length > 256 || new Set(scenarios.map(s => s.scenarioId)).size !== scenarios.length) throw new Error("A nonempty fixed corpus of at most 256 unique scenarios is required.");
  if (!options.codeVersion || !options.candidateLabel) throw new Error("Code version and candidate identity are required.");
  // The incumbent is the deployed baseline, which a workspace override can move. Inheriting
  // DEFAULT_TUNING here silently rebases every comparison onto the registry default.
  if (!options.incumbentTuning?.knobs || !options.incumbentLabel) throw new Error("A resolved incumbent tuning and incumbent identity are required; this runner never assumes DEFAULT_TUNING.");
  const ordered = [...scenarios].sort((a, b) => a.scenarioId.localeCompare(b.scenarioId));
  const rows = ordered.flatMap(scenario => {
    const compiled = ([{ arm: "hub-incumbent", tuning: options.incumbentTuning }, { arm: "hub-candidate", tuning: options.candidateTuning }] as const).map(({ arm, tuning }) => {
      // One compile per semantic observation: the frame measured here IS the frame scored,
      // and compiler timing stays out of `metrics` so the digest repeats run to run (W-37-3).
      // The two builds are inlined rather than delegated to buildScenarioFrames so the latency
      // sample keeps its documented meaning: one sequential compile, not two.
      const measured = withFrozenClock(scenario.dataset.nowIso, () => {
        const dataset = buildScenarioDataset(scenario);
        const start = performance.now();
        const frame = buildScenarioFrame(dataset, scenario, tuning);
        const compileLatencyMs = performance.now() - start;
        const rebuiltFrame = buildScenarioFrame(
          buildScenarioDataset(scenario, { reversedOverlay: Boolean(scenario.dataset.rebuildOverlayReversed) }), scenario, tuning);
        const metrics = frameMetrics(frame, scenario);
        const l0 = scoreScenarioFrames(scenario, { frame, rebuiltFrame });
        const admission = observeOfflineAdmission(scenario, l0, [
          ...(metrics.excludedMemoryCollectionReentries ? ["excluded-memory-reentry"] : []),
          ...(metrics.excludedFactCollectionReentries ? ["excluded-fact-reentry"] : []),
          ...(metrics.citationParity.status === "FAIL" ? ["citation-link-invalid"] : [])
        ]);
        return { metrics, timing: { compileLatencyMs }, l0, admission };
      });
      const l0 = measured.l0;
      const violationCount = l0.scorerResults.reduce((sum, result) => sum + result.violations.length, 0);
      return {
        scenarioId: scenario.scenarioId, scenarioSha256: sha256(scenario), arm,
        metrics: measured.metrics, timing: measured.timing, admission: measured.admission,
        l0: { composite: l0.composite, violationCount, verdict: l0.verdict, knownGap: l0.knownGap ?? null,
          acceptance: violationCount || measured.metrics.excludedMemoryCollectionReentries || measured.metrics.excludedFactCollectionReentries || measured.metrics.citationParity.status === "FAIL" ? "OBSERVED_FAILURE" : l0.knownGap ? "KNOWN_GAP" : l0.passed ? "PASS" : "OBSERVED_FAILURE",
          scorerResults: l0.scorerResults.map(score => ({ scorer: score.scorer, score: score.score, violations: score.violations.length,
            weightedEvidence: scorerWeight(score) > 0, skipped: score.detail?.skipped === true,
            ...(score.scorer === "tokenBudget" && typeof score.detail?.actual === "number" && Number.isFinite(score.detail.actual)
              && typeof score.detail.ceiling === "number" && Number.isFinite(score.detail.ceiling)
              ? { budget: { actual: score.detail.actual, ceiling: score.detail.ceiling } } : {}),
            ...(typeof score.detail?.ndcg5 === "number" ? { ndcg5: score.detail.ndcg5, recall10: score.detail.recall10 } : {}) })) },
        modelTaskSuccess: "UNKNOWN" as const
      };
    });
    return [...compiled, { scenarioId: scenario.scenarioId, scenarioSha256: sha256(scenario), arm: "hub-off" as const,
      metrics: null, timing: null, l0: null, admission: null, hubEvidenceBytes: 0, modelTaskSuccess: "UNKNOWN" as const }];
  });
  const percentile = (values: number[], fraction: number) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)]!;
  const ids = new Set(ordered.map(s => s.scenarioId));
  // What the arm actually changed, alias-resolved. An arm whose declared knobs all resolve
  // identically on both sides is NO_INTERVENTION: its zero delta measures nothing and must not
  // be read as "the subsystem is insensitive". Declared keys default to the values that differ.
  const interventions = classifyTuningInterventions({
    incumbent: options.incumbentTuning, candidate: options.candidateTuning,
    keys: options.declaredKeys ?? tuningInterventionKeys(options.incumbentTuning, options.candidateTuning)
  });
  // Population per assessable property: eligible (carries the label), assessed (eligible AND a
  // measurement was produced), unknown (label absent, so the property cannot be established).
  const candidateRows = new Map(rows.filter(row => row.arm === "hub-candidate").map(row => [row.scenarioId, row]));
  const propertyCoverage = Object.fromEntries(CONTEXT_READINESS_PROPERTIES.map(property => {
    const eligibleIds = ordered.filter(scenario => readinessPropertyEligibility(scenario)[property]).map(scenario => scenario.scenarioId);
    const assessedIds = eligibleIds.filter(id => {
      const row = candidateRows.get(id);
      if (!row?.metrics || !row.l0) return false;
      const measured = (scorer: string) => row.l0!.scorerResults.find(score => score.scorer === scorer && !score.skipped && (score.weightedEvidence || scorer === "mustNotInclude"));
      if (property === "gradedRelevance") return row.metrics.labeledRelevantTop5 !== null && Boolean(measured("ndcg"));
      if (property === "forbiddenExclusion") return row.metrics.labeledForbiddenTop5 !== null && Boolean(measured("mustNotInclude"));
      if (property === "budget") return Boolean(measured("tokenBudget")?.budget);
      return ["PASS", "FAIL"].includes(row.metrics.citationParity.status);
    });
    // Keep the executed-evidence guards above, including for unsupported runtime lenses.
    // For supported lenses mustNotInclude never skips; citation integrity is measured by
    // frameMetrics on every compiled candidate frame. Their counts are not independent
    // evidence of coverage, so state those construction guarantees in the report itself.
    const alwaysAssessedReason = property === "citationParity"
      ? "Citation integrity is measured directly on every compiled candidate frame; assessment is guaranteed by construction, not independent coverage evidence."
      : property === "forbiddenExclusion" && ordered.every(scenario => (BENCH_DECISION_SCORERS[scenario.decision] ?? []).includes("mustNotInclude"))
        ? "mustNotInclude executes in every supported decision lens and never skips; assessment of eligible exclusions is guaranteed by construction, not independent coverage evidence."
        : null;
    return [property, { eligible: eligibleIds.length, assessed: assessedIds.length, unknown: ordered.length - eligibleIds.length, taskIds: eligibleIds,
      alwaysAssessed: alwaysAssessedReason !== null, alwaysAssessedReason }];
  })) as Record<ContextReadinessProperty, ContextReadinessPropertyCoverage>;
  // A gate reading this report must never treat an empty population as a satisfied property.
  const readinessReasons = CONTEXT_READINESS_PROPERTIES.flatMap(property => {
    const counts = propertyCoverage[property];
    if (counts.eligible === 0) return [`${property}: zero eligible scenarios in this corpus (eligible=0 of ${ordered.length}); an empty population is not a satisfied property.`];
    if (counts.assessed < counts.eligible) return [`${property}: only ${counts.assessed} of ${counts.eligible} eligible scenarios produced a measurement.`];
    return [];
  });
  // Semantic evidence only: no raw frames, tokenizer diagnostics or timings in this digest.
  const summarizeArm = (arm: "hub-incumbent" | "hub-candidate") => summarizeOfflineAdmission(
    rows.flatMap(row => row.arm === arm && row.admission ? [row.admission] : []));
  const diagnosticCoverage = buildL0DiagnosticCoverage({
    scenarios: ordered, observations: rows.flatMap(row => row.arm === "hub-candidate" && row.l0 ? [{
      scenarioId: row.scenarioId, composite: row.l0.composite, violationCount: row.l0.violationCount, verdict: row.l0.verdict
    }] : []),
    contrastReport: options.contrastReport, contrastScenarioContracts: options.contrastScenarioContracts
  });
  const quality = {
    diagnosticCoverage,
    version: "context-readiness.admission.v1", codeVersion: options.codeVersion, corpusSha256: sha256(ordered),
    incumbent: resolvedTuningSnapshotIdentity(options.incumbentTuning),
    candidate: resolvedTuningSnapshotIdentity(options.candidateTuning),
    ...summarizeOfflineAdmission(rows.flatMap(row => row.admission ? [row.admission] : [])),
    byArm: { "hub-incumbent": summarizeArm("hub-incumbent"), "hub-candidate": summarizeArm("hub-candidate") },
    rows: rows.map(row => ({ scenarioId: row.scenarioId, scenarioSha256: row.scenarioSha256,
      arm: row.arm, admission: row.admission, l0: row.l0 }))
  };
  return {
    version: "context-readiness.offline.v3", mode: "offline-no-model-no-provider", codeVersion: options.codeVersion,
    corpusSha256: sha256(ordered), taskIds: ordered.map(s => s.scenarioId),
    candidate: { label: options.candidateLabel, tuningSha256: sha256(options.candidateTuning) },
    incumbent: { label: options.incumbentLabel, tuningSha256: sha256(options.incumbentTuning) },
    incumbentTuningSha256: sha256(options.incumbentTuning),
    interventions, comparativeResult: interventions.result, rows,
    quality, qualitySha256: sha256(quality), diagnosticCoverage,
    timingLimitations: "One sequential compiler sample per task, incumbent before candidate; local JIT/cache and order effects remain. Not transport latency or an SLO.",
    compilerLatency: ["hub-incumbent", "hub-candidate"].map(arm => {
      const values = rows.filter(row => row.arm === arm && row.timing).map(row => row.timing!.compileLatencyMs);
      return { arm, samples: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95) };
    }),
    coverage: Object.fromEntries(Object.entries(CONTEXT_READINESS_COVERAGE).map(([family, expected]) => [family, {
      status: expected.length && expected.every(id => ids.has(id)) ? "FIXTURES_PRESENT" : "UNKNOWN",
      taskIds: expected.filter(id => ids.has(id))
    }])),
    propertyCoverage,
    recovery: evaluateContextRecovery(), delivery: evaluateContextDeliveryObservations(options.deliveryObservations), modelBenefit: "UNKNOWN", providerCost: null,
    readiness: "INCOMPLETE", readinessReasons,
    limitations: ["Hub-off has no hub evidence; workdir-only model success is unmeasured, not zero.",
      "Known-gap scenarios retain observed violations and cannot silently pass this readiness report.",
      "Compiler quality and supplied application-delivery observations remain separate evidence; no model, authenticated recovery observer, provider outage execution or empty-store task corpus is inferred.",
      "These are compiler/L0 diagnostics; no L2 task lift or global tuning promotion is claimed.",
      ...readinessReasons,
      ...(interventions.result === "NO_INTERVENTION"
        ? [`Every declared knob (${interventions.declaredKeys.join(", ") || "none declared"}) resolves identically on both arms: NO_INTERVENTION, not an ablation with no effect.`]
        : [])]
  };
}
