import { MEM0_WORKSPACE_SECRET_NAME, mem0CredentialRefWorkspace } from "../mem0.js";
import type { HubStore } from "../store.js";
import type { ExecutorEgressContainmentTelemetry } from "../tool-executors/egress-containment.js";
import type { McpConnection, UUID } from "../types.js";

// MCP connection plumbing, split out of extensions.ts (A-EXT-MCP-SPLIT): the host adapter
// registry (exactly one, here), connection scope/openability, and vault credential-ref resolution.
// Off the slim hook graph: extensions.ts must never import or re-export this module; the
// @serai/core barrel (index.ts) re-exports its public symbols instead.

/**
 * The four boolean behaviour hints an MCP server may attach to a `tools/list` entry.
 *
 * These are CLAIMS made by an untrusted server, not facts. The hub reads them in one direction
 * only: a hint may RAISE the scrutiny applied to a tool, never lower it. `readOnlyHint: true` is
 * therefore recorded but never acted on, and can never cancel a `destructiveHint: true` on the
 * same tool.
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpDiscoveredTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /**
   * Strictly parsed subset of the server's `annotations` block: only the four known keys, only
   * when the value is a real boolean. Absent when the server sent nothing usable.
   */
  annotations?: McpToolAnnotations;
}

export interface McpConnectionAdapterInput {
  connection: McpConnection;
  resolveCredential?: (credentialRef: string) => Promise<string>;
  timeoutMs?: number;
  /** Resolved plaintext values for this invocation only. Never persist or log. */
  egressTaints?: ReadonlySet<string>;
  /** Mutable, secret-free counters populated by the host adapter. */
  egressContainment?: ExecutorEgressContainmentTelemetry;
}

export interface McpConnectionAdapter {
  listTools(input: McpConnectionAdapterInput): Promise<{ tools: McpDiscoveredTool[] }>;
  callTool(input: McpConnectionAdapterInput & {
    toolName: string;
    arguments: Record<string, unknown>;
  }): Promise<unknown>;
}

let registeredMcpConnectionAdapter: McpConnectionAdapter | undefined;

/**
 * Host adapter seam for governed MCP execution. The CLI installs its SDK-backed adapter at
 * startup; core-only and MCP-server hosts keep their existing executor behavior until they
 * explicitly install one. Passing undefined resets the seam (primarily useful for tests).
 */
export function registerMcpConnectionAdapter(adapter: McpConnectionAdapter | undefined): McpConnectionAdapter | undefined {
  const previous = registeredMcpConnectionAdapter;
  registeredMcpConnectionAdapter = adapter;
  return previous;
}

export function currentMcpConnectionAdapter(): McpConnectionAdapter | undefined {
  return registeredMcpConnectionAdapter;
}

export function mcpConnectionInScope(
  connection: McpConnection,
  input: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (connection.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return connection.scope === "global" && !connection.projectId;
  return connection.scope === "global" || connection.projectId === input.projectId;
}

/**
 * Map a Serai-owned vault ref onto the workspace-secret name that backs it.
 *
 * Two ref shapes are hub-owned custody:
 *   - `vault://workspace-secret/NAME` — the canonical shape.
 *   - `vault://mem0/<workspaceId>/<actorId>` — the LEGACY mem0 shape minted by
 *     `buildMem0CredentialRef` before the key moved into the hub's own secret store. The mem0
 *     host resolver (`resolveMem0CredentialOnStore`) already reads that shape store-first, but
 *     this generic MCP resolver did not, so every governed `hub_invoke_tool` against a mem0 MCP
 *     connection died with "Configure the host vault resolver" while the hub was holding the key
 *     the whole time. The workspace segment must match the connection's workspace so a ref can
 *     never address another workspace's secret.
 */
function secretNameFromMcpCredentialRef(
  credentialRef: string,
  connection: Pick<McpConnection, "workspaceId">
): string | undefined {
  const workspaceSecret = credentialRef.match(/^vault:\/\/workspace-secret\/([A-Z][A-Z0-9_]{0,127})$/);
  if (workspaceSecret) return workspaceSecret[1];
  if (mem0CredentialRefWorkspace(credentialRef) === connection.workspaceId) return MEM0_WORKSPACE_SECRET_NAME;
  return undefined;
}

/**
 * Whether a connection row can be opened at all. Every transport needs an endpoint descriptor
 * (stdio the JSON command descriptor, http/sse the URL), so a row without one is half-registered
 * and can never serve a call.
 */
export function mcpConnectionIsOpenable(connection: Pick<McpConnection, "endpoint">): boolean {
  return Boolean(connection.endpoint?.trim());
}

/**
 * Why a credential reference did not resolve. `pending` is a `vault://pending/` ref that was never
 * provisioned; `invalid-binding` is a mem0 ref naming another workspace (refused, never handed to
 * a machine-global resolver); `unresolved` is a valid ref no custody source could answer. Callers
 * branch on `kind`; the message text stays as before for existing readers.
 */
export type McpCredentialRefFailureKind = "pending" | "invalid-binding" | "unresolved";

export class McpCredentialRefError extends Error {
  readonly name = "McpCredentialRefError";
  constructor(readonly kind: McpCredentialRefFailureKind, message: string) {
    super(message);
  }
}

/** Resolve a supported MCP vault ref at the last possible moment, never returning it in metadata. */
export async function resolveMcpCredentialRef(input: {
  store?: HubStore;
  connection: Pick<McpConnection, "workspaceId" | "projectId">;
  credentialRef: string;
  resolveCredential?: (credentialRef: string) => Promise<string>;
}): Promise<string> {
  const ref = input.credentialRef;
  if (ref.startsWith("vault://pending/")) {
    throw new McpCredentialRefError("pending", `Unable to resolve MCP credential ref ${ref}: the vault entry is still pending.`);
  }
  const name = secretNameFromMcpCredentialRef(ref, input.connection);
  const mem0WorkspaceId = mem0CredentialRefWorkspace(ref);
  const mem0NamespaceRef = ref === "vault://mem0" || ref.startsWith("vault://mem0/");
  const invalidMem0Boundary = mem0NamespaceRef &&
    ref !== "vault://mem0/default" &&
    mem0WorkspaceId !== input.connection.workspaceId;
  const attempted: string[] = [];
  // Hub custody first, host resolver second. Previously a hub-shaped ref whose secret was simply
  // not stored yet threw out of the store branch and NEVER reached the host resolver, so a host
  // that could have resolved it was silently skipped.
  if (input.store && name) {
    attempted.push(`workspace secret ${name}`);
    try {
      const { getWorkspaceSecretOnStore } = await import("../secrets.js");
      const stored = getWorkspaceSecretOnStore(input.store, {
        workspaceId: input.connection.workspaceId,
        projectId: input.connection.projectId,
        name
      }).value;
      if (typeof stored === "string" && stored.length > 0) return stored;
    } catch {
      // Fall through to the host resolver; the secret may live outside the hub store.
    }
  }
  // A foreign or malformed mem0 ref is not an opaque host-vault namespace: it is an invalid
  // workspace binding. Do not hand it to a machine-global fallback that cannot authenticate the
  // connection scope. The legacy `vault://mem0/default` ref remains host-owned.
  if (input.resolveCredential && !invalidMem0Boundary) {
    attempted.push("host vault resolver");
    try {
      const resolved = await input.resolveCredential(ref);
      if (typeof resolved === "string" && resolved.length > 0) return resolved;
    } catch {
      // Fall through to the actionable aggregate error below.
    }
  }
  const tried = attempted.length > 0 ? ` Tried: ${attempted.join(", ")}.` : " No credential source was available.";
  throw new McpCredentialRefError(
    invalidMem0Boundary ? "invalid-binding" : "unresolved",
    `Unable to resolve MCP credential ref ${ref}.${tried}` +
    ` Store the secret in this workspace (vault://workspace-secret/${name ?? "NAME"}) or configure a host vault resolver.`
  );
}
