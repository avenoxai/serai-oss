// Agent-visible JSON response shaping for MCP tool results: redaction, issued-capability
// restore, owned JSON-schema slot restore, failure envelope and wire diagnostics.
// Moved verbatim out of server-context.ts (A-MCP-SERVER-CONTEXT-LEAVES); server-context
// re-exports jsonResponse / attachWireDiagnostics / McpJsonResponseOptions unchanged.
import {
  countTokens,
  hubFailureProjection,
  isHubErrorEnvelope,
  redactAgentVisibleJsonSchema,
  redactAgentVisibleValue,
  type HubFailureProjection
} from "@serai/core";
import {
  sanitizeUntrustedMcpPayload,
  transferLocalMcpFailureAuthority,
  withLocalMcpFailureProvenance,
  withMcpFailureEnvelope,
  type LocalMcpFailureProvenance
} from "./errors.js";

export function attachWireDiagnostics<T>(payload: T): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  let current = payload as Record<string, unknown>;
  for (let i = 0; i < 4; i += 1) {
    const text = JSON.stringify(current);
    const wire = { wireBytes: Buffer.byteLength(text), wireTokens: countTokens(text, "mixed") };
    if ("bundle" in current && typeof (current as { bundle?: unknown }).bundle === "object" && (current as { bundle?: unknown }).bundle !== null) {
      current = {
        ...current,
        bundle: {
          ...((current as { bundle: Record<string, unknown> }).bundle),
          diagnostics: {
            ...(((current as { bundle: { diagnostics?: Record<string, unknown> } }).bundle.diagnostics) ?? {}),
            ...wire
          }
        }
      };
    } else if ("frame" in current && typeof (current as { frame?: unknown }).frame === "object" && (current as { frame?: unknown }).frame !== null) {
      current = {
        ...current,
        frame: {
          ...((current as { frame: Record<string, unknown> }).frame),
          diagnostics: {
            ...(((current as { frame: { diagnostics?: Record<string, unknown> } }).frame.diagnostics) ?? {}),
            ...wire
          }
        }
      };
    } else if ("diagnostics" in current) {
      current = {
        ...current,
        diagnostics: {
          ...((current as { diagnostics?: Record<string, unknown> }).diagnostics ?? {}),
          ...wire
        }
      };
    } else {
      return payload;
    }
  }
  return current as T;
}


type OwnedJsonSchemaSlot = {
  path: string[];
  schema: unknown;
};

export type McpJsonResponseOptions = {
  /** Exact schema objects the server intentionally publishes in this response. */
  ownedJsonSchemas?: readonly object[];
  /** Handler-owned route that intentionally issues a usable capability. */
  issuedCapability?: "workflow-task-claim" | "hub-token";
};

function ownDataValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && descriptor.enumerable && "value" in descriptor ? descriptor.value : undefined;
}

function ownDataRecord(value: unknown, key?: string): Record<string, unknown> | undefined {
  const candidate = key === undefined ? value : ownDataValue(value, key);
  return candidate && typeof candidate === "object" && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : undefined;
}

function ownDataString(value: unknown, key: string): string | undefined {
  const candidate = ownDataValue(value, key);
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function restoreOwnDataString(safeParent: unknown, key: string, value: string | undefined): void {
  if (!value || !safeParent || typeof safeParent !== "object" || Array.isArray(safeParent)) return;
  const descriptor = Object.getOwnPropertyDescriptor(safeParent, key);
  if (!descriptor || !("value" in descriptor)) return;
  Object.defineProperty(safeParent, key, { ...descriptor, value });
}

function restoreMcpIssuedCapability(
  raw: unknown,
  safe: unknown,
  kind: McpJsonResponseOptions["issuedCapability"]
): void {
  const payload = ownDataRecord(raw);
  const safePayload = ownDataRecord(safe);
  if (!payload || !safePayload || !kind) return;

  if (kind === "hub-token") {
    const token = ownDataString(payload, "token");
    const authorizationHeader = ownDataString(payload, "authorizationHeader");
    const claims = ownDataRecord(payload, "claims");
    if (!token || token.split(".").length !== 3 || authorizationHeader !== `Bearer ${token}` ||
        !claims || !ownDataString(claims, "sub") || !ownDataString(claims, "workspace_id")) return;
    restoreOwnDataString(safePayload, "token", token);
    restoreOwnDataString(safePayload, "authorizationHeader", authorizationHeader);
    return;
  }

  const task = ownDataRecord(payload, "task");
  const safeTask = ownDataRecord(safePayload, "task");
  const receipt = ownDataRecord(payload, "receipt");
  const metadata = ownDataRecord(receipt, "metadata");
  const claimToken = ownDataString(task, "claimToken");
  if (ownDataValue(payload, "decision") !== "executed" || !task || !safeTask || !claimToken ||
      ownDataValue(task, "status") !== "running" || !ownDataString(task, "id") ||
      !ownDataString(task, "claimedByActorId") ||
      !Number.isFinite(Date.parse(ownDataString(task, "claimLeaseExpiresAt") ?? "")) ||
      !receipt || ownDataValue(receipt, "status") !== "executed" ||
      ownDataString(receipt, "toolName") !== "hub_invoke_tool" ||
      !metadata || ownDataValue(metadata, "finalizationStage") !== "final" ||
      ownDataValue(metadata, "executorOutcome") !== "executed" ||
      ownDataString(metadata, "targetToolName") !== "hub.claim_workflow_task" ||
      ownDataString(metadata, "targetProvider") !== "native") return;
  restoreOwnDataString(safeTask, "claimToken", claimToken);
}

function findOwnedJsonSchemaSlots(payload: unknown, ownedSchemas: readonly object[]): OwnedJsonSchemaSlot[] {
  if (ownedSchemas.length === 0 || !payload || typeof payload !== "object") return [];
  const owned = new Set<object>(ownedSchemas);
  const slots: OwnedJsonSchemaSlot[] = [];
  const ancestors = new WeakSet<object>();
  const visit = (value: unknown, path: string[]): void => {
    if (!value || typeof value !== "object" || ancestors.has(value)) return;
    if (owned.has(value)) {
      slots.push({ path, schema: redactAgentVisibleJsonSchema(value) });
      return;
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || typeof key !== "string" || !("value" in descriptor)) continue;
      visit(descriptor.value, [...path, key]);
    }
    ancestors.delete(value);
  };
  visit(payload, []);
  return slots;
}

function restoreOwnedJsonSchemaSlots<T>(payload: T, slots: readonly OwnedJsonSchemaSlot[]): T {
  let restored: unknown = payload;
  for (const slot of slots) {
    if (slot.path.length === 0) {
      restored = slot.schema;
      continue;
    }
    let parent: unknown = restored;
    for (const key of slot.path.slice(0, -1)) {
      if (!parent || typeof parent !== "object") {
        parent = undefined;
        break;
      }
      const descriptor = Object.getOwnPropertyDescriptor(parent, key);
      parent = descriptor && "value" in descriptor ? descriptor.value : undefined;
    }
    if (!parent || typeof parent !== "object") continue;
    const key = slot.path.at(-1)!;
    const descriptor = Object.getOwnPropertyDescriptor(parent, key);
    if (!descriptor || !("value" in descriptor)) continue;
    Object.defineProperty(parent, key, { ...descriptor, value: slot.schema });
  }
  return restored as T;
}

export function jsonResponse(
  payload: unknown,
  localProvenance?: LocalMcpFailureProvenance,
  options: McpJsonResponseOptions = {}
) {
  const rawPayload = payload;
  const ownedJsonSchemaSlots = findOwnedJsonSchemaSlots(payload, options.ownedJsonSchemas ?? []);
  payload = redactAgentVisibleValue(payload);
  transferLocalMcpFailureAuthority(rawPayload, payload);
  restoreMcpIssuedCapability(rawPayload, payload, options.issuedCapability);
  if (localProvenance) payload = withLocalMcpFailureProvenance(payload, localProvenance);
  const classifiedPayload = withMcpFailureEnvelope(payload);
  const failureAwarePayload = isHubErrorEnvelope(classifiedPayload)
    ? { ...classifiedPayload, ...hubFailureProjection(classifiedPayload) }
    : classifiedPayload;
  const payloadRecord = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined;
  const providerEnvelopeCandidate = payloadRecord?.ok === false;
  // Keep the two legacy discovery/degraded JSON bodies byte-compatible in text;
  // their additive typed contract rides in structuredContent, like public bare-text
  // thrown errors. Other returned failures gain siblings in both channels.
  const preserveLegacyText = !providerEnvelopeCandidate && (
    payloadRecord?.unbound === true ||
    payloadRecord?.error === "unknown_domain" ||
    payloadRecord?.error === "unknown_mode"
  );
  const safeFailureAwarePayload = redactAgentVisibleValue(failureAwarePayload);
  restoreMcpIssuedCapability(rawPayload, safeFailureAwarePayload, options.issuedCapability);
  const wirePayload = restoreOwnedJsonSchemaSlots(attachWireDiagnostics(
    preserveLegacyText ? sanitizeUntrustedMcpPayload(payload) : safeFailureAwarePayload
  ), ownedJsonSchemaSlots);
  const structuredPayload = restoreOwnedJsonSchemaSlots(
    attachWireDiagnostics(safeFailureAwarePayload),
    ownedJsonSchemaSlots
  );
  return {
    content: [{ type: "text" as const, text: JSON.stringify(wirePayload) }],
    ...(isHubErrorEnvelope(structuredPayload)
      // Returned failures need the same protocol flag as thrown tool errors. MCP
      // clients must not have to understand the hub's envelope to detect failure.
      // An approval wait is flagged too; its resume handle stays in the content.
      ? { structuredContent: structuredPayload as typeof structuredPayload & HubFailureProjection, isError: true as const }
      : {})
  };
}
