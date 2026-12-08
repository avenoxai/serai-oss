import { createHash } from "node:crypto";
import { countTokens, measureEmissionTokens } from "../tokenizer.js";
import { isFinalEmission } from "../emission/finalizer.js";
import { captureOwnedData, captureOwnedRecord } from "../emission/owned-data.js";
import type { FinalEmission } from "../emission/types.js";
import type { AgentSurface } from "../types/index.js";
import type {
  BenchContextOutputPayload,
  BenchEmissionCorrelation,
  BenchProviderUsageEvidence,
  BenchTraceDraft
} from "./types.js";

const TRACE_INPUT_ERROR = "Invalid bench emission trace input";
const SAFE_TRACE_IDENTIFIER = /^[a-z0-9](?:[a-z0-9._:-]{0,126}[a-z0-9])?$/;
const TRACE_OUTPUT_KINDS: ReadonlySet<string> = new Set([
  "session-start",
  "context-frame",
  "context-bundle",
  "document",
  "memory",
  "fact",
  "skill",
  "load",
  "mcp-manifest",
  "other-hub-content"
]);
const TRACE_COMMANDS: ReadonlySet<string> = new Set([
  "session-start", "start", "context-frame", "context", "load", "handoff-load",
  "hook-start", "hook-prompt", "hook-pretool", "hook-permission-request", "hook-posttool",
  "hook-stop", "hook-session-end", "hook-precompact", "hook-postcompact", "hook-subagent-start", "hook-subagent-stop",
  "documents", "document-content", "document-context", "document-search", "document-lines",
  "document-history", "document-backlinks", "document-provenance", "document-gardener",
  "document-graph", "mem0-search", "mem0-status", "mem0-offload-plan", "skill-get",
  "skill-list", "skill-find", "skill-use", "tools-list", "mcp-tools-list",
  "hub_session_start", "hub_get_context_frame", "hub_get_context", "hub_read_context_resource",
  "hub_load_sources", "hub_load_handoff", "hub_list_documents", "hub_get_document_content",
  "hub_get_document_context", "hub_search_documents", "hub_get_document_lines",
  "hub_get_document_history", "hub_get_document_backlinks", "hub_document_provenance",
  "hub_document_gardener", "hub_document_graph", "hub_get_memory_provider",
  "hub_search_external_memory", "hub_search_memories", "hub_list_memories", "hub_plan_memory_offload", "hub_skill", "hub_skill_get",
  "hub_skill_find", "hub_skill_list", "hub_skill_doctor"
]);
const TRACE_OUTPUT_CHANNELS: ReadonlySet<string> = new Set([
  "legacy.serialized",
  "hook.stdout", "hook.stderr", "hook.additional-context", "cli.stdout", "cli.stderr",
  "mcp.content.text", "mcp.structured-content", "mcp.tools-list", "http.body"
]);
const TRACE_SURFACES: ReadonlySet<string> = new Set([
  "mcp", "cli", "skill", "web", "codex", "claude-code", "chatgpt-desktop",
  "claude-desktop", "cursor", "hermes", "flowly", "openclaw", "claude-managed-agent"
]);
const TRACE_REF_KEYS: ReadonlySet<string> = new Set([
  "contextSnapshotId", "retrievalReceiptId", "documentIds", "skillIds"
]);
const TRACE_CORRELATION_KEYS: ReadonlySet<string> = new Set([
  "hookEventId", "turnId", "inferenceId", "receiptId", "traceId", "spanId"
]);
const TRACE_PROVIDER_USAGE_KEYS: ReadonlySet<string> = new Set([
  "unit", "correlatedInferenceId", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"
]);
const CONTEXT_TRACE_INPUT_KEYS: ReadonlySet<string> = new Set([
  "at", "workspaceId", "projectId", "actorId", "surface", "sessionRef", "command", "outputKind",
  "serialized", "projection", "refs", "cacheStatus"
]);
const FINAL_TRACE_INPUT_KEYS: ReadonlySet<string> = new Set([
  "at", "workspaceId", "projectId", "actorId", "surface", "sessionRef", "command", "outputKind",
  "finalEmission", "correlation", "refs", "cacheStatus", "eventWindowComplete", "operationTimingMs",
  "providerUsage"
]);
const VISIBLE_OUTPUT_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  "channel", "serialized", "modelVisible"
]);

function safeTraceIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_TRACE_IDENTIFIER.test(value);
}

function safeOptionalTraceIdentifier(value: unknown): boolean {
  return value === undefined || safeTraceIdentifier(value);
}

function invalidTraceInput(): never {
  throw new TypeError(TRACE_INPUT_ERROR);
}

function captureTraceInputRecord(rawInput: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  try {
    return captureOwnedRecord(rawInput, allowed, TRACE_INPUT_ERROR) as Record<string, unknown>;
  } catch {
    invalidTraceInput();
  }
}

function captureContextTraceInput(rawInput: ContextOutputDraftInput): ContextOutputDraftInput {
  try {
    return captureOwnedData(
      captureTraceInputRecord(rawInput, CONTEXT_TRACE_INPUT_KEYS),
      "snapshot",
      TRACE_INPUT_ERROR
    ) as ContextOutputDraftInput;
  } catch {
    invalidTraceInput();
  }
}

function captureFinalTraceInput(rawInput: FinalEmissionTraceDraftInput): FinalEmissionTraceDraftInput {
  try {
    const captured = captureTraceInputRecord(rawInput, FINAL_TRACE_INPUT_KEYS);
    const finalEmission = captured.finalEmission as FinalEmission;
    if (!isFinalEmission(finalEmission)) invalidTraceInput();
    const owned = captureOwnedData({
      at: captured.at,
      workspaceId: captured.workspaceId,
      projectId: captured.projectId,
      actorId: captured.actorId,
      surface: captured.surface,
      sessionRef: captured.sessionRef,
      command: captured.command,
      outputKind: captured.outputKind,
      correlation: captured.correlation,
      refs: captured.refs,
      cacheStatus: captured.cacheStatus,
      eventWindowComplete: captured.eventWindowComplete,
      operationTimingMs: captured.operationTimingMs,
      providerUsage: captured.providerUsage
    }, "snapshot", TRACE_INPUT_ERROR) as Omit<FinalEmissionTraceDraftInput, "finalEmission">;
    return Object.freeze({ ...owned, finalEmission }) as FinalEmissionTraceDraftInput;
  } catch {
    invalidTraceInput();
  }
}

function isPlainRecordWithKeys(value: unknown, allowed: ReadonlySet<string>): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every((key) => typeof key === "string" && allowed.has(key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every((key) => typeof key === "string");
}

function assertTraceRefs(refs: BenchContextOutputPayload["refs"]): void {
  if (refs === undefined) return;
  if (!isPlainRecordWithKeys(refs, TRACE_REF_KEYS)
    || !safeOptionalTraceIdentifier(refs.contextSnapshotId)
    || !safeOptionalTraceIdentifier(refs.retrievalReceiptId)
    || (refs.documentIds !== undefined
      && (!Array.isArray(refs.documentIds) || !refs.documentIds.every(safeTraceIdentifier)))
    || (refs.skillIds !== undefined
      && (!Array.isArray(refs.skillIds) || !refs.skillIds.every(safeTraceIdentifier)))) {
    invalidTraceInput();
  }
}

function copyTraceRefs(refs: BenchContextOutputPayload["refs"]): BenchContextOutputPayload["refs"] {
  if (refs === undefined) return undefined;
  return {
    contextSnapshotId: refs.contextSnapshotId,
    retrievalReceiptId: refs.retrievalReceiptId,
    documentIds: refs.documentIds ? [...refs.documentIds] : undefined,
    skillIds: refs.skillIds ? [...refs.skillIds] : undefined
  };
}

function assertCommonTraceInput(input: {
  at: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  sessionRef?: string;
  command: string;
  outputKind: BenchContextOutputPayload["outputKind"];
  refs?: BenchContextOutputPayload["refs"];
  cacheStatus?: BenchContextOutputPayload["cacheStatus"];
}): void {
  let canonicalAt: string | undefined;
  try { canonicalAt = new Date(input.at).toISOString(); } catch { canonicalAt = undefined; }
  if (canonicalAt !== input.at
    || !safeTraceIdentifier(input.workspaceId)
    || !safeOptionalTraceIdentifier(input.projectId)
    || !safeOptionalTraceIdentifier(input.actorId)
    || !safeOptionalTraceIdentifier(input.sessionRef)
    || (input.surface !== undefined && !TRACE_SURFACES.has(input.surface))
    || !TRACE_COMMANDS.has(input.command)
    || !TRACE_OUTPUT_KINDS.has(input.outputKind)
    || (input.cacheStatus !== undefined && !["hit", "miss", "bypass"].includes(input.cacheStatus))) {
    invalidTraceInput();
  }
  assertTraceRefs(input.refs);
}

export interface VisibleOutputProjection {
  channel: string;
  serialized: string;
  modelVisible: boolean;
}

export interface MeasuredContextOutput {
  /** UTF-8 byte length of the canonical model-visible concatenation. */
  outputBytes: number;
  outputHash: string;
  /** Compatibility field; exact R when available, legacy M estimate otherwise. */
  estimatedTokens: { total: number };
  /** Exact R or null when this legacy seam did not have an exact tokenizer. */
  rawTokens: number | null;
  measurement: ReturnType<typeof measureEmissionTokens>;
  channels: Array<{
    channel: string;
    outputHash: string;
    outputBytes: number;
    rawTokens: number | null;
    modelVisible: boolean;
  }>;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function asProjection(input: string | ReadonlyArray<VisibleOutputProjection>): ReadonlyArray<VisibleOutputProjection> {
  if (typeof input === "string") {
    return Object.freeze([{ channel: "legacy.serialized", serialized: input, modelVisible: true }]);
  }
  try {
    const captured = captureOwnedData(input, "snapshot", TRACE_INPUT_ERROR);
    if (!Array.isArray(captured) || !captured.every((entry) => entry
      && Reflect.ownKeys(entry).every((key) => typeof key === "string" && VISIBLE_OUTPUT_PROJECTION_KEYS.has(key))
      && typeof entry.channel === "string"
      && typeof entry.serialized === "string"
      && typeof entry.modelVisible === "boolean")) {
      invalidTraceInput();
    }
    return captured as ReadonlyArray<VisibleOutputProjection>;
  } catch {
    invalidTraceInput();
  }
}

/** Measure the ordered model-visible projection once, while retaining per-channel costs. */
export function measureContextOutput(input: string | ReadonlyArray<VisibleOutputProjection>): MeasuredContextOutput {
  const projection = asProjection(input);
  const serialized = projection.filter((item) => item.modelVisible).map((item) => item.serialized).join("");
  const measurement = measureEmissionTokens(serialized);
  return {
    outputBytes: Buffer.byteLength(serialized, "utf8"),
    outputHash: hash(serialized),
    // Preserve the incumbent model-token estimate (M); exact R is additive below.
    estimatedTokens: { total: countTokens(serialized, "mixed") },
    rawTokens: measurement.exactness === "exact" ? measurement.rawTokenCount : null,
    measurement,
    channels: projection.map((item) => {
      const channelMeasurement = measureEmissionTokens(item.modelVisible ? item.serialized : "");
      return {
        channel: item.channel,
        outputHash: hash(item.modelVisible ? item.serialized : ""),
        outputBytes: item.modelVisible ? Buffer.byteLength(item.serialized, "utf8") : 0,
        rawTokens: channelMeasurement.exactness === "exact" ? channelMeasurement.rawTokenCount : null,
        modelVisible: item.modelVisible
      };
    })
  };
}

export interface ContextOutputDraftInput {
  at: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  sessionRef?: string;
  command: string;
  outputKind: BenchContextOutputPayload["outputKind"];
  /** Legacy single-string input. Prefer projection at a final transport boundary. */
  serialized?: string;
  projection?: ReadonlyArray<VisibleOutputProjection>;
  refs?: BenchContextOutputPayload["refs"];
  cacheStatus?: BenchContextOutputPayload["cacheStatus"];
}

export function buildContextOutputDraft(rawInput: ContextOutputDraftInput): BenchTraceDraft {
  const input = captureContextTraceInput(rawInput);
  assertCommonTraceInput(input);
  const refs = copyTraceRefs(input.refs);
  if ((input.serialized === undefined) === (input.projection === undefined)) {
    invalidTraceInput();
  }
  if ((input.serialized !== undefined && typeof input.serialized !== "string")
    || (input.projection !== undefined && (!Array.isArray(input.projection)
      || !input.projection.every((entry) => entry
        && TRACE_OUTPUT_CHANNELS.has(entry.channel)
        && typeof entry.serialized === "string"
        && typeof entry.modelVisible === "boolean")))) {
    invalidTraceInput();
  }
  const measured = measureContextOutput(input.projection ?? input.serialized!);
  return {
    at: input.at,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.sessionRef,
    decisionKind: "context.output",
    inputsRef: refs?.contextSnapshotId ? { contextSnapshotId: refs.contextSnapshotId } : {},
    payload: {
      kind: "context.output",
      command: input.command,
      outputKind: input.outputKind,
      outputHash: measured.outputHash,
      outputBytes: measured.outputBytes,
      estimatedTokens: measured.estimatedTokens,
      rawTokens: measured.rawTokens,
      channels: measured.channels.flatMap((channel) => channel.rawTokens === null ? [] : [{
        ...channel,
        rawTokens: channel.rawTokens
      }]),
      refs,
      cacheStatus: input.cacheStatus
    },
    timingMs: 0
  };
}

export interface FinalEmissionTraceDraftInput {
  at: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  sessionRef?: string;
  command: string;
  outputKind: BenchContextOutputPayload["outputKind"];
  finalEmission: FinalEmission;
  correlation?: Omit<BenchEmissionCorrelation, "emissionId">;
  refs?: BenchContextOutputPayload["refs"];
  cacheStatus?: BenchContextOutputPayload["cacheStatus"];
  eventWindowComplete: boolean;
  operationTimingMs?: Readonly<Record<string, number>>;
  providerUsage?: BenchProviderUsageEvidence;
}

/** Build privacy-safe aggregate + child drafts from an already frozen emission. */
export function buildFinalEmissionTraceDrafts(rawInput: FinalEmissionTraceDraftInput): BenchTraceDraft[] {
  const input = captureFinalTraceInput(rawInput);
  assertCommonTraceInput(input);
  const emission = input.finalEmission;
  if (!isFinalEmission(emission)
    || typeof input.eventWindowComplete !== "boolean"
    || (input.correlation !== undefined && (!isPlainRecordWithKeys(input.correlation, TRACE_CORRELATION_KEYS)
      || Object.values(input.correlation).some((value) => value !== undefined && !safeTraceIdentifier(value))))
    || (input.operationTimingMs !== undefined && (!isPlainRecord(input.operationTimingMs)
      || Object.entries(input.operationTimingMs).some(([key, value]) =>
        !safeTraceIdentifier(key) || !Number.isFinite(value) || value < 0
      )))) {
    invalidTraceInput();
  }
  const measurement = emission.measurement;
  const correlation: BenchEmissionCorrelation = {
    emissionId: emission.emissionId,
    hookEventId: input.correlation?.hookEventId,
    turnId: input.correlation?.turnId,
    inferenceId: input.correlation?.inferenceId,
    receiptId: input.correlation?.receiptId,
    traceId: input.correlation?.traceId,
    spanId: input.correlation?.spanId
  };
  if (input.providerUsage && (!isPlainRecordWithKeys(input.providerUsage, TRACE_PROVIDER_USAGE_KEYS)
    || input.providerUsage.unit !== "P"
    || !safeTraceIdentifier(input.providerUsage.correlatedInferenceId)
    || input.correlation?.inferenceId !== input.providerUsage.correlatedInferenceId
    || [
      input.providerUsage.inputTokens,
      input.providerUsage.outputTokens,
      input.providerUsage.cacheReadTokens,
      input.providerUsage.cacheWriteTokens
    ].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)))) {
    invalidTraceInput();
  }
  const providerUsage: BenchProviderUsageEvidence | undefined = input.providerUsage ? {
    unit: "P",
    correlatedInferenceId: input.providerUsage.correlatedInferenceId,
    inputTokens: input.providerUsage.inputTokens,
    outputTokens: input.providerUsage.outputTokens,
    cacheReadTokens: input.providerUsage.cacheReadTokens,
    cacheWriteTokens: input.providerUsage.cacheWriteTokens
  } : undefined;
  const refs = copyTraceRefs(input.refs);
  const aggregate: BenchTraceDraft = {
    at: input.at,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.sessionRef,
    decisionKind: "context.output",
    inputsRef: refs?.contextSnapshotId ? { contextSnapshotId: refs.contextSnapshotId } : {},
    payload: {
      kind: "context.output",
      command: input.command,
      outputKind: input.outputKind,
      outputHash: hash(emission.serializedModelVisible),
      outputBytes: measurement.utf8Bytes,
      estimatedTokens: { total: countTokens(emission.serializedModelVisible, "mixed") },
      rawTokens: measurement.rawTokenCount,
      emissionId: emission.emissionId,
      profileId: emission.profileId,
      contextEpoch: emission.contextEpoch,
      measurementContract: {
        schemaVersion: measurement.schemaVersion,
        unit: measurement.unit,
        encoding: measurement.encoding,
        tokenizerLibrary: measurement.tokenizerLibrary,
        tokenizerLibraryVersion: measurement.tokenizerLibraryVersion,
        requiredTokenizerLibraryVersion: measurement.requiredTokenizerLibraryVersion,
        exactness: measurement.exactness
      },
      correlation,
      accounting: emission.accounting,
      coverage: {
        ...emission.coverage,
        eventWindowComplete: input.eventWindowComplete
      },
      channels: emission.projection.map((item) => {
        const channelMeasurement = measureEmissionTokens(item.modelVisible ? item.serialized : "");
        if (channelMeasurement.exactness !== "exact") {
          invalidTraceInput();
        }
        return {
          channel: item.channel,
          outputHash: hash(item.modelVisible ? item.serialized : ""),
          outputBytes: item.modelVisible ? Buffer.byteLength(item.serialized, "utf8") : 0,
          rawTokens: channelMeasurement.rawTokenCount,
          modelVisible: item.modelVisible
        };
      }),
      providerUsage,
      refs,
      cacheStatus: input.cacheStatus
    },
    timingMs: input.operationTimingMs?.aggregate ?? 0
  };
  const children = emission.contributionTrace.map((contribution): BenchTraceDraft => ({
    at: input.at,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.sessionRef,
    decisionKind: "context.contribution",
    inputsRef: refs?.contextSnapshotId ? { contextSnapshotId: refs.contextSnapshotId } : {},
    payload: {
      kind: "context.contribution",
      emissionId: emission.emissionId,
      profileId: emission.profileId,
      contextEpoch: emission.contextEpoch,
      contributionId: contribution.id,
      contributionKind: contribution.kind,
      producer: contribution.producer,
      channel: contribution.channel,
      sourceRefHash: contribution.sourceRefHash,
      sourceVersionHash: contribution.sourceVersionHash,
      sourceHash: contribution.sourceHash,
      artifactHash: contribution.artifactHash,
      deliveredHash: contribution.deliveredHash,
      disposition: contribution.disposition,
      variantId: contribution.variantId,
      survivingEntryIds: contribution.survivingEntryIds,
      dropReason: contribution.dropReason,
      recovery: contribution.recovery,
      outputBytes: contribution.utf8Bytes,
      rawTokens: contribution.rawTokens,
      budgetDeltaR: contribution.budgetDeltaR,
      cacheClass: contribution.cacheClass,
      repeatContent: contribution.repeatContent,
      cacheEligibility: contribution.cacheEligibility,
      observedCache: contribution.observedCache,
      operationTimingMs: input.operationTimingMs?.[contribution.id] ?? 0,
      coverageComplete: contribution.coverageComplete
    },
    timingMs: input.operationTimingMs?.[contribution.id] ?? 0
  }));
  return [aggregate, ...children];
}
