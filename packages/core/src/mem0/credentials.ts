import { randomUUID } from "node:crypto";
import { isResourceInScope } from "../context/scope.js";
import { createReceipt, sha256 } from "../receipt.js";
import type {
  AgentSurface,
  HubActor,
  HubDataset,
  MemoryProviderConnection,
  MemoryRecord,
  ResourceScope,
  ToolCallReceipt,
  UUID
} from "../types.js";

// class P (protocol invariant) — hub-tuning-v1.md
export const mem0AppId = "serai";
export const MEM0_WORKSPACE_SECRET_NAME = "SERAI_MEM0_API_KEY";

export interface Mem0BootstrapIdentity {
  mem0UserId?: string;
  mem0AgentId?: string;
  mem0AppId?: string;
}

export interface Mem0BootstrapResult {
  command: string;
  connection: MemoryProviderConnection;
  receipt: ToolCallReceipt;
  /**
   * True when a mem0 connection already existed for this (actor, provider, scope)
   * and bootstrap was an idempotent no-op — `connection` is the pre-existing row,
   * no new connection was minted. Callers MUST skip any duplicate insert/persist
   * when this is set (the unique index memory_provider_connections_actor_provider_idx
   * would otherwise reject the second write). Absent/false on a first-time bootstrap.
   */
  alreadyBootstrapped?: boolean;
  /**
   * True when a pre-existing placeholder connection (no captured credential) was UPGRADED in
   * place on this call because a key was supplied — `connection` reuses the existing id, so the
   * store must REPLACE the existing row (not push a duplicate, not skip as already-bootstrapped).
   */
  upgraded?: boolean;
  /** Existing connection was updated in place (identity metadata and/or credentialRef). */
  reconfigured?: boolean;
  parsedKey: {
    found: boolean;
    keyPreview?: string;
    credentialRef?: string;
    note: string;
  };
}

// Shared internally by bootstrap and offload; omitted from the legacy public barrel.
export function scopeFields(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inExactScope(resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (projectId) return resource.scope === "project" && resource.projectId === projectId;
  return resource.scope === "global" && !resource.projectId;
}

export function findActor(dataset: HubDataset, workspaceId: UUID, actorId?: UUID, surface?: AgentSurface): HubActor | undefined {
  if (actorId) {
    return dataset.actors.find((actor) => actor.workspaceId === workspaceId && actor.id === actorId);
  }
  if (surface) {
    return dataset.actors.find((actor) => actor.workspaceId === workspaceId && actor.surface === surface);
  }
  return undefined;
}

export function metadataString(metadata: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = metadata?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function mem0TemporalMetadata(metadata: Record<string, unknown> | undefined): Pick<MemoryRecord, "validAt" | "validUntil" | "invalidAt"> {
  const validity: Pick<MemoryRecord, "validAt" | "validUntil" | "invalidAt"> = {};
  for (const [key, alias] of [["validAt", "valid_at"], ["validUntil", "valid_until"], ["invalidAt", "invalid_at"]] as const) {
    const value = metadataString(metadata, key, alias);
    // Legacy provider rows have no timestamp schema. Invalid values mean no bound, as on
    // native reads; valid bounds must survive conversion instead of renewing stale facts.
    if (value && Number.isFinite(Date.parse(value))) validity[key] = value;
  }
  return validity;
}

export function sanitizeMem0AgentCaller(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return normalized || "agent";
}

export function buildMem0AgentInitCommand(agentCaller: string): string {
  return `mem0 init --agent --agent-caller ${sanitizeMem0AgentCaller(agentCaller)} --json`;
}

export function buildMem0OwnerClaimCommand(emailPlaceholder = "<owner-email>"): string {
  return `mem0 init --email ${emailPlaceholder}`;
}

export function buildMem0ExistingAccountInitCommand(userIdPlaceholder = "<mem0-user-id>"): string {
  return `mem0 init --api-key <existing-mem0-api-key> --user-id ${userIdPlaceholder}`;
}

export function buildMem0CredentialRef(workspaceId: UUID, actorId: UUID): string {
  return `vault://mem0/${workspaceId}/${actorId}`;
}

export function buildMem0WorkspaceSecretCredentialRef(): string {
  return `vault://workspace-secret/${MEM0_WORKSPACE_SECRET_NAME}`;
}

/**
 * Workspace segment of a FULL-FORM legacy mem0 credential ref (`vault://mem0/<workspaceId>/<actorId>`),
 * or undefined when the ref is any other shape.
 *
 * Hub custody for such a ref is only ever the naming workspace's own secret, so every resolver that
 * turns this ref into plaintext compares this against the scope it is resolving for. Keeping the
 * shape in one place is deliberate: the MCP resolver and the mem0 host resolver previously
 * disagreed about which refs count as hub custody.
 */
export function mem0CredentialRefWorkspace(credentialRef: string): string | undefined {
  return credentialRef.match(/^vault:\/\/mem0\/([^/]+)\/([^/]+)$/)?.[1];
}

export function redactMem0ApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "missing";
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}...`;
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

function walkUnknownForKey(value: unknown): string | undefined {
  if (typeof value === "string") {
    const direct = value.match(/(?:mem0|m0|sk)[A-Za-z0-9_\-.]{12,}/);
    return direct?.[0];
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = walkUnknownForKey(item);
      if (found) return found;
    }
    return undefined;
  }

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const preferredKeys = ["api_key", "apiKey", "MEM0_API_KEY", "key", "token"];
    for (const key of preferredKeys) {
      if (typeof record[key] === "string") return String(record[key]);
    }
    for (const item of Object.values(record)) {
      const found = walkUnknownForKey(item);
      if (found) return found;
    }
  }

  return undefined;
}

export function extractMem0ApiKey(rawOutput: string): string | undefined {
  const trimmed = rawOutput.trim();
  if (!trimmed) return undefined;

  try {
    return walkUnknownForKey(JSON.parse(trimmed));
  } catch {
    return walkUnknownForKey(trimmed);
  }
}

export function resolveMem0Connection(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId: UUID | undefined,
  actorId?: UUID
): MemoryProviderConnection | undefined {
  const connections = dataset.memoryProviderConnections.filter(
    (connection) => connection.provider === "mem0" && isResourceInScope(connection, workspaceId, projectId) && (!actorId || connection.actorId === actorId)
  );

  return connections.find((connection) => connection.scope === "project") ?? connections[0];
}

function resolveExactMem0Connection(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId: UUID | undefined,
  actorId: UUID
): MemoryProviderConnection | undefined {
  return dataset.memoryProviderConnections.find(
    (connection) =>
      connection.provider === "mem0" &&
      connection.actorId === actorId &&
      inExactScope(connection, workspaceId, projectId)
  );
}

// Preserve the original scope-read order before evaluating each branch's receipt payload.
function bootstrapReceiptFields(
  scope: { workspaceId: UUID; projectId?: UUID; actorId: UUID }
): Pick<ToolCallReceipt, "workspaceId" | "projectId" | "actorId" | "toolName" | "riskLevel"> {
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: "hub_bootstrap_mem0_agent",
    riskLevel: "write"
  };
}

export function bootstrapMem0Agent(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  agentCaller?: string;
  rawOutput?: string;
  apiKey?: string;
  credentialRef?: string;
  ownerEmail?: string;
} & Mem0BootstrapIdentity): Mem0BootstrapResult {
  const identity: Mem0BootstrapIdentity = {
    mem0UserId: input.mem0UserId?.trim() || undefined,
    mem0AgentId: input.mem0AgentId?.trim() || undefined,
    mem0AppId: input.mem0AppId?.trim() || undefined
  };
  const actor = findActor(input.dataset, input.workspaceId, input.actorId, input.surface);
  const agentCaller = sanitizeMem0AgentCaller(input.agentCaller ?? actor?.surface ?? actor?.label ?? "agent");
  const bootstrapCommand = identity.mem0UserId ? buildMem0ExistingAccountInitCommand(identity.mem0UserId) : buildMem0AgentInitCommand(agentCaller);

  // B4: idempotent re-bootstrap. The unique index
  // memory_provider_connections_actor_provider_idx pins one connection per
  // (workspace, project, actor, provider); if one already exists for this scope,
  // re-running bootstrap is a no-op — return the existing connection instead of
  // minting a duplicate (which the store would push + upsert, tripping the index
  // and leaking a raw Postgres unique-constraint error to the agent).
  const apiKey = input.apiKey ?? (input.rawOutput ? extractMem0ApiKey(input.rawOutput) : undefined);
  const requestedCredentialRef = input.credentialRef?.trim() || undefined;
  if (requestedCredentialRef && !requestedCredentialRef.startsWith("vault://")) {
    throw new Error("mem0 credentialRef must use a vault:// reference.");
  }
  const existing = resolveExactMem0Connection(input.dataset, input.workspaceId, input.projectId, input.actorId);
  if (existing && existing.actorId === input.actorId) {
    // The two-step flow plans `mem0 init` first (placeholder: status "missing", no credentialRef),
    // then re-runs bootstrap with the key to capture credentials. A placeholder being handed a key
    // must UPGRADE in place — treating it as an idempotent no-op (the prior behavior) left the
    // connection permanently un-credentialed. Only short-circuit when there is nothing to capture:
    // the connection is already provisioned, OR no key was supplied this call.
    const desiredCredentialRef = requestedCredentialRef ?? existing.credentialRef ?? (apiKey ? buildMem0CredentialRef(input.workspaceId, input.actorId) : undefined);
    const desiredMetadata = {
      ...existing.metadata,
      ...(identity.mem0UserId ? { accountMode: "existing-account", mem0UserId: identity.mem0UserId } : {}),
      ...(identity.mem0AgentId ? { mem0AgentId: identity.mem0AgentId } : {}),
      ...(identity.mem0AppId ? { mem0AppId: identity.mem0AppId } : {})
    };
    const canCaptureCredentials = !existing.credentialRef && Boolean(desiredCredentialRef);
    const identityChanged = (
      (identity.mem0UserId !== undefined && metadataString(existing.metadata, "mem0UserId", "user_id") !== identity.mem0UserId) ||
      (identity.mem0AgentId !== undefined && metadataString(existing.metadata, "mem0AgentId", "agent_id") !== identity.mem0AgentId) ||
      (identity.mem0AppId !== undefined && metadataString(existing.metadata, "mem0AppId", "app_id") !== identity.mem0AppId)
    );
    const credentialRefChanged = Boolean(requestedCredentialRef && requestedCredentialRef !== existing.credentialRef);
    if (!canCaptureCredentials && !identityChanged && !credentialRefChanged) {
      const receipt = createReceipt({
        ...bootstrapReceiptFields(input),
        // Idempotent no-op: the connection already exists and is returned verbatim.
        // That is a completed action — "executed" — distinct from the first-time
        // path's "planned" (which still awaits the actual `mem0 init` run). "succeeded"
        // is not a valid receipt status (only blocked|failed|planned|executed).
        status: "executed",
        outputHash: sha256({
          provider: existing.provider,
          actorId: existing.actorId,
          status: existing.status,
          credentialRef: existing.credentialRef,
          keyPreview: existing.keyPreview,
          alreadyBootstrapped: true
        }),
        input: {
          command: bootstrapCommand,
          agentCaller,
          alreadyBootstrapped: true,
          existingConnectionId: existing.id
        }
      });
      return {
        command: bootstrapCommand,
        connection: existing,
        receipt,
        alreadyBootstrapped: true,
        parsedKey: {
          found: Boolean(existing.credentialRef),
          keyPreview: existing.keyPreview,
          credentialRef: existing.credentialRef,
          note: "mem0 already bootstrapped for this actor; returned the existing connection (idempotent no-op, no new key parsed)."
        }
      };
    }

    // Upgrade/reconfigure in place: reuse the existing id/scope/createdAt and never mint a
    // duplicate actor/provider row. Identity-only changes are intentionally supported so an old
    // `app_id=serai` connection can be reconciled to the active project scope without rotating a
    // credential.
    const upgradedAt = new Date().toISOString();
    const upgradedCredentialRef = desiredCredentialRef;
    const vaultStored = upgradedCredentialRef === buildMem0WorkspaceSecretCredentialRef();
    const upgraded: MemoryProviderConnection = {
      ...existing,
      credentialRef: upgradedCredentialRef,
      keyPreview: apiKey ? redactMem0ApiKey(apiKey) : existing.keyPreview,
      status: (identity.mem0UserId ?? metadataString(desiredMetadata, "mem0UserId", "user_id"))
        ? "owner-claimed"
        : upgradedCredentialRef
          ? "owner-claim-pending"
          : existing.status,
      updatedAt: upgradedAt,
      metadata: {
        ...desiredMetadata,
        rawKeyStored: vaultStored || existing.metadata?.rawKeyStored === true,
        rawKeyStorage: upgradedCredentialRef
          ? "stored behind credentialRef; never echo it to agents"
          : "not-yet-captured"
      }
    };
    const receipt = createReceipt({
      ...bootstrapReceiptFields(input),
      status: "planned",
      outputHash: sha256({
        provider: upgraded.provider,
        actorId: upgraded.actorId,
        status: upgraded.status,
        credentialRef: upgraded.credentialRef,
        keyPreview: upgraded.keyPreview,
        upgraded: canCaptureCredentials,
        reconfigured: identityChanged || credentialRefChanged
      }),
      input: {
        command: bootstrapCommand,
        agentCaller,
        upgraded: canCaptureCredentials,
        reconfigured: identityChanged || credentialRefChanged,
        existingConnectionId: existing.id,
        hasApiKey: Boolean(apiKey)
      }
    });
    return {
      command: bootstrapCommand,
      connection: upgraded,
      receipt,
      upgraded: canCaptureCredentials || undefined,
      reconfigured: identityChanged || credentialRefChanged || undefined,
      parsedKey: {
        found: Boolean(upgradedCredentialRef),
        keyPreview: upgraded.keyPreview,
        credentialRef: upgradedCredentialRef,
        note: vaultStored
          ? "mem0 credential is stored behind an encrypted workspace-secret reference."
          : apiKey
            ? "Raw mem0 API key parsed and must be stored only in the hub credential vault."
            : "mem0 connection identity was reconciled in place."
      }
    };
  }

  const credentialRef = requestedCredentialRef ?? (apiKey ? buildMem0CredentialRef(input.workspaceId, input.actorId) : undefined);
  const vaultStored = credentialRef === buildMem0WorkspaceSecretCredentialRef();
  const now = new Date().toISOString();
  const connection: MemoryProviderConnection = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scopeFields(input.projectId),
    provider: "mem0",
    actorId: input.actorId,
    ownerId: actor?.ownerId ?? "user_unknown",
    agentCaller,
    credentialRef,
    keyPreview: apiKey ? redactMem0ApiKey(apiKey) : undefined,
    status: credentialRef ? (identity.mem0UserId ? "owner-claimed" : "owner-claim-pending") : "missing",
    claimCommand: buildMem0OwnerClaimCommand(input.ownerEmail ?? "<owner-email>"),
    createdAt: now,
    updatedAt: now,
    metadata: {
      accountMode: identity.mem0UserId ? "existing-account" : "agent-generated",
      mem0UserId: identity.mem0UserId,
      mem0AgentId: identity.mem0AgentId ?? agentCaller,
      mem0AppId: identity.mem0AppId ?? mem0AppId,
      rawKeyStored: vaultStored,
      rawKeyStorage: credentialRef ? "stored behind credentialRef; never echo it to agents" : "not-yet-captured",
      source: identity.mem0UserId ? "mem0 existing-account connect" : "mem0 init --agent"
    }
  };
  const receipt = createReceipt({
    ...bootstrapReceiptFields(input),
    status: credentialRef ? "planned" : "blocked",
    outputHash: sha256({
      provider: connection.provider,
      actorId: connection.actorId,
      status: connection.status,
      credentialRef: connection.credentialRef,
      keyPreview: connection.keyPreview
    }),
    input: {
      command: bootstrapCommand,
      agentCaller,
      hasRawOutput: Boolean(input.rawOutput),
      hasApiKey: Boolean(apiKey),
      mem0UserIdPresent: Boolean(identity.mem0UserId),
      mem0AgentIdPresent: Boolean(identity.mem0AgentId),
      mem0AppIdPresent: Boolean(identity.mem0AppId)
    }
  });

  return {
    command: bootstrapCommand,
    connection,
    receipt,
    parsedKey: {
      found: Boolean(credentialRef),
      keyPreview: connection.keyPreview,
      credentialRef,
      note: vaultStored
        ? "mem0 credential is stored behind an encrypted workspace-secret reference."
        : apiKey
          ? "Raw mem0 API key parsed and must be stored only in the hub credential vault."
          : credentialRef
            ? "mem0 credential is referenced through the hub credential vault."
            : "No mem0 API key was parsed yet. Run the command and pass the output back to the hub bootstrap route."
    }
  };
}
