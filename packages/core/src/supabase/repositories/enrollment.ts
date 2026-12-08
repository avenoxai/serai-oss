// Agent enrollment/claim lifecycle over the service-role RPCs (enroll_agent, claim_agent,
// resolve/reissue/revoke) plus scope existence probing, extracted from supabase-store.ts.
import {
  agentSurfacesForActor,
  type AgentEnrollmentResult,
  type ClaimAgentInput,
  type ClaimAgentResult,
  type EnrollAgentInput,
  type ReissueClaimCodeInput,
  type ReissueClaimCodeResult,
  type ResolvedAgentEnrollment,
  type RevokeAgentEnrollmentInput
} from "../../agent-enrollment.js";
import type {
  AgentCapability,
  AgentEnrollment,
  AgentEnrollmentStatus,
  AgentSurface,
  Project,
  SeatRole,
  UUID,
  Workspace
} from "../../types.js";
import type { SupabaseStoreContext } from "../context.js";
import {
  isPointOperationUnavailableError,
  POINT_OPERATION_MESSAGES,
  type EnrollmentPointValue,
  type PointOpResult
} from "../../point-operations.js";
import { type DbRecord, getRowArray, getRowObject, mapAgentEnrollmentRow } from "../row-mappers.js";
import { retryReadUnavailable, retryTransientPoint, withSingleRetryOwner, type TransientPointRetryOptions } from "../../store/transient-retry.js";

export async function enrollAgent(ctx: SupabaseStoreContext, input: EnrollAgentInput): Promise<AgentEnrollmentResult> {
  await ctx.flush();
  ctx.recordStoreWrite("enroll_agent", "rpc");
  const { data, error } = await ctx.client.rpc("enroll_agent", {
    p_surface: input.surface,
    p_label: input.label,
    p_display_name: input.displayName,
    p_runtime_family: input.runtimeFamily ?? "generic-agent",
    p_connection_mode: input.connectionMode ?? "cli",
    p_token_hash: input.tokenHash,
    p_token_preview: input.tokenPreview,
    p_claim_code_hash: input.claimCodeHash,
    p_claim_code_preview: input.claimCodePreview,
    p_claim_ttl_minutes: input.claimTtlMinutes ?? 1440,
    p_metadata: input.metadata ?? {}
  });
  if (error) throw new Error(`enroll_agent failed: ${error.message}`);
  const row = (Array.isArray(data) ? data[0] : data) as DbRecord | undefined;
  if (!row) throw new Error("enroll_agent returned no row");
  const enrollment: AgentEnrollment = {
    id: String(row.enrollment_id),
    agentId: String(row.agent_id),
    provisionalWorkspaceId: String(row.provisional_workspace_id),
    tokenHash: input.tokenHash,
    tokenPreview: input.tokenPreview,
    claimCodeHash: input.claimCodeHash,
    claimCodePreview: input.claimCodePreview,
    status: "pending",
    claimExpiresAt: String(row.claim_expires_at),
    createdAt: input.now ?? new Date().toISOString(),
    metadata: input.metadata
  };
  return {
    enrollment,
    agentId: String(row.agent_id),
    provisionalWorkspaceId: String(row.provisional_workspace_id),
    provisionalProjectId: String(row.provisional_project_id),
    claimExpiresAt: String(row.claim_expires_at)
  };
}

async function resolvedAgentEnrollmentFromRow(
  ctx: SupabaseStoreContext,
  row: DbRecord
): Promise<ResolvedAgentEnrollment> {
  const agentId = String(row.agent_id);
  const workspaceId = String(row.workspace_id);
  const ownerId = String(row.owner_id);
  const surface = String(row.surface) as AgentSurface;
  // Capabilities are live authorization state. Never reuse the hydrated dataset here:
  // a long-lived MCP process may still cache workspace-global after an operator revokes
  // it. This point read is deliberately part of the pre-refresh authority resolver.
  const [actorRows, workspaceRows] = await Promise.all([
    ctx.selectRows("agent_identities", "metadata,capabilities", (query) =>
      query.eq("id", agentId).limit(1)
    ),
    ctx.selectRows("workspaces", "owner_id", (query) =>
      query.eq("id", workspaceId).limit(1)
    )
  ]);
  const actorRow = actorRows[0];
  const actorMetadata = actorRow ? getRowObject(actorRow, "metadata") : undefined;
  const actorCapabilities = actorRow ? getRowArray(actorRow, "capabilities") as AgentCapability[] : [];
  const workspaceOwnerId = workspaceRows[0]?.owner_id ? String(workspaceRows[0]!.owner_id) : undefined;
  let role: SeatRole | undefined = workspaceOwnerId === ownerId ? "owner" : undefined;
  if (!role) {
    const memberRows = await ctx.selectRows("workspace_members", "role", (query) =>
      query.eq("workspace_id", workspaceId).eq("user_id", ownerId).eq("status", "active").limit(1)
    );
    role = memberRows[0]?.role ? String(memberRows[0]!.role) as SeatRole : undefined;
  }
  return {
    enrollmentId: String(row.enrollment_id),
    agentId,
    workspaceId,
    projectId: row.project_id ? String(row.project_id) : undefined,
    ownerId,
    surface,
    surfaces: agentSurfacesForActor({ surface, metadata: actorMetadata }),
    capabilities: actorCapabilities,
    role,
    status: String(row.status) as AgentEnrollmentStatus,
    claimed: Boolean(row.claimed)
  };
}

export async function resolveAgentEnrollmentPoint(
  ctx: SupabaseStoreContext,
  tokenHash: string
): Promise<PointOpResult<EnrollmentPointValue>> {
  try {
    ctx.recordStoreRead("resolve_agent_enrollment", "rpc");
    const { data, error } = await ctx.client.rpc("resolve_agent_enrollment", { p_token_hash: tokenHash });
    if (error) throw new Error(`resolve_agent_enrollment failed: ${error.message}`);
    const row = (Array.isArray(data) ? data[0] : data) as DbRecord | undefined;
    if (!row) return { state: "absent" };
    return {
      state: "found",
      value: await resolvedAgentEnrollmentFromRow(ctx, row)
    };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return {
      state: "unavailable",
      retryable: true,
      failure: `${POINT_OPERATION_MESSAGES.enrollmentUnavailable} ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export async function resolveAgentEnrollment(
  ctx: SupabaseStoreContext,
  tokenHash: string,
  // Retry the keyed RPC through the transient class before declaring the token unresolvable.
  // A single `resolve_agent_enrollment` blip under fleet-load saturation must NOT surface as a
  // missing credential — it failed 8/9 consecutive fleet-run attempts (TimeoutError + fetch-
  // failed alternating) with no retry (backlog: "fleet run enrollment resolve has no transient
  // retry"; 0d07d103: `task-claim` failed on the same enrollment hydration timeout). An
  // authoritative `absent` (null) and a permanent throw are untouched; only `unavailable` retries.
  retryOptions: TransientPointRetryOptions = {}
): Promise<ResolvedAgentEnrollment | null> {
  const result = await retryTransientPoint(() => withSingleRetryOwner(() => resolveAgentEnrollmentPoint(ctx, tokenHash)), {
    shouldRetry: retryReadUnavailable,
    ...retryOptions,
    // Resolve is repeatable (including its last_used_at stamp); mutations above are not retried.
    attempts: Math.min(2, retryOptions.attempts ?? 2)
  });
  if (result.state === "found") return result.value ?? null;
  if (result.state === "absent") return null;
  throw new Error(result.failure ?? POINT_OPERATION_MESSAGES.enrollmentUnavailable);
}

export async function scopeExists(ctx: SupabaseStoreContext, input: { workspaceId: UUID | string; projectId?: UUID | string }): Promise<boolean> {
  try {
    await ctx.resolveScope(input.workspaceId as UUID, input.projectId as UUID | undefined);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^(Workspace|Project) not found for SupabaseHubStore: /.test(message)) return false;
    throw error;
  }
}

export async function claimAgent(ctx: SupabaseStoreContext, input: ClaimAgentInput): Promise<ClaimAgentResult> {
  await ctx.flush();
  ctx.recordStoreWrite("claim_agent", "rpc");
  const { data, error } = await ctx.client.rpc("claim_agent", {
    p_claim_code_hash: input.claimCodeHash,
    p_target_workspace_id: ctx.resolveAlias(input.targetWorkspaceId),
    p_caller_id: input.callerId,
    // Dogfood F3: explicit project choice; null preserves the SQL default
    // selection (slug "default", else oldest project in the workspace).
    p_target_project_id: input.targetProjectId ? ctx.resolveAlias(input.targetProjectId) : null
  });
  if (error) throw new Error(`claim_agent failed: ${error.message}`);
  const row = (Array.isArray(data) ? data[0] : data) as DbRecord | undefined;
  if (!row) throw new Error("claim_agent returned no row");
  return {
    agentId: String(row.agent_id),
    targetWorkspaceId: String(row.target_workspace_id),
    rehomed: (row.rehomed as Record<string, number> | null) ?? {}
  };
}

export async function reissueClaimCode(ctx: SupabaseStoreContext, input: ReissueClaimCodeInput): Promise<ReissueClaimCodeResult> {
  await ctx.flush();
  ctx.recordStoreWrite("reissue_claim_code", "rpc");
  const { data, error } = await ctx.client.rpc("reissue_claim_code", {
    p_token_hash: input.tokenHash,
    p_claim_code_hash: input.claimCodeHash,
    p_claim_code_preview: input.claimCodePreview,
    p_claim_ttl_minutes: input.claimTtlMinutes ?? 1440
  });
  if (error) throw new Error(`reissue_claim_code failed: ${error.message}`);
  const row = (Array.isArray(data) ? data[0] : data) as DbRecord | undefined;
  if (!row) throw new Error("reissue_claim_code returned no row");
  return {
    enrollmentId: String(row.enrollment_id),
    agentId: String(row.agent_id),
    status: String(row.status) as AgentEnrollmentStatus,
    claimExpiresAt: String(row.claim_expires_at)
  };
}

export async function listAgentEnrollments(ctx: SupabaseStoreContext, input: { workspaceId: UUID }): Promise<AgentEnrollment[]> {
  const scope = await ctx.resolveScope(input.workspaceId);
  const rows = await ctx.selectRows("agent_enrollments", "*", (query) =>
    query.eq("claimed_workspace_id", scope.workspaceId).order("claimed_at", { ascending: false })
  );
  return rows.map(mapAgentEnrollmentRow);
}

export async function revokeAgentEnrollment(ctx: SupabaseStoreContext, input: RevokeAgentEnrollmentInput): Promise<AgentEnrollment> {
  await ctx.flush();
  if (input.token) {
    const snapshotRows = await ctx.selectRows("agent_enrollments", "*", (query) => query.eq("id", input.enrollmentId));
    const snapshot = snapshotRows[0];
    ctx.recordStoreWrite("revoke_agent_enrollment_by_token", "rpc");
    const { data, error } = await ctx.client.rpc("revoke_agent_enrollment_by_token", {
      p_token: input.token
    });
    if (error) throw new Error(`revoke_agent_enrollment_by_token failed: ${error.message}`);
    const rows = await ctx.selectRows("agent_enrollments", "*", (query) => query.eq("id", input.enrollmentId));
    const row = rows[0];
    if (row) return mapAgentEnrollmentRow(row);
    // A pre-claim revoke deletes the provisional pen, whose cascade (workspaces →
    // agent_identities → agent_enrollments) erases the durable row itself; the RPC
    // reports the terminal state it committed before the erasure.
    const rpcRow = (Array.isArray(data) ? data[0] : data) as DbRecord | undefined;
    if (!rpcRow || !snapshot) throw new Error("enrollment not found after revoke");
    return {
      ...mapAgentEnrollmentRow(snapshot),
      status: String(rpcRow.status) as AgentEnrollmentStatus,
      provisionalWorkspaceId: undefined,
      claimCodeHash: undefined,
      claimCodePreview: undefined,
      revokedAt: new Date().toISOString()
    };
  }
  if (input.tokenHash) {
    throw new Error("revoke_agent_enrollment_by_token requires the plaintext durable agent token, not only its stored hash.");
  }
  ctx.recordStoreWrite("revoke_agent_enrollment", "rpc");
  const { error } = await ctx.client.rpc("revoke_agent_enrollment", {
    p_enrollment_id: input.enrollmentId,
    p_caller_id: input.callerId ?? null
  });
  if (error) throw new Error(`revoke_agent_enrollment failed: ${error.message}`);
  const rows = await ctx.selectRows("agent_enrollments", "*", (query) => query.eq("id", input.enrollmentId));
  const row = rows[0];
  if (!row) throw new Error("enrollment not found after revoke");
  return mapAgentEnrollmentRow(row);
}
