import { createHash } from "node:crypto";
import {
  boundInputDisplay,
  sha256,
  verifiedBoundInput,
  type ApprovalRequest,
  countTokens,
  isValidClaimCodeShape,
  isValidJoinInvitationCodeShape,
  redactAgentVisibleValue
} from "@serai/core";

export type CliIssuedCapabilityRoute = "task-claim" | "hub-token" | "connect" | "join";
type RecipeOutputRoute = "show" | "validate" | "import" | "plan-run";

export interface CliOutputScrubOptions {
  /** Dispatch-owned route that intentionally issues a usable capability. */
  issuedCapabilityRoute?: CliIssuedCapabilityRoute;
  /** Dispatcher-owned exemption for exact approval fields in human approval list/show only. */
  approvalHumanOutput?: boolean;
  /** Dispatcher-owned recipe route: only its authored-data subtrees retain numeric arrays. */
  recipeOutputRoute?: RecipeOutputRoute;
}

export function recipeOutputRoute(command: string): RecipeOutputRoute | undefined {
  if (command === "recipes-show" || command === "recipes:show") return "show";
  if (command === "recipes-validate" || command === "recipes:validate") return "validate";
  if (command === "recipes-import" || command === "recipes:import") return "import";
  if (command === "recipes-plan-run" || command === "recipes:plan-run") return "plan-run";
  return undefined;
}

export interface CompactedNumericVector {
  dims: number;
  sample: number[];
  hash: string;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function looksLikeEmbeddingVector(value: readonly unknown[]): value is number[] {
  if (value.length < 16) return false;
  let hasFractionalValue = false;
  for (const item of value) {
    if (!isFiniteNumber(item)) return false;
    if (!Number.isInteger(item)) hasFractionalValue = true;
  }
  return hasFractionalValue;
}

function compactVector(value: readonly number[]): CompactedNumericVector {
  const hash = createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  return {
    dims: value.length,
    sample: value.slice(0, 3),
    hash: `sha256:${hash}`
  };
}

export function compactEmbeddings<T>(value: T): T {
  if (Array.isArray(value)) {
    if (looksLikeEmbeddingVector(value)) {
      return compactVector(value) as T;
    }
    return value.map((item) => compactEmbeddings(item)) as T;
  }

  if (!value || typeof value !== "object" || value instanceof Date) {
    return value;
  }

  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    output[key] = compactEmbeddings(nested);
  }
  return output as T;
}

function dataValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && descriptor.enumerable && "value" in descriptor ? descriptor.value : undefined;
}

function dataRecord(value: unknown, key?: string): Record<string, unknown> | undefined {
  const candidate = key === undefined ? value : dataValue(value, key);
  return candidate && typeof candidate === "object" && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : undefined;
}

function dataString(value: unknown, key: string): string | undefined {
  const candidate = dataValue(value, key);
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function restoreDataString(safeParent: unknown, key: string, value: string | undefined): void {
  if (!value || !safeParent || typeof safeParent !== "object" || Array.isArray(safeParent)) return;
  const descriptor = Object.getOwnPropertyDescriptor(safeParent, key);
  if (!descriptor || !("value" in descriptor)) return;
  Object.defineProperty(safeParent, key, { ...descriptor, value });
}

function validLease(value: string | undefined): boolean {
  return Boolean(value && Number.isFinite(Date.parse(value)));
}

function restoreTaskClaimCapability(raw: unknown, safe: unknown): void {
  const envelope = dataRecord(raw);
  const safeEnvelope = dataRecord(safe);
  if (!envelope || !safeEnvelope || dataValue(envelope, "state") !== "found" ||
      dataValue(envelope, "committed") !== true) return;
  const value = dataRecord(envelope, "value");
  const safeValue = dataRecord(safeEnvelope, "value");
  if (!value || !safeValue) return;

  const task = dataRecord(value, "task");
  const safeTask = dataRecord(safeValue, "task");
  if (task && safeTask) {
    const token = dataString(task, "claimToken");
    const receipt = dataRecord(value, "receipt");
    if (token && dataString(task, "id") && dataValue(task, "status") === "running" &&
        dataString(task, "claimedByActorId") && validLease(dataString(task, "claimLeaseExpiresAt")) &&
        receipt && dataValue(receipt, "status") === "executed") {
      restoreDataString(safeTask, "claimToken", token);
    }
    return;
  }

  const token = dataString(value, "claimToken");
  if (token && dataString(value, "taskId") && dataValue(value, "status") === "running" &&
      validLease(dataString(value, "claimLeaseExpiresAt"))) {
    restoreDataString(safeValue, "claimToken", token);
  }
}

function restoreHubTokenCapability(raw: unknown, safe: unknown): void {
  const payload = dataRecord(raw);
  const safePayload = dataRecord(safe);
  if (!payload || !safePayload) return;
  const token = dataString(payload, "token");
  const authorizationHeader = dataString(payload, "authorizationHeader");
  const claims = dataRecord(payload, "claims");
  if (!token || token.split(".").length !== 3 || authorizationHeader !== `Bearer ${token}` ||
      !claims || !dataString(claims, "sub") || !dataString(claims, "workspace_id")) return;
  restoreDataString(safePayload, "token", token);
  restoreDataString(safePayload, "authorizationHeader", authorizationHeader);
}

function claimCodeFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!url.pathname.endsWith("/agents") || !url.hash.startsWith("#code=")) return undefined;
    const code = decodeURIComponent(url.hash.slice("#code=".length));
    return isValidClaimCodeShape(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function restoreConnectClaimCapability(raw: unknown, safe: unknown): void {
  const payload = dataRecord(raw);
  const safePayload = dataRecord(safe);
  if (!payload || !safePayload) return;
  const enrollment = dataRecord(payload, "enrollment");
  const safeEnrollment = dataRecord(safePayload, "enrollment");
  if (!enrollment || !safeEnrollment || !["enrolled", "reissued"].includes(String(dataValue(enrollment, "status")))) return;
  const claimCode = dataString(enrollment, "claimCode");
  if (!claimCode || !isValidClaimCodeShape(claimCode) || !dataString(enrollment, "agentId") ||
      !dataString(enrollment, "enrollmentId")) return;
  restoreDataString(safeEnrollment, "claimCode", claimCode);
  const claimUrl = dataString(enrollment, "claimUrl");
  if (claimUrl && claimCodeFromUrl(claimUrl) === claimCode) restoreDataString(safeEnrollment, "claimUrl", claimUrl);
}

function restoreJoinContinuationCapability(raw: unknown, safe: unknown): void {
  const payload = dataRecord(raw);
  const safePayload = dataRecord(safe);
  if (!payload || !safePayload || dataValue(payload, "mode") !== "join" || dataValue(payload, "browserRequired") !== true) return;
  const nextAction = dataRecord(dataRecord(payload, "connectState"), "nextAction");
  const safeNextAction = dataRecord(dataRecord(safePayload, "connectState"), "nextAction");
  const instruction = dataString(nextAction, "instruction");
  if (!instruction || !safeNextAction) return;
  try {
    const url = new URL(instruction);
    const invitation = url.searchParams.get("invite") ?? "";
    if (!isValidJoinInvitationCodeShape(invitation) || !claimCodeFromUrl(instruction)) return;
    restoreDataString(safeNextAction, "instruction", instruction);
  } catch {
    // Noncanonical continuation text stays redacted.
  }
}

function restoreVerifiedApprovalInput(raw: unknown, safe: unknown): void {
  const rawEnvelope = dataRecord(raw);
  const safeEnvelope = dataRecord(safe);
  if (!rawEnvelope || !safeEnvelope) return;
  const rawApprovals = dataValue(rawEnvelope, "approvals");
  const safeApprovals = dataValue(safeEnvelope, "approvals");
  const pairs: Array<[unknown, unknown]> = Array.isArray(rawApprovals) && Array.isArray(safeApprovals)
    ? rawApprovals.map((approval, index) => [approval, safeApprovals[index]])
    : [[dataValue(rawEnvelope, "approval"), dataValue(safeEnvelope, "approval")]];
  for (const [rawApproval, safeApproval] of pairs) {
    const approval = dataRecord(rawApproval);
    const safeMetadata = dataRecord(safeApproval, "metadata");
    if (!approval || !safeMetadata) continue;
    const display = verifiedBoundInput(approval as unknown as ApprovalRequest, sha256);
    if (!display) {
      // Scrubbing may materialize an accessor; that must never turn an invalid record into a verified one.
      delete safeMetadata.boundInput;
      continue;
    }
    // Verification never exempts secret-shaped content in a path or any other field.
    const redacted = boundInputDisplay(String(approval.toolName), display);
    if (!redacted || Object.entries(display).some(([key, value]) => redacted[key] !== value)) {
      delete safeMetadata.boundInput;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(safeMetadata, "boundInput");
    if (descriptor && "value" in descriptor) Object.defineProperty(safeMetadata, "boundInput", { ...descriptor, value: display });
  }
}

/** Scrub every field, then restore only a successful route-authored issuance slot. */
export function scrubCliOutputPayload(payload: unknown, options: CliOutputScrubOptions = {}): unknown {
  const safePayload = redactAgentVisibleValue(payload);
  switch (options.issuedCapabilityRoute) {
    case "task-claim": restoreTaskClaimCapability(payload, safePayload); break;
    case "hub-token": restoreHubTokenCapability(payload, safePayload); break;
    case "connect": restoreConnectClaimCapability(payload, safePayload); break;
    case "join": restoreJoinContinuationCapability(payload, safePayload); break;
  }
  if (options.approvalHumanOutput) restoreVerifiedApprovalInput(payload, safePayload);
  return safePayload;
}

function recipeAuthoredValues(safePayload: unknown, route: RecipeOutputRoute | undefined): WeakSet<object> {
  const authoredRecipeValues = new WeakSet<object>();
  const addManifest = (manifest: Record<string, unknown> | undefined): void => {
    if (manifest?.version === "serai.recipe.v1" && Array.isArray(manifest.params) && Array.isArray(manifest.steps)) {
      authoredRecipeValues.add(manifest);
    }
  };
  if (route === "validate") addManifest(dataRecord(safePayload, "manifest"));
  if (route === "show" || route === "import" || route === "plan-run") {
    addManifest(dataRecord(dataRecord(safePayload, "version"), "manifest"));
  }
  if (route === "import" || route === "plan-run") {
    addManifest(dataRecord(dataRecord(safePayload, "recipe"), "manifest"));
  }
  if (route === "import") {
    addManifest(dataRecord(dataRecord(safePayload, "validation"), "manifest"));
    const snapshot = dataRecord(dataRecord(safePayload, "resourceVersion"), "snapshot");
    addManifest(dataRecord(dataRecord(snapshot, "recipe"), "manifest"));
    addManifest(dataRecord(dataRecord(snapshot, "version"), "manifest"));
  }
  if (route === "plan-run") {
    const manifest = dataRecord(dataRecord(safePayload, "version"), "manifest");
    const paramValues = dataRecord(dataRecord(safePayload, "plan"), "paramValues");
    if (manifest && authoredRecipeValues.has(manifest) && paramValues) authoredRecipeValues.add(paramValues);
  }
  return authoredRecipeValues;
}

export function stringifyScrubbedJsonPayload(payload: unknown, options: CliOutputScrubOptions = {}): string {
  const safePayload = scrubCliOutputPayload(payload, options);
  const authoredRecipeValues = recipeAuthoredValues(safePayload, options.recipeOutputRoute);
  return JSON.stringify(safePayload, function (_key, nested) {
    // A recipe's JSON defaults, step params and output contract are executable data, not
    // embedding diagnostics, as are the caller's plan-run param values. Preserve only the
    // selected route's exact subtrees after redaction and structural bounds; a version tag
    // elsewhere cannot opt out, and adjacent diagnostics still compact normally.
    if (nested && typeof nested === "object" && (authoredRecipeValues.has(nested) || authoredRecipeValues.has(this))) {
      authoredRecipeValues.add(nested);
      return nested;
    }
    if (Array.isArray(nested) && looksLikeEmbeddingVector(nested)) {
      return compactVector(nested);
    }
    return nested;
  });
}

// Stamp wireBytes/wireTokens onto a payload's diagnostics, measured against the ON-WIRE
// serialization (embeddings compacted) — not raw JSON.stringify, which overstated the size for any
// payload carrying BOTH a diagnostics object and an embedding/large-float array (the scrubber fires
// exactly when the diagnostics meant to measure wire cost would otherwise be wrong). The fixed-point
// loop absorbs the bytes of the wire fields themselves.
export function attachWireDiagnostics<T>(payload: T, options: CliOutputScrubOptions = {}): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if (!("diagnostics" in (payload as Record<string, unknown>))) return payload;
  let current = payload as Record<string, unknown>;
  for (let i = 0; i < 4; i += 1) {
    const text = stringifyScrubbedJsonPayload(current, options);
    const wire = { wireBytes: Buffer.byteLength(text), wireTokens: countTokens(text, "mixed") };
    current = {
      ...current,
      diagnostics: {
        ...((current as { diagnostics?: Record<string, unknown> }).diagnostics ?? {}),
        ...wire
      }
    };
  }
  return current as T;
}

export function serializeJsonPayload(payload: unknown, options: CliOutputScrubOptions = {}): string {
  const safePayload = scrubCliOutputPayload(payload, options);
  return stringifyScrubbedJsonPayload(attachWireDiagnostics(safePayload, options), options);
}

/**
 * A dispatch result is an "error envelope" when its top-level `error` field is set
 * (a string message, or a `{code,message}` object). The CLI encodes failures two ways:
 * THROWN (caught upstream → process.exitCode=1) and RETURNED `{error:...}` (e.g. an
 * unknown verb hitting the dispatch default, or a handler that returns an error object
 * instead of throwing). Without this check the returned form was printed at the success
 * choke point and the process exited 0, so a script/agent keying on the exit code read a
 * failure as success. Keys only on a truthy top-level `error` so normal payloads are never
 * misclassified.
 */
export function isErrorEnvelopePayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "error" in payload &&
    Boolean((payload as { error?: unknown }).error)
  );
}
