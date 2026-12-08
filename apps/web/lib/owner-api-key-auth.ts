import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  AgentEnrollmentError,
  createDemoDataset,
  createHubToken,
  createReceipt,
  generateOwnerApiKey,
  getHubTokenSecret,
  hashOwnerApiKey,
  InMemoryHubStore,
  isOwnerApiKeyShape,
  listOwnerApiKeys,
  markOwnerApiKeyUsedOnStore,
  OWNER_API_KEY_PREFIX,
  previewOwnerApiKey,
  resolveOwnerApiKey,
  revokeOwnerApiKeyOnStore,
  sha256,
  type HubDataset,
  type OwnerApiKeyRecord,
  type Project,
  type ToolCallReceipt,
  type Workspace
} from "@serai/core";
import { NextResponse } from "next/server";
import { webFailureJson } from "./failure-response";
import { CLOSED_BETA_DENIAL, decideSignInAccess, readAccessConfig } from "./access-control";
import { detectDataSource } from "./data-source";
import { assertCoherentDataSource, DataSourceCoherenceError } from "./data-source-coherence";
import { isUuid, normalizeProjectReference, normalizeWorkspaceReference } from "./scope-resolver";
import { readBoundedJsonBody, requireJsonObjectBody } from "./http-bounds";
import { getVerifiedUserIdentity } from "./request-context";
import { logServerError } from "./server-log";

export const DEMO_OWNER_ID = "user_avenox";
const FALLBACK_WORKSPACE_ID = "00000000-0000-0000-0000-000000000000";
const OWNER_API_BACKEND_ERROR_MESSAGE = "Owner API key backend request failed.";
const OWNER_API_UNEXPECTED_ERROR_MESSAGE = "Owner API request failed.";
const OWNER_API_MAX_BODY_BYTES = 64 * 1024;

export async function readOwnerApiJsonBody(request: Request) {
  return requireJsonObjectBody(await readBoundedJsonBody(request, { maxBytes: OWNER_API_MAX_BODY_BYTES }));
}

type OwnerApiKeyRow = {
  id: string;
  owner_id: string;
  label: string;
  key_hash: string;
  key_preview: string;
  created_at: string;
  last_used_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
};

export type PublicOwnerApiKey = {
  id: string;
  label: string;
  keyPreview: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
};

export type OwnerApiScope = {
  source: "demo" | "supabase";
  workspaceId: string;
  projectId?: string;
  ownerId: string;
  workspace?: Workspace;
  project?: Project;
};

export type OwnerApiAuth =
  | {
      source: "demo";
      ownerId: string;
      key: OwnerApiKeyRecord;
      store: InMemoryHubStore;
    }
  | {
      source: "supabase";
      ownerId: string;
      key: OwnerApiKeyRecord;
      client: SupabaseClient;
      serviceClient: SupabaseClient;
    };

export class OwnerApiKeyAuthError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "OwnerApiKeyAuthError";
  }
}

function ownerApiBackendError(status: number, operation: string, error: unknown): OwnerApiKeyAuthError {
  logServerError(`[owner-api-key-auth] ${operation}`, error);
  return new OwnerApiKeyAuthError(status, OWNER_API_BACKEND_ERROR_MESSAGE);
}

let demoOwnerApiStore = new InMemoryHubStore(createDemoDataset());

export function resetOwnerApiKeyDemoStoreForTesting(): void {
  demoOwnerApiStore = new InMemoryHubStore(createDemoDataset());
}

export function getOwnerApiKeyDemoStore(): InMemoryHubStore {
  return demoOwnerApiStore;
}

export function publicOwnerApiKey(key: OwnerApiKeyRecord): PublicOwnerApiKey {
  return {
    id: key.id,
    label: key.label,
    keyPreview: key.keyPreview,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt
  };
}

export function ownerApiKeyRecordFromRow(row: OwnerApiKeyRow): OwnerApiKeyRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    label: row.label,
    keyHash: row.key_hash,
    keyPreview: row.key_preview,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined
  };
}

export function listDemoOwnerApiKeys(ownerId = DEMO_OWNER_ID): PublicOwnerApiKey[] {
  return listOwnerApiKeys(demoOwnerApiStore.snapshot(), ownerId).map(publicOwnerApiKey);
}

export function createDemoOwnerApiKey(input: { label: string; expiresAt?: string }): {
  key: PublicOwnerApiKey;
  rawKey: string;
} {
  const rawKey = generateOwnerApiKey();
  const keyHash = hashOwnerApiKey(rawKey);
  if (demoOwnerApiStore.snapshot().ownerApiKeys.some((existing) => existing.keyHash === keyHash)) {
    throw new OwnerApiKeyAuthError(409, "Owner API key already exists.");
  }
  const now = new Date().toISOString();
  const record: OwnerApiKeyRecord = {
    id: randomUUID(),
    ownerId: DEMO_OWNER_ID,
    label: input.label.trim(),
    keyHash,
    keyPreview: previewOwnerApiKey(rawKey),
    createdAt: now,
    expiresAt: input.expiresAt
  };
  if (!record.label) throw new OwnerApiKeyAuthError(400, "Owner API key label is required.");
  demoOwnerApiStore.appendOwnerApiKey(record);
  return { key: publicOwnerApiKey(record), rawKey };
}

export function revokeDemoOwnerApiKey(keyId: string, ownerId = DEMO_OWNER_ID): PublicOwnerApiKey {
  // Same answer as the hosted revoke for a key this owner does not have. Core's own refusal names
  // the id it was given, and an untyped error is answered with fixed text by ownerApiErrorResponse.
  if (!demoOwnerApiStore.snapshot().ownerApiKeys.some((key) => key.id === keyId && key.ownerId === ownerId)) {
    throw new OwnerApiKeyAuthError(404, "Owner API key not found.");
  }
  return publicOwnerApiKey(revokeOwnerApiKeyOnStore(demoOwnerApiStore, { ownerId, keyId }));
}

function serviceRoleClient(url: string): SupabaseClient {
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) {
    throw new OwnerApiKeyAuthError(503, "Owner API key backend is not configured.");
  }
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function authClient(url: string, token: string): SupabaseClient {
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!anonKey) {
    throw new OwnerApiKeyAuthError(503, "Owner API key auth bridge is not configured.");
  }
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } }
  });
}

function bearerKey(request: Request): string | undefined {
  const value = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return match?.[1]?.trim();
}

async function firstWorkspaceIdForOwner(client: SupabaseClient, ownerId: string): Promise<string> {
  const member = await client
    .from("workspace_members")
    .select("workspace_id, created_at")
    .eq("user_id", ownerId)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (member.error) throw ownerApiBackendError(503, "owner workspace membership lookup failed", member.error);
  const memberWorkspaceId = (member.data as { workspace_id?: string } | null)?.workspace_id;
  if (memberWorkspaceId) return memberWorkspaceId;

  const owned = await client
    .from("workspaces")
    .select("id")
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (owned.error) throw ownerApiBackendError(503, "owner workspace fallback lookup failed", owned.error);
  return ((owned.data as { id?: string } | null)?.id ?? FALLBACK_WORKSPACE_ID);
}

/**
 * Pre-launch gate for the SESSION-authenticated owner-key surface (`/api/profile/api-keys`).
 * That route authorizes with getVerifiedUserId rather than authorizeWebViewer (it is
 * user-scoped, not workspace-scoped), so it does not inherit the wall's gate.
 *
 * Scoped to ISSUANCE on purpose. Minting a credential is provisioning and closes with the
 * product, the same way createWorkspace does; listing and revoking never close, because a
 * launch flag must not be able to trap a live credential in an unrevokable state.
 */
export async function assertOwnerKeyIssuanceOpen(client: SupabaseClient): Promise<void> {
  const access = readAccessConfig();
  if (access.mode === "open") return;
  const identity = await getVerifiedUserIdentity(client);
  const decision = decideSignInAccess({
    mode: access.mode,
    email: identity?.email,
    allowlist: access.allowlist
  });
  if (decision.action === "deny") {
    throw new OwnerApiKeyAuthError(403, CLOSED_BETA_DENIAL);
  }
}

/**
 * Pre-launch gate for the owner-API bearer surface.
 *
 * This path does NOT go through authorizeWebViewer — it resolves an owner straight off the PAT
 * hash and mints its own short-lived hub token — so the gate that covers every session-backed
 * `/api/*` route does not cover it. Without this check a PAT issued before the flag flipped
 * would keep the full owner API open to a non-allowlisted human while the product is closed.
 *
 * The owning human's email lives in `auth.users`, which only the service-role client can read,
 * so this costs one admin lookup — and only while closed. Any failure to resolve an email
 * (missing admin API, backend error, deleted user) denies rather than falls open.
 */
async function assertOwnerApiAccessOpen(serviceClient: SupabaseClient, ownerId: string): Promise<void> {
  const access = readAccessConfig();
  if (access.mode === "open") return;

  let email: string | undefined;
  try {
    const result = await serviceClient.auth.admin.getUserById(ownerId);
    email = result.error ? undefined : (result.data.user?.email ?? undefined);
  } catch (error) {
    logServerError("[owner-api-key-auth] owner identity lookup failed", error);
    email = undefined;
  }

  const decision = decideSignInAccess({ mode: access.mode, email, allowlist: access.allowlist });
  if (decision.action === "deny") {
    throw new OwnerApiKeyAuthError(403, CLOSED_BETA_DENIAL);
  }
}

export async function requireOwnerApiKey(request: Request): Promise<OwnerApiAuth> {
  const rawKey = bearerKey(request);
  if (!rawKey || !isOwnerApiKeyShape(rawKey)) {
    throw new OwnerApiKeyAuthError(401, `Authorization must use Bearer ${OWNER_API_KEY_PREFIX}...`);
  }

  // Split-brain guard (R04) routed through the one choke point; map the typed coherence error
  // onto the owner-API 503 the route layer already expects.
  let source;
  try {
    source = assertCoherentDataSource(detectDataSource(), { context: "requireOwnerApiKey" });
  } catch (err) {
    if (err instanceof DataSourceCoherenceError) {
      throw new OwnerApiKeyAuthError(err.status, err.safeMessage);
    }
    throw err;
  }
  if (source.kind === "demo") {
    try {
      const resolved = resolveOwnerApiKey(demoOwnerApiStore.snapshot(), rawKey);
      const key = markOwnerApiKeyUsedOnStore(demoOwnerApiStore, resolved.key.id);
      return { source: "demo", ownerId: resolved.ownerId, key, store: demoOwnerApiStore };
    } catch (error) {
      throw new OwnerApiKeyAuthError(401, error instanceof Error ? error.message : "Owner API key is invalid.");
    }
  }

  const serviceClient = serviceRoleClient(source.url);
  const keyHash = hashOwnerApiKey(rawKey);
  const result = await serviceClient
    .from("owner_api_keys")
    .select("id, owner_id, label, key_hash, key_preview, created_at, last_used_at, expires_at, revoked_at")
    .eq("key_hash", keyHash)
    .maybeSingle();
  if (result.error) throw ownerApiBackendError(503, "owner key lookup failed", result.error);
  if (!result.data) throw new OwnerApiKeyAuthError(401, "Owner API key is invalid.");

  const record = ownerApiKeyRecordFromRow(result.data as OwnerApiKeyRow);
  if (record.revokedAt) throw new OwnerApiKeyAuthError(401, "Owner API key has been revoked.");
  if (record.expiresAt) {
    const expiresAt = Date.parse(record.expiresAt);
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
      throw new OwnerApiKeyAuthError(401, "Owner API key has expired.");
    }
  }

  // Gate before the usage stamp and before any token is minted: a closed deployment must not
  // hand a non-allowlisted owner a working hub token, and a denied attempt should not read as a
  // successful use of the key.
  await assertOwnerApiAccessOpen(serviceClient, record.ownerId);

  // Everything that can still fail runs BEFORE the usage stamp, for the same reason the gate above
  // does: last_used_at is operator-visible (the profile key list surfaces it), so stamping a request
  // that then ends in a 503 would report activity for a call that never got a working client.
  const tokenWorkspaceId = await firstWorkspaceIdForOwner(serviceClient, record.ownerId);
  const secret = process.env.SUPABASE_JWT_SECRET ?? getHubTokenSecret();
  if (!secret) throw new OwnerApiKeyAuthError(503, "Owner API key JWT bridge is not configured.");
  const { token } = createHubToken({
    secret,
    userId: record.ownerId,
    workspaceId: tokenWorkspaceId,
    expiresInSeconds: 900
  });
  // authClient() validates the anon key and can throw 503 too, so it is built before the stamp.
  const client = authClient(source.url, token);

  const now = new Date().toISOString();
  const used = await serviceClient.from("owner_api_keys").update({ last_used_at: now }).eq("id", record.id);
  if (used.error) throw ownerApiBackendError(503, "owner key usage update failed", used.error);
  return {
    source: "supabase",
    ownerId: record.ownerId,
    key: { ...record, lastUsedAt: now },
    client,
    serviceClient
  };
}

function workspaceMatches(workspace: Workspace, reference: string): boolean {
  const normalized = normalizeWorkspaceReference(reference);
  return workspace.id === reference || workspace.id === normalized || workspace.slug === normalized;
}

function projectMatches(project: Project, reference: string): boolean {
  const normalized = normalizeProjectReference(reference);
  return project.id === reference || project.id === normalized || project.slug === normalized;
}

function firstDemoWorkspace(dataset: HubDataset, ownerId: string): Workspace | undefined {
  return (
    dataset.workspaces.find((workspace) => workspace.ownerId === ownerId) ??
    dataset.members
      .filter((member) => member.userId === ownerId && member.status === "active")
      .map((member) => dataset.workspaces.find((workspace) => workspace.id === member.workspaceId))
      .find((workspace): workspace is Workspace => Boolean(workspace))
  );
}

function canReadDemoWorkspace(dataset: HubDataset, ownerId: string, workspaceId: string): boolean {
  return (
    dataset.workspaces.some((workspace) => workspace.id === workspaceId && workspace.ownerId === ownerId) ||
    dataset.members.some(
      (member) => member.workspaceId === workspaceId && member.userId === ownerId && member.status === "active"
    )
  );
}

export async function resolveOwnerApiScope(
  auth: OwnerApiAuth,
  input: { workspaceId?: string; projectId?: string | null } = {}
): Promise<OwnerApiScope> {
  if (auth.source === "demo") {
    const dataset = auth.store.snapshot();
    const workspace = input.workspaceId
      ? dataset.workspaces.find((candidate) => workspaceMatches(candidate, input.workspaceId!))
      : firstDemoWorkspace(dataset, auth.ownerId);
    if (!workspace) throw new OwnerApiKeyAuthError(404, "Workspace not found.");
    if (!canReadDemoWorkspace(dataset, auth.ownerId, workspace.id)) {
      throw new OwnerApiKeyAuthError(404, "Workspace not found.");
    }

    let project: Project | undefined;
    if (input.projectId !== null) {
      project = input.projectId
        ? dataset.projects.find((candidate) => candidate.workspaceId === workspace.id && projectMatches(candidate, input.projectId!))
        : dataset.projects.find((candidate) => candidate.workspaceId === workspace.id);
      if (input.projectId && !project) throw new OwnerApiKeyAuthError(404, "Project not found.");
    }
    return {
      source: "demo",
      workspaceId: workspace.id,
      projectId: project?.id,
      ownerId: auth.ownerId,
      workspace,
      project
    };
  }

  const workspaceRef = normalizeWorkspaceReference(input.workspaceId);
  let workspace: Workspace | undefined;
  if (workspaceRef) {
    const selected = await auth.client
      .from("workspaces")
      .select("id, owner_id, slug, name, created_at")
      .eq(isUuid(workspaceRef) ? "id" : "slug", workspaceRef)
      .limit(1)
      .maybeSingle();
    if (selected.error) throw ownerApiBackendError(403, "workspace scope lookup failed", selected.error);
    const row = selected.data as { id: string; owner_id: string; slug: string; name: string; created_at: string } | null;
    if (row) {
      workspace = { id: row.id, ownerId: row.owner_id, slug: row.slug, name: row.name, createdAt: row.created_at };
    }
  } else {
    const first = await auth.client
      .from("workspace_members")
      .select("workspace_id, created_at")
      .eq("user_id", auth.ownerId)
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (first.error) throw ownerApiBackendError(403, "default workspace membership lookup failed", first.error);
    const firstWorkspaceId = (first.data as { workspace_id?: string } | null)?.workspace_id;
    if (firstWorkspaceId) {
      const selected = await auth.client
        .from("workspaces")
        .select("id, owner_id, slug, name, created_at")
        .eq("id", firstWorkspaceId)
        .maybeSingle();
      if (selected.error) throw ownerApiBackendError(403, "default workspace lookup failed", selected.error);
      const row = selected.data as { id: string; owner_id: string; slug: string; name: string; created_at: string } | null;
      if (row) {
        workspace = { id: row.id, ownerId: row.owner_id, slug: row.slug, name: row.name, createdAt: row.created_at };
      }
    }
  }
  if (!workspace) throw new OwnerApiKeyAuthError(404, "Workspace not found.");

  let project: Project | undefined;
  if (input.projectId !== null) {
    const projectRef = normalizeProjectReference(input.projectId);
    const query = auth.client
      .from("projects")
      .select("id, workspace_id, owner_id, slug, name, created_at")
      .eq("workspace_id", workspace.id)
      .order("created_at", { ascending: true })
      .limit(1);
    const selected = projectRef ? query.eq(isUuid(projectRef) ? "id" : "slug", projectRef).maybeSingle() : query.maybeSingle();
    const result = await selected;
    if (result.error) throw ownerApiBackendError(403, "project scope lookup failed", result.error);
    const row = result.data as { id: string; workspace_id: string; owner_id: string; slug: string; name: string; created_at: string } | null;
    if (row) {
      project = {
        id: row.id,
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        slug: row.slug,
        name: row.name,
        createdAt: row.created_at
      };
    }
    if (projectRef && !project) throw new OwnerApiKeyAuthError(404, "Project not found.");
  }

  return {
    source: "supabase",
    workspaceId: workspace.id,
    projectId: project?.id,
    ownerId: auth.ownerId,
    workspace,
    project
  };
}

export async function recordOwnerApiKeyReceipt(
  auth: OwnerApiAuth,
  scope: OwnerApiScope,
  input: { toolName: string; request: Record<string, unknown>; output: unknown }
): Promise<ToolCallReceipt | unknown> {
  if (auth.source === "demo") {
    const actor =
      auth.store.snapshot().actors.find((candidate) => candidate.workspaceId === scope.workspaceId && candidate.ownerId === auth.ownerId) ??
      auth.store.snapshot().actors.find((candidate) => candidate.id === "agent_codex");
    return auth.store.appendReceipt(
      createReceipt({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: actor?.id ?? "agent_codex",
        toolName: input.toolName,
        riskLevel: "write",
        status: "executed",
        outputHash: sha256(input.output),
        input: input.request,
        completedAt: new Date().toISOString(),
        metadata: {
          source: "owner-api-key",
          ownerApiKeyId: auth.key.id,
          ownerId: auth.ownerId
        }
      })
    );
  }

  const result = await auth.client.rpc("insert_owner_api_key_receipt", {
    target_workspace_id: scope.workspaceId,
    target_project_id: scope.projectId ?? null,
    target_owner_id: auth.ownerId,
    target_key_id: auth.key.id,
    target_tool_name: input.toolName,
    target_input: input.request,
    target_output: input.output
  });
  if (result.error) throw ownerApiBackendError(400, "owner receipt insert failed", result.error);
  return result.data;
}

/**
 * The one mapping from a value an owner API handler caught to its response. Only a typed refusal
 * (`OwnerApiKeyAuthError`) speaks to the caller: its message was written for them and its status is
 * the one the thrower chose. Anything else (a TypeError, a driver error, a thrown string) is a
 * failure this API did not word, so the caller gets fixed text and the detail goes to the redacting
 * server log. A handler that wants its own 4xx wording throws the typed refusal.
 *
 * Core's `AgentEnrollmentError` is the one other typed refusal: the demo-backed enroll, claim and
 * revoke paths raise it, every message it carries is a fixed sentence written for the claimer, and
 * it has always answered 400 here.
 */
export function ownerApiErrorResponse(error: unknown): NextResponse {
  if (error instanceof OwnerApiKeyAuthError) {
    return webFailureJson(error.message, error.status, {
      cause: error,
      ...(error.status === 401 ? { recovery: "Supply a valid owner API Bearer key, then repeat the request." } : {})
    });
  }
  if (error instanceof AgentEnrollmentError) {
    return webFailureJson(error.message, 400, {
      cause: error,
      ...(error.code === "not_authorized"
        ? { recovery: "Ask a workspace owner to review your access to this enrollment." }
        : error.code === "invalid_or_used_claim_code" || error.code === "claim_code_expired"
          ? { recovery: "Request a fresh claim code from the agent, then repeat the claim with that code." }
          : {})
    });
  }
  try {
    logServerError("[owner-api-key-auth] unexpected owner API error", error);
  } catch {
    // A value whose own accessors throw must not turn the fixed answer into an unhandled failure.
    logServerError("[owner-api-key-auth] unexpected owner API error", "unreadable error value");
  }
  return webFailureJson(OWNER_API_UNEXPECTED_ERROR_MESSAGE, 400, { code: "INTERNAL_ERROR" });
}
