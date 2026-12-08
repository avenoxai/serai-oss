import {
  buildHubErrorEnvelope,
  classifyHubFailure,
  hubFailureCodeForResult,
  hubFailureProjection,
  hubFailureRecoveryForResult,
  hubFailureRetryRestrictions,
  resolveHubErrorCode,
  hostCommandRuntimeGateGuidance,
  redactAgentVisibleValue,
  redactDiagnosticsValue,
  type HostCommandRuntimeGate,
  type HubErrorCode,
  type HubErrorEnvelope,
  type HubFailureProjection
} from "@serai/core";

export const GENERIC_MCP_TOOL_ERROR = "MCP tool failed inside the hub. Check server logs or receipts for details.";

export type HostRuntimeGate = HostCommandRuntimeGate;

export class HostCommandRuntimeUnavailableError extends Error {
  readonly code = "host_command_runtime_unavailable";
  readonly gate: HostRuntimeGate;
  readonly guidance: string;

  constructor(gate: HostRuntimeGate) {
    super("host_command_runtime_unavailable");
    this.name = "HostCommandRuntimeUnavailableError";
    this.gate = gate;
    this.guidance = hostCommandRuntimeGateGuidance(gate);
  }
}

/** A caller-fixable input error: classified INVALID_TOOL_INPUT by name on stdio and the tunnel. */
export function toolInputError(message: string): Error {
  const error = new Error(message);
  error.name = "ToolInputValidationError";
  return error;
}

const PUBLIC_ERROR_PATTERNS: RegExp[] = [
  // Core principal refusals contain no requested ids, enrollment details or backend text.
  /^Hub token durable (?:enrollment|project) binding changed\.$/,
  /^Hub token actor (?:has no active workspace role|lacks the reviewed workspace-global capability)\.$/,
  /^Hub token enrollment (?:has been revoked|is not claimed|is no longer active)\.$/,
  /^(?:host_command_runtime_unavailable|host_command_ticket_binding_invalid)$/,
  /^Tool [A-Za-z0-9_.:-]+ not found\.?$/,
  /^Tool [A-Za-z0-9_.:-]+ is not loaded(?:; .*)?\.?$/,
  /^Unknown or unsupported tunnel tool: [A-Za-z0-9_.:-]+\.?$/,
  // The caller's own dataset reference, single-line and bounded; anything longer or multi-line
  // keeps the scoped code but falls back to the generic text.
  /^Unknown dataset: [^\r\n]{1,256}$/,
  /^Expected \{ tool, input \} or a JSON-RPC tools\/call request\.$/,
  /^Invalid JSON body\.$/,
  /Invalid enum value[\s\S]*Expected[\s\S]*(helped|neutral|misled|stale)/,
  /^Dismissal requires a reason\.$/,
  /^Unsupported [A-Za-z0-9_. -]+: .+\.?$/,
  // Tunnel input bounds (http.ts): the caller's own field name and the accepted shape, so a
  // rejected limit says which field to fix instead of pointing at server logs.
  /^[A-Za-z0-9_.-]{1,128} must be (?:a boolean|a string|a string or null|a positive safe integer|a positive integer at most \d+|a nonnegative integer|an object|an object of positive safe integers|an array of context-frame section names|an object of facet id to hash|a non-empty string|one of: [A-Za-z0-9_, -]{1,256})\.$/,
  /^Context snapshot [A-Za-z0-9_.:-]+ is not current for this scope; fetch a fresh context-frame\.v1\.$/,
  /^[A-Za-z0-9_. -]+ is required(?: .*)?\.?$/,
  /^hub_[A-Za-z0-9_]+ requires .+\.?$/,
  /missing .+ binding/i,
  /mismatch/i,
  /not accepted/i,
  /not permitted/i,
  /does not own actor/i,
  /unknown actor/i,
  /not found in scope/i,
  /^Agent template not found in this workspace\/project scope\.$/,
  /not configured/i,
  /does not belong to the authenticated workspace/i,
  /does not exist in the authenticated workspace/i
];

const INTERNAL_ERROR_HINTS: RegExp[] = [
  /(?:^|[\s:/?&])(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization)=/i,
  /postgres(?:ql)?:\/\//i,
  /mysql:\/\//i,
  /mongodb:\/\//i,
  /redis:\/\//i,
  /supabase/i,
  /vault:\/\//i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /(?:^|[\s"'`(])\/(?:Users|opt|var|tmp)\//,
  /node_modules/,
  /\.[cm]?[jt]s:\d+:\d+/
];

function messageFromError(error: unknown): string {
  try {
    if (error instanceof Error) return typeof error.message === "string" ? error.message : String(error);
    if (typeof error === "string") return error;
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Provenance is authority, not data. Provider output can reproduce UUID syntax,
 * field names, nested receipt shapes, and even the value of a genuine receipt it
 * observed. None of those make the provider the authority for an agent-visible
 * audit reference.
 *
 * Call sites that locally mint or durably obtain provenance attach it through this
 * process-local WeakMap. The mark cannot cross JSON, object spread, structured
 * cloning, or a provider boundary; a new wrapper must therefore opt in again with
 * the locally held object/reference.
 */
export interface LocalMcpFailureProvenance {
  receiptId?: string;
  diagnosticRef?: string;
  receipt?: unknown;
  approvalReceipt?: unknown;
  diagnosticReceipt?: unknown;
  receiptReferences?: Readonly<{
    requestReceiptId?: string;
    decisionReceiptId?: string;
    consumedReceiptId?: string;
    reservationReceiptId?: string;
    finalReceiptId?: string;
  }>;
}

type NormalizedLocalMcpFailureProvenance = Readonly<LocalMcpFailureProvenance>;

const LOCAL_MCP_FAILURE_PROVENANCE = new WeakMap<object, NormalizedLocalMcpFailureProvenance>();
const LOCAL_MCP_FAILURE_ENVELOPES = new WeakMap<object, HubErrorEnvelope>();

/** Preserve process-local authority across our own redaction clone, never a JSON boundary. */
export function transferLocalMcpFailureAuthority(source: unknown, target: unknown): void {
  const from = errorRecord(source);
  const to = errorRecord(target);
  if (!from || !to) return;
  const provenance = LOCAL_MCP_FAILURE_PROVENANCE.get(from);
  const envelope = LOCAL_MCP_FAILURE_ENVELOPES.get(from);
  if (provenance) LOCAL_MCP_FAILURE_PROVENANCE.set(to, provenance);
  if (envelope) LOCAL_MCP_FAILURE_ENVELOPES.set(to, envelope);
}

const LOCAL_RECEIPT_REFERENCE_KEYS = [
  "requestReceiptId",
  "decisionReceiptId",
  "consumedReceiptId",
  "reservationReceiptId",
  "finalReceiptId"
] as const;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function locallyAuthorizedReceiptId(provenance: LocalMcpFailureProvenance): string | undefined {
  return nonEmptyString(provenance.receiptId)
    ?? nonEmptyString(errorRecord(provenance.receipt)?.id)
    ?? nonEmptyString(errorRecord(provenance.approvalReceipt)?.id);
}

function locallyAuthorizedDiagnosticRef(provenance: LocalMcpFailureProvenance): string | undefined {
  return nonEmptyString(provenance.diagnosticRef)
    ?? nonEmptyString(errorRecord(provenance.diagnosticReceipt)?.id);
}

export function withLocalMcpFailureProvenance<T>(
  payload: T,
  provenance: LocalMcpFailureProvenance
): T {
  const record = errorRecord(payload);
  if (!record) return payload;
  const receiptId = locallyAuthorizedReceiptId(provenance);
  const diagnosticRef = locallyAuthorizedDiagnosticRef(provenance);
  const receiptReferences = provenance.receiptReferences
    ? Object.fromEntries(LOCAL_RECEIPT_REFERENCE_KEYS.flatMap((key) => {
        const value = nonEmptyString(provenance.receiptReferences?.[key]);
        return value ? [[key, value] as const] : [];
      }))
    : undefined;
  const normalized = Object.freeze({
    ...(receiptId ? { receiptId } : {}),
    ...(diagnosticRef ? { diagnosticRef } : {}),
    ...(provenance.receipt !== undefined
      ? { receipt: sanitizeLocalReceiptProjection(provenance.receipt) }
      : {}),
    ...(provenance.approvalReceipt !== undefined
      ? { approvalReceipt: sanitizeLocalReceiptProjection(provenance.approvalReceipt) }
      : {}),
    ...(provenance.diagnosticReceipt !== undefined
      ? { diagnosticReceipt: sanitizeLocalReceiptProjection(provenance.diagnosticReceipt) }
      : {}),
    ...(receiptReferences && Object.keys(receiptReferences).length > 0
      ? { receiptReferences: Object.freeze(receiptReferences) }
      : {})
  });
  LOCAL_MCP_FAILURE_PROVENANCE.set(record, normalized);
  return payload;
}

function localMcpFailureProvenance(payload: object): NormalizedLocalMcpFailureProvenance | undefined {
  return LOCAL_MCP_FAILURE_PROVENANCE.get(payload);
}

const UNTRUSTED_EXACT_PROVENANCE_KEYS = new Set([
  "receipt",
  "approvalreceipt",
  "diagnosticreceipt",
  "requestreceipt",
  "decisionreceipt",
  "consumedreceipt",
  "reservationreceipt",
  "finalreceipt",
  "receiptreference",
  "receiptreferences",
  "diagnosticref",
  "diagnosticrefs",
  "diagnosticreference",
  "diagnosticreferences",
  "auditref",
  "auditrefs",
  "auditreference",
  "auditreferences",
  "correlationref",
  "correlationrefs",
  "correlationreference",
  "correlationreferences",
  "provenance",
  "provenanceauthority",
  "auditprovenance",
  "auditprovenanceauthority",
  "receiptprovenance",
  "diagnosticprovenance",
  "providerprovenance"
]);

// Commerce/domain payloads can legitimately carry receipt-shaped data. Keep this
// compatibility surface narrow and explicit; nested authority keys are still
// recursively removed from any retained object value.
const BENIGN_PROVENANCE_COMPATIBILITY_KEYS = new Set([
  "purchasereceipt",
  "purchasereceipts",
  "purchasereceipttext",
  "receiptcount",
  "receiptstatus",
  "dataprovenancequality",
  "provenancescore",
  "providerpayloaddescription"
]);

function decodeProvenanceKeyEscapes(value: string): string {
  return value
    .replace(/\\+u([0-9a-f]{4})/gi, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
}

function provenanceKeySegments(key: string): string[] {
  return decodeProvenanceKeyEscapes(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

function hasReceiptSuffix(segments: readonly string[], endings: readonly string[]): boolean {
  if (segments.length < endings.length) return false;
  return endings.every((ending, index) => segments[segments.length - endings.length + index] === ending);
}

const PROVENANCE_AUTHORITY_ROLES = new Set([
  "approval",
  "audit",
  "correlation",
  "consumed",
  "decision",
  "diagnostic",
  "evidence",
  "execution",
  "final",
  "invocation",
  "linked",
  "local",
  "provider",
  "request",
  "reservation",
  "retrieval",
  "source"
]);

function hasAuthorityRoleBeforeSuffix(segments: readonly string[], suffixLength: number): boolean {
  return segments.slice(0, -suffixLength).some((segment) => PROVENANCE_AUTHORITY_ROLES.has(segment));
}

function hasAnySuffix(segments: readonly string[], endings: readonly (readonly string[])[]): boolean {
  return endings.some((ending) => hasReceiptSuffix(segments, ending));
}

// Segment suffixes keep the explicit compatibility fields while closing receipt
// authority names in camelCase, snake_case, and kebab-case.
function isUntrustedProvenanceKey(key: string): boolean {
  const segments = provenanceKeySegments(key);
  const normalized = segments.join("");
  if (BENIGN_PROVENANCE_COMPATIBILITY_KEYS.has(normalized)) return false;
  if (UNTRUSTED_EXACT_PROVENANCE_KEYS.has(normalized)) return true;
  if (segments.some((segment, index) => segment === "provider" && segments[index + 1] === "debug")
    || normalized === "providerdebug") {
    return true;
  }
  if (hasAnySuffix(segments, [
    ["diagnostic", "ref"],
    ["diagnostic", "refs"],
    ["diagnostic", "reference"],
    ["diagnostic", "references"],
    ["audit", "ref"],
    ["audit", "refs"],
    ["audit", "reference"],
    ["audit", "references"],
    ["correlation", "ref"],
    ["correlation", "refs"],
    ["correlation", "reference"],
    ["correlation", "references"],
    ["provenance", "authority"]
  ])) {
    return true;
  }
  if (hasReceiptSuffix(segments, ["receipt", "id"])
    || hasReceiptSuffix(segments, ["receipt", "ids"])
    || hasReceiptSuffix(segments, ["receipt", "hash"])
    || hasReceiptSuffix(segments, ["receipt", "hashes"])) {
    return true;
  }
  if (hasReceiptSuffix(segments, ["provenance"])
    && hasAuthorityRoleBeforeSuffix(segments, 1)) {
    return true;
  }
  // The explicit compatibility allowlist above is the sole exception. Providers
  // control field names as well as values, so an unknown scalar receipt alias must
  // fail closed just like an object-shaped receipt.
  if (hasReceiptSuffix(segments, ["receipt"]) || hasReceiptSuffix(segments, ["receipts"])) return true;
  return false;
}

function stripUntrustedMcpProvenance(
  value: unknown,
  seen = new WeakSet<object>()
): unknown {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const clean: unknown[] = [];
    for (const item of value) clean.push(stripUntrustedMcpProvenance(item, seen));
    seen.delete(value);
    return clean;
  }
  const clean: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isUntrustedProvenanceKey(key)) continue;
    clean.push([key, stripUntrustedMcpProvenance(item, seen)]);
  }
  seen.delete(value);
  return Object.fromEntries(clean);
}

const LOCAL_RECEIPT_ROOT_HASH_KEYS = new Set(["receiptHash", "previousReceiptHash"]);

function containsSerializedProvenanceAssignment(value: string): boolean {
  value = decodeProvenanceKeyEscapes(value);
  const fieldAssignment = /(?:^|[,\[{;\s])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1\s*[:=]/g;
  for (const match of value.matchAll(fieldAssignment)) {
    if (isUntrustedProvenanceKey(match[2] ?? "")) return true;
  }
  return false;
}

function parsedValueContainsProvenance(
  value: unknown,
  depth: number,
  budget: { remaining: number }
): boolean {
  if (budget.remaining <= 0 || depth > 12) return true;
  budget.remaining -= 1;
  if (typeof value === "string") {
    if (containsSerializedProvenanceAssignment(value)) return true;
    const trimmed = value.trim();
    if (!trimmed || !/^["[{]/.test(trimmed)) return false;
    try {
      return parsedValueContainsProvenance(JSON.parse(trimmed), depth + 1, budget);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => parsedValueContainsProvenance(item, depth + 1, budget));
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isUntrustedProvenanceKey(key)
      || parsedValueContainsProvenance(item, depth + 1, budget)) {
      return true;
    }
  }
  return false;
}

function containsSerializedProvenance(value: string): boolean {
  return parsedValueContainsProvenance(value, 0, { remaining: 4096 });
}

/**
 * A receipt object is locally authoritative, but its safe summary and adapter
 * metadata can still contain provider-derived values. Preserve the genuine root
 * identity/hash chain while removing nested audit lookalikes and serialized
 * provider provenance from the model-visible projection.
 */
function sanitizeLocalReceiptProjection(
  value: unknown,
  depth = 0,
  parentKey?: string,
  seen = new WeakSet<object>()
): unknown {
  if (typeof value === "string") {
    return parentKey === "resultDigest" && containsSerializedProvenance(value)
      ? "[redacted-provenance]"
      : value;
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const clean: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor)) {
        seen.delete(value);
        return "[unserializable]";
      }
      clean.push(sanitizeLocalReceiptProjection(descriptor.value, depth + 1, parentKey, seen));
    }
    seen.delete(value);
    return clean;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable) continue;
    if (typeof key !== "string" || !("value" in descriptor)) {
      seen.delete(value);
      return "[unserializable]";
    }
    if (isUntrustedProvenanceKey(key) && !(depth === 0 && LOCAL_RECEIPT_ROOT_HASH_KEYS.has(key))) {
      continue;
    }
    clean[key] = sanitizeLocalReceiptProjection(descriptor.value, depth + 1, key, seen);
  }
  seen.delete(value);
  return clean;
}

function restoreLocalMcpProvenance(
  cleanRecord: Record<string, unknown>,
  localProvenance: NormalizedLocalMcpFailureProvenance
): Record<string, unknown> {
  return {
    ...cleanRecord,
    ...(localProvenance.receipt !== undefined
      ? { receipt: sanitizeLocalReceiptProjection(localProvenance.receipt) }
      : {}),
    ...(localProvenance.approvalReceipt !== undefined
      ? { approvalReceipt: sanitizeLocalReceiptProjection(localProvenance.approvalReceipt) }
      : {}),
    ...(localProvenance.diagnosticReceipt !== undefined
      ? { diagnosticReceipt: sanitizeLocalReceiptProjection(localProvenance.diagnosticReceipt) }
      : {}),
    ...(localProvenance.receiptReferences ?? {}),
    ...(localProvenance.receiptId ? { receiptId: localProvenance.receiptId } : {})
  };
}

/** Remove provider-authored audit lookalikes without adding any authority fields. */
export function sanitizeUntrustedMcpPayload<T>(payload: T): T {
  const safePayload = redactAgentVisibleValue(payload);
  const record = errorRecord(safePayload);
  if (!record) return safePayload as T;
  return redactAgentVisibleValue(stripUntrustedMcpProvenance(record)) as T;
}

/** Remove provider-authored audit lookalikes while restoring only process-local provenance. */
export function sanitizeMcpModelPayload<T>(payload: T): T {
  const rawRecord = errorRecord(payload);
  const localProvenance = rawRecord ? localMcpFailureProvenance(rawRecord) : undefined;
  const safePayload = redactAgentVisibleValue(payload);
  const record = errorRecord(safePayload);
  if (!record) return safePayload as T;
  const cleanRecord = sanitizeUntrustedMcpPayload(record) as Record<string, unknown>;
  return redactAgentVisibleValue(localProvenance
    ? restoreLocalMcpProvenance(cleanRecord, localProvenance)
    : cleanRecord) as T;
}

/** Compatibility export; the failure vocabulary and classification are shared across transports. */
export const classifyMcpError = classifyHubFailure;

/** `failure` is a hub-owned top-level slot, including when provider output is flattened. */
export function withoutMcpFailureSlot<T>(payload: T): T {
  const record = errorRecord(payload);
  if (!record || !Object.hasOwn(record, "failure")) return payload;
  const { failure: _untrustedFailure, ...clean } = record;
  return clean as T;
}

export interface McpFailureEnvelopeOptions {
  code?: HubErrorCode;
  message?: string;
  diagnosticRef?: string;
  receiptId?: string;
  recovery?: string;
  retryable?: boolean;
  restartRequired?: boolean;
  doNotRetrySameRoute?: boolean;
}

export function buildMcpFailureEnvelope(
  error: unknown,
  options: McpFailureEnvelopeOptions = {}
): HubErrorEnvelope & HubFailureProjection {
  const code = options.code ?? classifyMcpError(error);
  const restrictions = hubFailureRetryRestrictions(error);
  const message = options.message ?? sanitizeMcpErrorForAgent(error);
  const envelope = buildHubErrorEnvelope({
    code,
    message,
    ...(message === GENERIC_MCP_TOOL_ERROR && options.diagnosticRef
      ? { diagnosticRef: options.diagnosticRef }
      : {}),
    ...(options.receiptId ? { receiptId: options.receiptId } : {}),
    ...(options.recovery ? { recovery: options.recovery } : {}),
    ...(options.retryable !== undefined ? { retryable: options.retryable } : {}),
    ...(options.restartRequired !== undefined ? { restartRequired: options.restartRequired } : {}),
    ...(options.doNotRetrySameRoute !== undefined ? { doNotRetrySameRoute: options.doNotRetrySameRoute } : {}),
    ...restrictions
  });
  const projected = { ...envelope, ...hubFailureProjection(envelope) };
  LOCAL_MCP_FAILURE_ENVELOPES.set(projected, Object.freeze(envelope));
  return projected;
}

const TOOL_RESULT_MESSAGES: Partial<Record<HubErrorCode, string>> = {
  APPROVAL_REQUIRED: "This tool call requires operator approval.",
  APPROVAL_UNAVAILABLE: "The supplied approval cannot be used.",
  CHECKPOINT_REQUIRED: "A checkpoint is required before this tool can run.",
  CONNECTOR_AUTH_REQUIRED: "The connector requires authentication.",
  CONNECTOR_CALL_FAILED: "The connector call failed.",
  CONNECTOR_DISABLED: "The connector is disabled.",
  CONNECTOR_NOT_CONFIGURED: "The connector is not configured.",
  CONTEXT_COMPILE_FAILED: "The hub could not compile the requested context.",
  DURABLE_WRITE_UNCONFIRMED: "The hub could not confirm whether the durable write committed.",
  EXECUTOR_BACKEND_UNAVAILABLE: "No executable backend is available for this tool.",
  FEATURE_DISABLED: "This hub feature is disabled.",
  HUB_CALL_RECURSION: "hub_call cannot target hub_call.",
  INTERNAL_ERROR: GENERIC_MCP_TOOL_ERROR,
  INVALID_CONTEXT_REQUEST: "The context request contains unsupported fields.",
  INVALID_TOOL_INPUT: "The request does not match the tool input schema.",
  POLICY_BLOCKED: "The hub blocked this tool call.",
  RECEIPT_WRITE_FAILED: "The hub could not record the required receipt.",
  REPO_UNBOUND: "This repository is not connected to Serai.",
  RESUME_FAILURE: "The invocation cannot resume from this handle state.",
  SESSION_BUDGET_EXHAUSTED: "The session tool budget is exhausted.",
  TOOL_NOT_ACTIVE: "The requested tool is not active.",
  TOOL_NOT_FOUND: "The requested tool does not exist.",
  TOOL_SCHEMA_STALE: "The tool contract changed. Inspect its current schema before retrying.",
  UNKNOWN_DOMAIN_OR_MODE: "The requested domain or mode is unknown.",
  UNKNOWN_WORKSPACE: "The requested workspace is unknown.",
  UNSUPPORTED_TOOL_INPUT_SCHEMA: "The tool input schema cannot be validated."
};


/** Canonicalize typed provider envelopes; add typed fields to legacy failures without removing them. */
export function withMcpFailureEnvelope<T>(payload: T): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  const localProvenance = localMcpFailureProvenance(record);
  // Provider envelopes cross a trust boundary. Every `ok:false` object is closed and rebuilt;
  // normalize known aliases/casing and map an unrecognized code to the generic internal family.
  // Otherwise malformed provider output can enter the legacy merge path and retain attacker-
  // controlled extras or retry flags beside the canonical envelope.
  if (record.ok === false) {
    const localEnvelope = LOCAL_MCP_FAILURE_ENVELOPES.get(record);
    if (localEnvelope) return { ...localEnvelope } as T;
    const code = resolveHubErrorCode(record.code) ?? "INTERNAL_ERROR";
    const message = code === "INTERNAL_ERROR"
      ? GENERIC_MCP_TOOL_ERROR
      : typeof record.message === "string"
        ? record.message
        : TOOL_RESULT_MESSAGES[code] ?? "The hub could not complete this request.";
    return buildHubErrorEnvelope({
      code,
      message,
      ...(message === GENERIC_MCP_TOOL_ERROR && localProvenance?.diagnosticRef
        ? { diagnosticRef: localProvenance.diagnosticRef }
        : {}),
      ...(localProvenance?.receiptId ? { receiptId: localProvenance.receiptId } : {})
    }) as T;
  }
  const code = hubFailureCodeForResult(record);
  if (!code) {
    // A locally governed success can still contain provider-controlled output. The
    // explicit mark is the trust-boundary signal that lets us scrub audit lookalikes
    // without mechanically rewriting unrelated jsonResponse callers.
    if (!localProvenance) return withoutMcpFailureSlot(payload);
    return withoutMcpFailureSlot(sanitizeMcpModelPayload(payload));
  }
  const legacyMessage = typeof record.message === "string" ? record.message : undefined;
  const message = code === "INTERNAL_ERROR" && legacyMessage
    ? sanitizeMcpErrorForAgent(legacyMessage, { alwaysInternal: true })
    : TOOL_RESULT_MESSAGES[code] ?? "The hub could not complete this request.";
  // A governed executor failure can carry a stricter retry policy in its output (the router copies
  // a provider failure's own policy there: a write the provider may already hold must not be
  // replayed). Honour it only in the TIGHTENING direction — the output can be provider-shaped, so
  // it may make the envelope more conservative but never looser than the family default.
  const outputRecord = errorRecord(record.output);
  const restrictions = { ...hubFailureRetryRestrictions(record), ...hubFailureRetryRestrictions(outputRecord) };
  const envelope = buildHubErrorEnvelope({
    code,
    message,
    ...(localProvenance?.diagnosticRef && message === GENERIC_MCP_TOOL_ERROR
      ? { diagnosticRef: localProvenance.diagnosticRef }
      : {}),
    ...(localProvenance?.receiptId ? { receiptId: localProvenance.receiptId } : {}),
    ...restrictions,
    ...(restrictions.doNotRetrySameRoute
      ? {
          doNotRetrySameRoute: true,
          recovery: "Do not repeat this call: the provider may already have applied it. Inspect the failed receipt's providerFailure before any new attempt."
        }
      : {}),
    ...(hubFailureRecoveryForResult(record) ? { recovery: hubFailureRecoveryForResult(record) } : {})
  });
  const cleanRecord = withoutMcpFailureSlot(sanitizeMcpModelPayload(record)) as Record<string, unknown>;
  return {
    ...cleanRecord,
    ...envelope
  } as T;
}

export function isMcpScopeMismatchError(error: unknown): boolean {
  const message = messageFromError(error);
  return /(?:project|workspace|repository binding) mismatch|actor is bound to (?:no project|project)|does not belong to the authenticated workspace/i.test(message);
}

function redactMessage(message: string): string {
  const redacted = redactDiagnosticsValue(message);
  return typeof redacted === "string" ? redacted : GENERIC_MCP_TOOL_ERROR;
}

function isPublicMcpErrorMessage(message: string): boolean {
  return PUBLIC_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function hasInternalErrorHint(message: string): boolean {
  return INTERNAL_ERROR_HINTS.some((pattern) => pattern.test(message));
}

export function sanitizeMcpErrorForAgent(error: unknown, options: { alwaysInternal?: boolean } = {}): string {
  if (options.alwaysInternal) return GENERIC_MCP_TOOL_ERROR;
  const raw = messageFromError(error).trim();
  if (!raw) return GENERIC_MCP_TOOL_ERROR;
  const redacted = redactMessage(raw).trim();
  if (!redacted || redacted === "[redacted]") return GENERIC_MCP_TOOL_ERROR;
  if (hasInternalErrorHint(raw) || hasInternalErrorHint(redacted)) return GENERIC_MCP_TOOL_ERROR;
  if (isPublicMcpErrorMessage(redacted)) return redacted;
  return GENERIC_MCP_TOOL_ERROR;
}

/**
 * The agent-facing text for any non-public failure is GENERIC_MCP_TOOL_ERROR, which
 * tells the caller to "check server logs" — so every sanitize boundary MUST also put
 * the raw cause where a server log can actually show it. stderr is the only safe
 * channel on stdio (stdout owns the protocol); MCP hosts capture it into their
 * per-server log files. Secret-shaped substrings are still redacted; internal
 * paths/hints are deliberately kept — that is the whole point of a server-side log.
 */
export function logRawMcpToolError(context: string, error: unknown): void {
  const redactedMessage = redactDiagnosticsValue(messageFromError(error));
  const message = typeof redactedMessage === "string" && redactedMessage.trim()
    ? redactedMessage.trim()
    : "(unprintable error)";
  const stackTail = error instanceof Error && error.stack
    ? error.stack.split("\n").slice(1, 7).join("\n")
    : "";
  const redactedStack = stackTail ? redactDiagnosticsValue(stackTail) : "";
  const stack = typeof redactedStack === "string" && redactedStack ? `\n${redactedStack}` : "";
  process.stderr.write(`[serai-mcp] ${context} failed: ${message}${stack}\n`);
}
