import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "../access.js";
import { redactSecretsForEmbedding } from "../encryption.js";
import { GraphMutationAccessError, GraphMutationValidationError } from "./errors.js";
import { normalizeSessionIntent } from "../session-intent.js";
import type { InMemoryHubStore } from "../store.js";
import type {
  GraphMutationInput,
  ToolCallReceipt,
  UUID,
  VersionedResourceKind,
  WarRoomEventType
} from "../types.js";

export interface DispatchOutcome {
  receipt: ToolCallReceipt;
  applied: boolean;
  decisionReason?: string;
  resourceKind: VersionedResourceKind;
  resourceId: UUID;
  resourceName: string;
  snapshot: Record<string, unknown>;
  changeSummary?: string;
  eventType: WarRoomEventType;
  eventTitle: string;
  eventSafePayload?: Record<string, unknown>;
}

export type GraphMutationScope = Pick<GraphMutationInput, "workspaceId" | "projectId" | "actorId"> & {
  dataset: ReturnType<InMemoryHubStore["snapshot"]>;
};

export type GraphMutationHandler = (
  store: InMemoryHubStore,
  input: GraphMutationInput,
  scope: GraphMutationScope
) => DispatchOutcome;

export function param<T = unknown>(input: GraphMutationInput, key: string): T | undefined {
  return input.params?.[key] as T | undefined;
}

// Identity and scope are authoritative from the envelope, NEVER from caller-supplied
// params. A client (e.g. the web mutations route, which forwards body.params verbatim)
// must not be able to smuggle params.actorId/workspaceId/projectId (or a fake dataset)
// into a store call to act as another principal — that would be an authz/privilege-
// escalation bypass of the very gate this envelope exists to enforce. Strip them so the
// canonical scope below always wins regardless of object-spread order.
// allowOversizedBundle is a caller's trust decision about a passive import boundary,
// never a request parameter that can buy the skill-body-budget escape.
const ENVELOPE_RESERVED_PARAMS = ["dataset", "workspaceId", "projectId", "actorId", "allowOversizedBundle"] as const;

export function safeParams(input: GraphMutationInput): Record<string, unknown> {
  const params: Record<string, unknown> = { ...(input.params ?? {}) };
  for (const key of ENVELOPE_RESERVED_PARAMS) delete params[key];
  return params;
}

type DynamicStoreMethod = "installExtension" | "bindExtensionToolToProject" | "activateSessionExtension" |
  "advanceWorkspaceSetupStep" | "revokeAgentRegistration";

// Params remain dynamic at the route boundary; the store method owns validation.
// This assertion supplies its existing input type after removing untrusted scope.
export function storeInput<M extends DynamicStoreMethod>(
  scope: Partial<GraphMutationScope>,
  input: GraphMutationInput
): Parameters<InMemoryHubStore[M]>[0] {
  return { ...scope, ...safeParams(input) } as Parameters<InMemoryHubStore[M]>[0];
}

export function decisionGatedOutcome(input: GraphMutationInput, options: {
  result: { receipt: ToolCallReceipt; decision: string; reason: string };
  resource: { id: UUID } | undefined;
  kind: VersionedResourceKind;
  name: string;
  snapshot: Record<string, unknown>;
  title: string;
}): DispatchOutcome {
  const { result, resource, kind, name, snapshot, title } = options;
  return {
    receipt: result.receipt,
    applied: result.decision === "allow" && Boolean(resource),
    decisionReason: result.decision === "allow" ? undefined : result.reason,
    resourceKind: kind,
    resourceId: resource?.id ?? input.target?.id ?? randomUUID(),
    resourceName: name,
    snapshot,
    eventType: "workflow_state_changed",
    eventTitle: title.trim()
  };
}

// The throwing seat gate is for intake only. Context-source denial deliberately
// records a blocked receipt and keeps its own explicit branch.
export function requireWriteSeat(store: InMemoryHubStore, input: GraphMutationInput): void {
  const access = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new GraphMutationAccessError(input.mutationType, access.role);
  }
}

// Hard upper bound for free-form task/run briefs, independent of the route's 64KB
// request-body cap. Preserve the full, newline-bearing redacted instructions;
// the intent normalizer produces only a short title and retrieval tokens.
const MAX_BRIEF_CHARS = 8000;

export function validatedRedactedBrief(raw: string, label: "Task" | "Run") {
  if (!raw.trim()) throw new GraphMutationValidationError("brief", [`${label} brief is required.`]);
  if (raw.length > MAX_BRIEF_CHARS) {
    throw new GraphMutationValidationError("brief", [`${label} brief exceeds ${MAX_BRIEF_CHARS} characters.`]);
  }
  const { text: redactedBrief } = redactSecretsForEmbedding(raw);
  const intent = normalizeSessionIntent({ value: raw, source: "argument" });
  return { redactedBrief, intent };
}
