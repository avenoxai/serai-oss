import { buildHubErrorEnvelope, isHubErrorCode, type HubErrorCode, type HubErrorEnvelope } from "./error-envelope.js";

/** Closed additive machine slot; legacy transport fields remain owned by their wrappers. */
export interface HubFailureProjection {
  failure: HubErrorEnvelope;
}

/** Call only with the locally classified envelope. Never adopt `payload.failure` as authority. */
export function hubFailureProjection(envelope: HubErrorEnvelope): HubFailureProjection {
  return { failure: buildHubErrorEnvelope({
    code: envelope.code,
    message: envelope.message,
    recovery: envelope.recovery,
    retryable: envelope.retryable,
    restartRequired: envelope.restartRequired,
    doNotRetrySameRoute: envelope.doNotRetrySameRoute,
    diagnosticRef: envelope.diagnosticRef,
    receiptId: envelope.receiptId
  }) };
}

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const captured: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of ["code", "error", "output", "executorOutcome", "status", "decision", "name", "message", "retryable", "doNotRetrySameRoute"]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) captured[key] = descriptor.value;
  }
  // Built-in Error names live on their prototypes. Read only a data descriptor,
  // never a custom getter that could turn failure rendering into another failure.
  if (value instanceof Error && captured.name === undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "name");
    if (descriptor && "value" in descriptor) captured.name = descriptor.value;
  }
  // DOMException's platform fields are prototype accessors. Invoke only those
  // built-in getters, bypassing any instance/subclass getter; forged instances fail closed.
  if (typeof DOMException !== "undefined" && value instanceof DOMException) {
    for (const key of ["name", "message"] as const) {
      if (captured[key] !== undefined) continue;
      try {
        captured[key] = Object.getOwnPropertyDescriptor(DOMException.prototype, key)?.get?.call(value);
      } catch {
        // An object with the prototype but without platform internal slots is not an exception.
      }
    }
  }
  return captured;
}

function messageFromError(error: unknown): string {
  if (typeof error === "string") return error;
  const record = errorRecord(error);
  return typeof record?.message === "string" ? record.message : "";
}

const HOST_EFFECT_UNCERTAIN_CODES = new Set([
  "claimed_ambiguous", "host_command_execution_ambiguous", "host_command_finalization_failed", "host_command_finalization_rejected"
]);
const HOST_EFFECT_RECONCILIATION = "The host may already have applied this call. Reconcile the existing invocation, execution evidence and reservation before any new attempt.";

function hasUncertainHostEffect(record: Record<string, unknown> | undefined): boolean {
  return (record?.decision === "failed" && record.status === "ambiguous") ||
    (typeof record?.code === "string" && HOST_EFFECT_UNCERTAIN_CODES.has(record.code.trim().toLowerCase()));
}

/** Local error advice may restrict the taxonomy; data can never relax its retry policy. */
export function hubFailureRetryRestrictions(error: unknown): {
  retryable?: false;
  doNotRetrySameRoute?: true;
  recovery?: string;
} {
  const record = errorRecord(error);
  const code = typeof record?.code === "string" ? record.code : messageFromError(error);
  if (HOST_EFFECT_UNCERTAIN_CODES.has(code.trim().toLowerCase()) || hasUncertainHostEffect(record)) return {
    retryable: false,
    doNotRetrySameRoute: true,
    recovery: HOST_EFFECT_RECONCILIATION
  };
  const permanent = record?.name === "PermanentOutboxError";
  if (record?.retryable !== false && !permanent) return {};
  return {
    retryable: false,
    ...(record?.doNotRetrySameRoute === true || permanent ? { doNotRetrySameRoute: true } : {})
  };
}

const HUB_ERROR_CODE_ALIASES: Readonly<Record<string, HubErrorCode>> = Object.freeze({
  adapter_failed: "CONNECTOR_CALL_FAILED",
  approval_required: "APPROVAL_REQUIRED",
  auth_required: "CONNECTOR_AUTH_REQUIRED",
  authentication_required: "ACTOR_REQUIRED",
  backend_unavailable: "STORE_TEMPORARILY_UNAVAILABLE",
  invalid_arguments: "INVALID_TOOL_INPUT",
  missing_or_empty_argument: "MISSING_REQUIRED_ARGUMENT",
  nonexistent_flag: "UNSUPPORTED_FIELD",
  unknown_flag: "UNSUPPORTED_FIELD",
  unknown_command: "TOOL_NOT_FOUND",
  stale_binding: "REPO_BINDING_MISMATCH",
  identity_unbound: "ACTOR_REQUIRED",
  identity_enrollment_failed: "ACTOR_NOT_REGISTERED",
  enrollment_revoked: "ACTOR_NOT_REGISTERED",
  enrollment_not_found: "ACTOR_NOT_REGISTERED",
  no_durable_backend: "STORE_TEMPORARILY_UNAVAILABLE",
  not_authorized: "POLICY_BLOCKED",
  budget_exhausted: "SESSION_BUDGET_EXHAUSTED",
  context_compile_failed: "CONTEXT_COMPILE_FAILED",
  credential_unresolved: "CREDENTIAL_UNRESOLVED",
  claimed_ambiguous: "DURABLE_WRITE_UNCONFIRMED",
  executor_backend_not_implemented: "EXECUTOR_BACKEND_UNAVAILABLE",
  feature_flag_disabled: "CONNECTOR_DISABLED",
  host_command_runtime_unavailable: "HOST_RUNTIME_UNAVAILABLE",
  host_command_ticket_binding_invalid: "HOST_TICKET_INVALID",
  host_command_ticket_pending: "HOST_RUNTIME_UNAVAILABLE",
  host_command_ticket_claim_rejected: "HOST_TICKET_INVALID",
  host_command_execution_ambiguous: "DURABLE_WRITE_UNCONFIRMED",
  host_command_finalization_failed: "DURABLE_WRITE_UNCONFIRMED",
  host_command_finalization_rejected: "DURABLE_WRITE_UNCONFIRMED",
  hub_call_recursion: "HUB_CALL_RECURSION",
  invalid_context_request: "INVALID_CONTEXT_REQUEST",
  invalid_enrichment_request: "INVALID_TOOL_INPUT",
  invalid_tool_input: "INVALID_TOOL_INPUT",
  manual_connector_reference_only: "EXECUTOR_BACKEND_UNAVAILABLE",
  mcp_internal_error: "INTERNAL_ERROR",
  mcp_passthrough_tool_not_found: "PASSTHROUGH_TOOL_MISSING",
  mcp_stdio_host_not_allowlisted: "CONNECTOR_NOT_CONFIGURED",
  mcp_schema_discovery_failed: "PASSTHROUGH_TOOL_MISSING",
  mcp_scope_mismatch: "ACTOR_PROJECT_MISMATCH",
  not_configured: "CONNECTOR_NOT_CONFIGURED",
  not_implemented: "EXECUTOR_BACKEND_UNAVAILABLE",
  reference_only: "EXECUTOR_BACKEND_UNAVAILABLE",
  scratchpad_mutation_failed: "DURABLE_WRITE_UNCONFIRMED",
  scratchpad_receipt_append_failed: "RECEIPT_WRITE_FAILED",
  store_hydration_failed: "STORE_HYDRATION_FAILED",
  store_temporarily_unavailable: "STORE_TEMPORARILY_UNAVAILABLE",
  tool_not_active: "TOOL_NOT_ACTIVE",
  tool_registration_conflict: "TOOL_MANIFEST_DRIFT",
  timed_out: "DEADLINE_EXCEEDED",
  unknown_domain: "UNKNOWN_DOMAIN_OR_MODE",
  unknown_mode: "UNKNOWN_DOMAIN_OR_MODE",
  unknown_workspace: "UNKNOWN_WORKSPACE",
  unsupported_field: "UNSUPPORTED_FIELD",
  unsupported_tool_input_schema: "UNSUPPORTED_TOOL_INPUT_SCHEMA"
});

const RESUME_FAILURE_STATUSES = new Set([
  "resume_already_executed",
  "resume_denied",
  "resume_expired",
  "resume_outcome_ambiguous",
  "resume_reserved",
  "resume_unreadable",
  "resume_unknown"
]);

export function resolveHubErrorCode(value: unknown): HubErrorCode | undefined {
  if (typeof value !== "string") return undefined;
  if (isHubErrorCode(value)) return value;
  const normalized = value.trim();
  if (isHubErrorCode(normalized.toUpperCase())) return normalized.toUpperCase() as HubErrorCode;
  if (normalized === "resume_pending") return "APPROVAL_REQUIRED";
  if (RESUME_FAILURE_STATUSES.has(normalized)) return "RESUME_FAILURE";
  const alias = normalized.toLowerCase();
  return Object.hasOwn(HUB_ERROR_CODE_ALIASES, alias) ? HUB_ERROR_CODE_ALIASES[alias] : undefined;
}

/** A classification is a projection, never identity, retry execution, or receipt authority. */
export function classifyHubFailure(error: unknown): HubErrorCode {
  const record = errorRecord(error);
  if (hasUncertainHostEffect(record)) return "DURABLE_WRITE_UNCONFIRMED";
  const output = errorRecord(record?.output);
  for (const candidate of [record?.code, record?.error, output?.code, output?.executorOutcome, record?.status]) {
    const code = resolveHubErrorCode(candidate);
    if (code) return code;
  }

  const name = typeof record?.name === "string" ? record.name : "";
  if (name === "HostCommandRuntimeUnavailableError") return "HOST_RUNTIME_UNAVAILABLE";
  if (name === "StoreHydrationError") return "STORE_HYDRATION_FAILED";
  if (name === "StoreTemporarilyUnavailableError") return "STORE_TEMPORARILY_UNAVAILABLE";
  if (name === "UnknownWorkspaceError") return "UNKNOWN_WORKSPACE";
  if (name === "IdempotencyConflictError") return "IDEMPOTENCY_CONFLICT";
  if (name === "ReceiptDurabilityUnconfirmedError") return "DURABLE_WRITE_UNCONFIRMED";
  if (name === "ToolInputValidationError" || name === "ToolEnrichmentRequestValidationError" || name === "ZodError") {
    return "INVALID_TOOL_INPUT";
  }
  if (name === "HostCommandValidationError") return "INVALID_TOOL_INPUT";
  if (name === "McpPassthroughToolNotFoundError") return "PASSTHROUGH_TOOL_MISSING";
  if (/^(?:RetryableOutboxError|OutboxFlushDeadlineError|OutboxFlushWedgeError|PermanentOutboxError)$/.test(name)) {
    return "DURABLE_WRITE_UNCONFIRMED";
  }
  if (name === "TimeoutError" || name === "AbortError") return "DEADLINE_EXCEEDED";
  if (name === "SyntaxError") return "MALFORMED_REQUEST_BODY";

  const message = messageFromError(error).trim();
  if (message.startsWith("host_command_runtime_unavailable:")) return "HOST_RUNTIME_UNAVAILABLE";
  const messageCode = resolveHubErrorCode(message);
  if (messageCode) return messageCode;
  if (/hub token is required[\s\S]*SERAI_HUB_TOKEN is not set/i.test(message)) return "AGENT_TOKEN_MISSING";
  if (/cannot verify hub token|hub token (?:signature|audience|role|issuer).*invalid|hub token (?:must be|is expired|was issued)|missing required claims/i.test(message)) {
    return "HUB_TOKEN_UNVERIFIABLE";
  }
  if (/hub token (?:scope contract|v2|scope_mode)|legacy hub-token scope compatibility|workspace-global hub token|hub token actor .*workspace-global capability/i.test(message)) {
    return "TOKEN_SCOPE_CONTRACT_UNSUPPORTED";
  }
  if (/repository binding (?:workspace|project) mismatch/i.test(message)) return "REPO_BINDING_MISMATCH";
  if (
    /repository root.*(?:trusted|bound)|repoRoot .*does not match trusted MCP launch root|launch the MCP server from the repository root/i.test(message)
  ) {
    return "REPO_ROOT_UNTRUSTED";
  }
  if (/repository (?:is )?(?:unbound|not bound)/i.test(message)) return "REPO_UNBOUND";
  if (/project mismatch:[\s\S]*actor is bound|actor .*has no project binding/i.test(message)) return "ACTOR_PROJECT_MISMATCH";
  if (/(?:hub|tunnel|static tunnel) token (?:workspace|actor|project) mismatch/i.test(message)) return "TOKEN_SCOPE_MISMATCH";
  if (/hub token durable project binding changed/i.test(message)) return "ACTOR_PROJECT_MISMATCH";
  if (/hub token durable enrollment binding changed/i.test(message)) return "ACTOR_OWNERSHIP_DENIED";
  if (/does not own actor|hub token user mismatch/i.test(message)) return "ACTOR_OWNERSHIP_DENIED";
  if (/unknown actor|actor .*is not registered|hub token enrollment (?:has been revoked|is not claimed|is no longer active|belongs to a different actor)|durable enrollment[\s\S]*(?:was not found|is ambiguous|revoked|not claimed|no longer active)/i.test(message)) {
    return "ACTOR_NOT_REGISTERED";
  }
  if (/actor (?:.*has no active (?:role|access)|has no active workspace role)/i.test(message)) return "ACTOR_ROLE_INACTIVE";
  if (
    /actor(?:Id)? is required|requires (?:an? )?(?:authenticated )?actor|authenticated actor is required|missing (?:(?:an?|the) )?(?:durable )?actor binding|missing a configured workspace or actor binding/i.test(message)
  ) {
    return "ACTOR_REQUIRED";
  }
  if (/tunnel (?:access|OAuth|token)/i.test(message)) return "TUNNEL_AUTH_REJECTED";

  if (/Project .* is not available in workspace/i.test(message)) return "PROJECT_NOT_IN_WORKSPACE";
  if (/projectId is required|requires a projectId/i.test(message)) return "PROJECT_SCOPE_REQUIRED";
  if (/^Unknown workspace:/i.test(message)) return "UNKNOWN_WORKSPACE";
  if (/workspace .* (?:does not exist|was not found|could not be resolved|is unavailable)/i.test(message)) return "WORKSPACE_UNRESOLVED";

  if (/approval has already been reserved or consumed/i.test(message)) return "APPROVAL_UNAVAILABLE";
  if (/session .*budget .*exhausted|budget forbids/i.test(message)) return "SESSION_BUDGET_EXHAUSTED";
  if (/checkpoint .*required|requires .*checkpoint/i.test(message)) return "CHECKPOINT_REQUIRED";
  if (/requires (?:an? )?(?:owner|admin)|insufficient (?:seat )?role/i.test(message)) return "SEAT_ROLE_INSUFFICIENT";
  if (/blocked by (?:hub )?policy|not permitted by (?:hub )?policy/i.test(message)) return "POLICY_BLOCKED";

  if (/unsupported field|does not accept unknown field|contains an unknown field/i.test(message)) return "UNSUPPORTED_FIELD";
  if (/^(?:hub [A-Za-z0-9_-]+ --)?[A-Za-z0-9_.-]+ must be (?:a |an |one of: )/i.test(message)) return "INVALID_TOOL_INPUT";
  if (/ requires --[A-Za-z]| is required(?: .*)?\.?$|^hub_[A-Za-z0-9_]+ requires /i.test(message)) return "MISSING_REQUIRED_ARGUMENT";
  if (/^Unsupported .+|Invalid enum value|not accepted/i.test(message)) return "UNSUPPORTED_ENUM_VALUE";
  if (/Invalid JSON body|Expected \{ tool, input \}|request body.*(?:object|malformed)/i.test(message)) return "MALFORMED_REQUEST_BODY";
  if (/hub_call cannot target hub_call/i.test(message)) return "HUB_CALL_RECURSION";
  if (/context request contains unsupported|unsupported context collection/i.test(message)) return "INVALID_CONTEXT_REQUEST";
  if (/unknown (?:tool )?domain|unknown mode/i.test(message)) return "UNKNOWN_DOMAIN_OR_MODE";

  if (/store hydrate failed|store hydration failed/i.test(message)) return "STORE_HYDRATION_FAILED";
  if (/store temporarily unavailable/i.test(message)) return "STORE_TEMPORARILY_UNAVAILABLE";
  if (/outbox|durable write|could not confirm whether .* mutation committed/i.test(message)) return "DURABLE_WRITE_UNCONFIRMED";
  if (/could not compile .*context|context compile failed/i.test(message)) return "CONTEXT_COMPILE_FAILED";
  if (/(?:feature|scratchpad) is disabled/i.test(message)) return "FEATURE_DISABLED";
  if (/transport .* (?:does not own|has no|unavailable)|credential resolver.*unavailable/i.test(message)) {
    return "TRANSPORT_CAPABILITY_UNAVAILABLE";
  }
  if (/executor backend.*(?:unavailable|not implemented)|manual connector reference only/i.test(message)) {
    return "EXECUTOR_BACKEND_UNAVAILABLE";
  }
  if (/deadline exceeded|timed? ?out|timeout/i.test(message)) return "DEADLINE_EXCEEDED";
  if (/mem0|upstream provider.*unavailable|ECONNRESET|ENOTFOUND|ECONNREFUSED/i.test(message)) return "UPSTREAM_PROVIDER_UNAVAILABLE";

  if (/^Tool [A-Za-z0-9_.:-]+ is not loaded/i.test(message)) return "TOOL_NOT_LOADED";
  if (/^Tool [A-Za-z0-9_.:-]+ not found/i.test(message)) return "TOOL_NOT_FOUND";
  if (/tool .*not active/i.test(message)) return "TOOL_NOT_ACTIVE";
  if (/unknown or unsupported tunnel tool/i.test(message)) return "TUNNEL_TOOL_UNSUPPORTED";
  if (/context snapshot .* is not current/i.test(message)) return "CONTEXT_SNAPSHOT_STALE";
  if (/MCP tool .* was not returned by connection|schema discovery failed/i.test(message)) return "PASSTHROUGH_TOOL_MISSING";
  if (/^Unknown dataset: /.test(message)) return "RESOURCE_NOT_IN_SCOPE";
  if (
    /not found in (?:the requested )?scope|^Agent template not found in this workspace\/project scope\.$|not visible in this (?:workspace|project)|does not belong to the authenticated workspace|does not exist in the authenticated workspace/i.test(message)
  ) {
    return "RESOURCE_NOT_IN_SCOPE";
  }
  if (/tool manifest.*(?:drift|missing)|missing from the ListTools manifest/i.test(message)) return "TOOL_MANIFEST_DRIFT";

  if (/connector .*auth|provider authentication required|connect_provider/i.test(message)) return "CONNECTOR_AUTH_REQUIRED";
  if (/connector .*not configured|provider .*not configured/i.test(message)) return "CONNECTOR_NOT_CONFIGURED";
  if (/connector .*disabled/i.test(message)) return "CONNECTOR_DISABLED";
  if (
    /credential.*(?:unresolved|missing|unavailable)|no host credential is available|vault reference.*(?:required|unresolved)/i.test(message)
  ) {
    return "CREDENTIAL_UNRESOLVED";
  }
  if (/connector .*failed|provider .*rejected|adapter_failed/i.test(message)) return "CONNECTOR_CALL_FAILED";

  if (/idempotency/i.test(message)) return "IDEMPOTENCY_CONFLICT";
  if (/receipt.*(?:write|append|persist).*fail/i.test(message)) return "RECEIPT_WRITE_FAILED";
  if (/governance wiring|MCP direct handler .* maps to governed catalog tool|route it through invokeGovernedMcpTool/i.test(message)) {
    return "GOVERNANCE_WIRING_VIOLATION";
  }
  if (/^resume_(?:denied|expired|outcome_ambiguous|unreadable|unknown)$/i.test(message)) return "RESUME_FAILURE";
  return "INTERNAL_ERROR";
}


export function hubFailureCodeForResult(record: Record<string, unknown>): HubErrorCode | undefined {
  // The router's completed effect is authoritative. Successful provider data can contain
  // error/code/status fields, including after a transport flattens it into this object.
  if (record.decision === "executed") return undefined;
  if (hasUncertainHostEffect(record)) return "DURABLE_WRITE_UNCONFIRMED";
  if (record.unbound === true) return "REPO_UNBOUND";
  if (record.status === "resume_pending") return "APPROVAL_REQUIRED";
  if (typeof record.status === "string" && RESUME_FAILURE_STATUSES.has(record.status)) return "RESUME_FAILURE";
  if (record.decision === "needs_approval") return "APPROVAL_REQUIRED";
  const output = errorRecord(record.output);
  for (const candidate of [record.error, record.code, output?.code, output?.executorOutcome, record.status]) {
    const code = resolveHubErrorCode(candidate);
    if (code) return code;
  }
  if (record.decision === "blocked") {
    const reason = typeof record.reason === "string" ? record.reason : "";
    const outcome = typeof output?.executorOutcome === "string" ? output.executorOutcome : "";
    if (/approval has already been reserved or consumed/i.test(reason)) return "APPROVAL_UNAVAILABLE";
    if (/budget .*exhausted|budget forbids/i.test(reason)) return "SESSION_BUDGET_EXHAUSTED";
    if (record.requiredAction === "create_checkpoint") return "CHECKPOINT_REQUIRED";
    if (record.requiredAction === "register_tool") return "TOOL_NOT_FOUND";
    if (record.requiredAction === "connect_provider") {
      if (outcome === "auth_required") return "CONNECTOR_AUTH_REQUIRED";
      if (outcome === "reference_only" || outcome === "not_implemented") return "EXECUTOR_BACKEND_UNAVAILABLE";
      if (/disabled/i.test(reason)) return "CONNECTOR_DISABLED";
      return "CONNECTOR_NOT_CONFIGURED";
    }
    if (/requires (?:an? )?(?:owner|admin)|insufficient (?:seat )?role/i.test(reason)) return "SEAT_ROLE_INSUFFICIENT";
    return "POLICY_BLOCKED";
  }
  if (record.decision === "failed") return "CONNECTOR_CALL_FAILED";
  return undefined;
}

/** Fixed recovery for refused resumes keeps reservations and completed effects non-replayable. */
export function hubFailureRecoveryForResult(record: Record<string, unknown>): string | undefined {
  if (hasUncertainHostEffect(record)) {
    return HOST_EFFECT_RECONCILIATION;
  }
  switch (record.status) {
    case "resume_pending":
      return "Wait for the operator's decision, then resume with the existing handle.";
    case "resume_already_executed":
      return "Inspect the completed invocation and its existing receipt; this handle already executed.";
    case "resume_reserved":
      return "This invocation is already reserved. Inspect its reservation and finalization state; do not start a second attempt.";
    case "resume_outcome_ambiguous":
      return "The provider may already have applied this call. Reconcile the provider result and reservation before attempting any new write.";
    default:
      return undefined;
  }
}
