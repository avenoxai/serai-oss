import { redactAbsolutePaths, redactDiagnosticsText } from "./diagnostics-redaction.js";

export const HUB_ERROR_CATEGORIES = [
  "identity",
  "scope",
  "policy",
  "validation",
  "availability",
  "stale_catalog",
  "connector",
  "internal"
] as const;

export type HubErrorCategory = (typeof HUB_ERROR_CATEGORIES)[number];

export interface HubErrorTaxonomyEntry {
  category: HubErrorCategory;
  retryable: boolean;
  restartRequired: boolean;
  recovery: string;
  doNotRetrySameRoute: boolean;
}

function taxonomyEntry(
  category: HubErrorCategory,
  retryable: boolean,
  restartRequired: boolean,
  doNotRetrySameRoute: boolean,
  recovery: string
): HubErrorTaxonomyEntry {
  return Object.freeze({ category, retryable, restartRequired, doNotRetrySameRoute, recovery });
}

/**
 * AX-10's canonical 62-family failure vocabulary. `RESUME_FAILURE` represents the
 * structurally distinct resume-status family; resume payload adoption remains a
 * transport concern, while the stable family is reserved here for future callers.
 */
export const HUB_ERROR_TAXONOMY = Object.freeze({
  AGENT_TOKEN_MISSING: taxonomyEntry(
    "identity", false, true, true,
    "Run `hub doctor --surface <surface>`, then restart the MCP client."
  ),
  HUB_TOKEN_UNVERIFIABLE: taxonomyEntry(
    "identity", false, true, true,
    "Configure the hub-token signing secret on the server and restart it."
  ),
  TOKEN_SCOPE_MISMATCH: taxonomyEntry(
    "identity", false, true, true,
    "Reconnect with the token bound to this workspace and actor."
  ),
  ACTOR_OWNERSHIP_DENIED: taxonomyEntry(
    "identity", false, false, true,
    "Use the agent identity this token owns, or re-enroll with `hub connect`."
  ),
  ACTOR_NOT_REGISTERED: taxonomyEntry(
    "identity", false, true, true,
    "Re-enroll this agent with `hub connect`, then restart the MCP client."
  ),
  ACTOR_ROLE_INACTIVE: taxonomyEntry(
    "identity", false, false, true,
    "Ask a workspace owner to restore this agent's seat."
  ),
  ACTOR_REQUIRED: taxonomyEntry(
    "identity", false, false, true,
    "Pass `actorId`, or bind the hub token to an actor."
  ),
  TUNNEL_AUTH_REJECTED: taxonomyEntry(
    "identity", false, true, true,
    "Supply a valid tunnel bearer credential."
  ),

  ACTOR_PROJECT_MISMATCH: taxonomyEntry(
    "scope", false, true, true,
    "Reconnect the MCP session using the project this actor is bound to."
  ),
  REPO_BINDING_MISMATCH: taxonomyEntry(
    "scope", false, true, true,
    "Fix `.serai/config.json` or stop passing an overriding scope, then restart the client."
  ),
  REPO_ROOT_UNTRUSTED: taxonomyEntry(
    "scope", false, true, true,
    "Launch the MCP server from the repository root it is bound to."
  ),
  REPO_UNBOUND: taxonomyEntry(
    "scope", false, false, true,
    "Run `hub connect` in this repository, or work without Serai."
  ),
  PROJECT_NOT_IN_WORKSPACE: taxonomyEntry(
    "scope", false, false, true,
    "Pass a project id that exists in this workspace."
  ),
  PROJECT_SCOPE_REQUIRED: taxonomyEntry(
    "scope", false, false, false,
    "Pass `projectId`."
  ),
  UNKNOWN_WORKSPACE: taxonomyEntry(
    "scope", false, false, true,
    "Pass a registered workspace id from the returned available-workspaces list."
  ),
  WORKSPACE_UNRESOLVED: taxonomyEntry(
    "scope", false, false, true,
    "Verify the workspace exists in the live hub, then retry."
  ),
  TOKEN_SCOPE_CONTRACT_UNSUPPORTED: taxonomyEntry(
    "scope", false, true, true,
    "Mint a v2-scoped hub token and restart the client."
  ),

  POLICY_BLOCKED: taxonomyEntry(
    "policy", false, false, true,
    "Run `hub_request_approval` for this tool, or use a permitted route."
  ),
  APPROVAL_REQUIRED: taxonomyEntry(
    "policy", false, false, false,
    "Have the operator approve the returned approval id, then re-call with `resumeHandle`."
  ),
  APPROVAL_UNAVAILABLE: taxonomyEntry(
    "policy", false, false, true,
    "Run `hub_request_approval` to request a fresh approval."
  ),
  SESSION_BUDGET_EXHAUSTED: taxonomyEntry(
    "policy", false, false, true,
    "Start a new session or raise the workspace tool budget."
  ),
  CHECKPOINT_REQUIRED: taxonomyEntry(
    "policy", false, false, false,
    "Create a checkpoint with `hub_create_checkpoint`, then retry."
  ),
  SEAT_ROLE_INSUFFICIENT: taxonomyEntry(
    "policy", false, false, true,
    "Ask a workspace owner or admin to perform this operation."
  ),
  HOST_TICKET_INVALID: taxonomyEntry(
    "policy", false, false, true,
    "Re-issue the host command because the approved ticket no longer binds this resolver."
  ),

  INVALID_TOOL_INPUT: taxonomyEntry(
    "validation", false, false, false,
    "Load this tool's schema and re-send the request with the named field corrected."
  ),
  UNSUPPORTED_FIELD: taxonomyEntry(
    "validation", false, false, false,
    "Remove or rename the field named in `rejectedFields`."
  ),
  UNSUPPORTED_TOOL_INPUT_SCHEMA: taxonomyEntry(
    "validation", false, false, true,
    "Report that this tool's catalog schema cannot be validated."
  ),
  MISSING_REQUIRED_ARGUMENT: taxonomyEntry(
    "validation", false, false, false,
    "Supply the named argument."
  ),
  UNSUPPORTED_ENUM_VALUE: taxonomyEntry(
    "validation", false, false, false,
    "Use one of the accepted values listed in the message."
  ),
  MALFORMED_REQUEST_BODY: taxonomyEntry(
    "validation", false, false, false,
    "Send `{tool,input}` or a JSON-RPC `tools/call` body."
  ),
  HUB_CALL_RECURSION: taxonomyEntry(
    "validation", false, false, true,
    "Target the real tool instead of `hub_call`."
  ),
  INVALID_CONTEXT_REQUEST: taxonomyEntry(
    "validation", false, false, false,
    "Drop the unsupported collection and re-request context."
  ),
  UNKNOWN_DOMAIN_OR_MODE: taxonomyEntry(
    "validation", false, false, false,
    "Use one of the returned known domains or available modes."
  ),

  STORE_HYDRATION_FAILED: taxonomyEntry(
    "availability", true, false, false,
    "Retry once; if it repeats, report it with `hub_report_tool_issue`."
  ),
  STORE_TEMPORARILY_UNAVAILABLE: taxonomyEntry(
    "availability", true, false, false,
    "Retry after a short pause."
  ),
  DURABLE_WRITE_UNCONFIRMED: taxonomyEntry(
    "availability", true, false, false,
    "Retry only with the same `idempotencyKey`, or inspect the scope before retrying."
  ),
  CONTEXT_COMPILE_FAILED: taxonomyEntry(
    "availability", true, false, false,
    "Retry with a narrower `include[]` or a targeted context tool."
  ),
  FEATURE_DISABLED: taxonomyEntry(
    "availability", false, false, true,
    "Ask the operator to enable this feature on the server."
  ),
  HOST_RUNTIME_UNAVAILABLE: taxonomyEntry(
    "availability", false, false, true,
    "Use a transport with host-command execution enabled."
  ),
  TRANSPORT_CAPABILITY_UNAVAILABLE: taxonomyEntry(
    "availability", false, false, true,
    "Use a transport with the required adapter or credential resolver."
  ),
  EXECUTOR_BACKEND_UNAVAILABLE: taxonomyEntry(
    "availability", false, false, true,
    "Connect the provider, or run this step manually."
  ),
  UPSTREAM_PROVIDER_UNAVAILABLE: taxonomyEntry(
    "availability", true, false, false,
    "Retry because the external provider is unreachable."
  ),
  DEADLINE_EXCEEDED: taxonomyEntry(
    "availability", true, false, false,
    "Retry with a smaller request."
  ),
  REQUEST_CANCELLED: taxonomyEntry(
    "availability", true, false, false,
    "The caller cancelled this request; re-issue it if the result is still needed."
  ),

  TOOL_NOT_LOADED: taxonomyEntry(
    "stale_catalog", false, false, false,
    "Call `hub_load_tools` with the named domain, then retry."
  ),
  TOOL_NOT_FOUND: taxonomyEntry(
    "stale_catalog", false, false, true,
    "List the catalog because this tool does not exist."
  ),
  TOOL_NOT_ACTIVE: taxonomyEntry(
    "stale_catalog", false, false, false,
    "Load the domain in `domainHint`, then retry."
  ),
  TUNNEL_TOOL_UNSUPPORTED: taxonomyEntry(
    "stale_catalog", false, false, true,
    "Use a transport that exposes this tool."
  ),
  CONTEXT_SNAPSHOT_STALE: taxonomyEntry(
    "stale_catalog", false, false, false,
    "Fetch a fresh `context-frame.v1`."
  ),
  PASSTHROUGH_TOOL_MISSING: taxonomyEntry(
    "stale_catalog", false, false, true,
    "Reconnect the provider because its tool list no longer contains this tool."
  ),
  RESOURCE_NOT_IN_SCOPE: taxonomyEntry(
    "stale_catalog", false, false, true,
    "Use a record visible in this workspace and project."
  ),
  TOOL_MANIFEST_DRIFT: taxonomyEntry(
    "stale_catalog", false, true, true,
    "Restart the MCP client to rebuild the tool manifest."
  ),
  TOOL_SCHEMA_STALE: taxonomyEntry(
    "stale_catalog", false, false, false,
    "Reload the tool's domain with hub_load_tools, inspect hub_get_tool_schema, then correct the request."
  ),

  CONNECTOR_CALL_FAILED: taxonomyEntry(
    "connector", true, false, false,
    "Check the connector and retry the provider call."
  ),
  CONNECTOR_AUTH_REQUIRED: taxonomyEntry(
    "connector", false, false, true,
    "Reconnect the provider account in the hub."
  ),
  CONNECTOR_NOT_CONFIGURED: taxonomyEntry(
    "connector", false, false, true,
    "Configure this connector before invoking the tool."
  ),
  CONNECTOR_DISABLED: taxonomyEntry(
    "connector", false, false, true,
    "Ask the operator to enable this connector in workspace policy."
  ),
  CREDENTIAL_UNRESOLVED: taxonomyEntry(
    "connector", false, false, true,
    "Store the credential as a vault reference and retry."
  ),

  INTERNAL_ERROR: taxonomyEntry(
    "internal", true, false, false,
    "Use `diagnosticRef` to correlate the server log, then run `hub doctor` if it repeats."
  ),
  IDEMPOTENCY_CONFLICT: taxonomyEntry(
    "internal", false, false, true,
    "Retry with a fresh `idempotencyKey`."
  ),
  RECEIPT_WRITE_FAILED: taxonomyEntry(
    "internal", true, false, false,
    "Do not assume whether the call ran; inspect the receipt scope before acting."
  ),
  GOVERNANCE_WIRING_VIOLATION: taxonomyEntry(
    "internal", false, true, true,
    "Report the server governance-wiring misconfiguration."
  ),
  RESUME_FAILURE: taxonomyEntry(
    "internal", false, false, true,
    "Follow the returned resume status and request a new approval for an expired or unknown handle."
  )
});

export type HubErrorCode = keyof typeof HUB_ERROR_TAXONOMY;

export const HUB_ERROR_CODES = Object.freeze(
  Object.keys(HUB_ERROR_TAXONOMY) as HubErrorCode[]
);

export interface HubErrorEnvelope {
  ok: false;
  code: HubErrorCode;
  category: HubErrorCategory;
  message: string;
  retryable: boolean;
  restartRequired: boolean;
  recovery: string;
  doNotRetrySameRoute: boolean;
  diagnosticRef?: string;
  receiptId?: string;
}

export interface BuildHubErrorEnvelopeInput {
  code: HubErrorCode;
  message: string;
  diagnosticRef?: string;
  receiptId?: string;
  recovery?: string;
  retryable?: boolean;
  restartRequired?: boolean;
  doNotRetrySameRoute?: boolean;
}

export const HUB_ERROR_MESSAGE_MAX_LENGTH = 200;
export const HUB_ERROR_RECOVERY_MAX_LENGTH = 240;
export const HUB_ERROR_REFERENCE_MAX_LENGTH = 160;

function boundedSafeText(value: unknown, maxLength: number, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const redacted = redactAbsolutePaths(redactDiagnosticsText(value))
    .replace(/\s+/g, " ")
    .trim();
  const safe = redacted || fallback;
  return safe.length <= maxLength ? safe : `${safe.slice(0, maxLength - 3)}...`;
}

function optionalSafeReference(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const safe = boundedSafeText(value, HUB_ERROR_REFERENCE_MAX_LENGTH, "");
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(safe) ? safe : undefined;
}

export function isHubErrorCode(value: unknown): value is HubErrorCode {
  return typeof value === "string" && Object.hasOwn(HUB_ERROR_TAXONOMY, value);
}

export function buildHubErrorEnvelope(input: BuildHubErrorEnvelopeInput): HubErrorEnvelope {
  const code = isHubErrorCode(input.code) ? input.code : "INTERNAL_ERROR";
  const defaults = HUB_ERROR_TAXONOMY[code];
  let retryable = input.retryable ?? defaults.retryable;
  const restartRequired = input.restartRequired ?? defaults.restartRequired;
  let doNotRetrySameRoute = input.doNotRetrySameRoute ?? defaults.doNotRetrySameRoute;

  if (restartRequired) retryable = false;
  if (retryable) doNotRetrySameRoute = false;

  const envelope: HubErrorEnvelope = {
    ok: false,
    code,
    category: defaults.category,
    message: boundedSafeText(
      code === input.code ? input.message : "The hub request failed inside the server.",
      HUB_ERROR_MESSAGE_MAX_LENGTH,
      "The hub request failed."
    ),
    retryable,
    restartRequired,
    recovery: boundedSafeText(
      input.recovery ?? defaults.recovery,
      HUB_ERROR_RECOVERY_MAX_LENGTH,
      defaults.recovery
    ),
    doNotRetrySameRoute
  };
  const diagnosticRef = optionalSafeReference(input.diagnosticRef);
  const receiptId = optionalSafeReference(input.receiptId);
  if (diagnosticRef) envelope.diagnosticRef = diagnosticRef;
  if (receiptId) envelope.receiptId = receiptId;
  return envelope;
}

export function isHubErrorEnvelope(value: unknown): value is HubErrorEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as Partial<HubErrorEnvelope>;
  if (envelope.ok !== false || !isHubErrorCode(envelope.code)) return false;
  if (envelope.category !== HUB_ERROR_TAXONOMY[envelope.code].category) return false;
  if (typeof envelope.message !== "string" || !envelope.message || envelope.message.length > HUB_ERROR_MESSAGE_MAX_LENGTH) return false;
  if (typeof envelope.recovery !== "string" || !envelope.recovery || envelope.recovery.length > HUB_ERROR_RECOVERY_MAX_LENGTH) return false;
  if (typeof envelope.retryable !== "boolean" || typeof envelope.restartRequired !== "boolean") return false;
  if (typeof envelope.doNotRetrySameRoute !== "boolean") return false;
  if (envelope.restartRequired && envelope.retryable) return false;
  if (envelope.retryable && envelope.doNotRetrySameRoute) return false;
  if (envelope.diagnosticRef !== undefined && (typeof envelope.diagnosticRef !== "string" || !envelope.diagnosticRef)) return false;
  if (envelope.receiptId !== undefined && (typeof envelope.receiptId !== "string" || !envelope.receiptId)) return false;
  return true;
}

// AX-10 Wave B seam (issue24-wB): CLI adoption maps recovery to hint and carries category.
