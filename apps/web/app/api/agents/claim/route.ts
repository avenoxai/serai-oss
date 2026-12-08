import {
  hashClaimCode,
  hashJoinInvitationCode,
  hashSecret,
  isValidClaimCodeShape,
  isValidJoinInvitationCodeShape,
  type ClaimedJoinInvitation,
  type JoinInvitationClaimResponse,
  type JoinInvitationTypeProbe
} from "@serai/core";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { authorizeWebSession, WebAuthError } from "../../../../lib/actor-auth";
import { getDbClient } from "../../../../lib/db";
import { claimRpcErrorMessage } from "../../../../lib/agent-claim-error";
import {
  anonymousClaimClientKey,
  anonymousClaimProbeAllowed,
  claimAttemptAllowed,
  verificationLookupAllowed
} from "../../../../lib/claim-rate-limiter";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { getVerifiedUser } from "../../../../lib/request-context";
import { bodyScopeTypeError } from "../../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

const AGENT_CLAIM_BODY_MAX_BYTES = 16 * 1024;

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function humanAccessDenial(
  db: Awaited<ReturnType<typeof getDbClient>>
): Promise<NextResponse | undefined> {
  try {
    await authorizeWebSession(db);
    return undefined;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json(
        { error: error.message, code: error.status === 403 ? "access_closed" : "unauthorized" },
        { status: error.status }
      );
    }
    throw error;
  }
}

function invitationClaimClient(): SupabaseClient | undefined {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) return undefined;
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

type InvitationClaimRow = {
  outcome?: string;
  invitation?: unknown;
  invitation_id?: string;
  agent_id?: string;
  target_workspace_id?: string;
  target_project_id?: string;
  seat_role?: string;
  position_id?: string;
  surface?: string;
  rehomed_counts?: Record<string, number>;
};

type InvitationRow = {
  id: string;
  workspace_id: string;
  project_id?: string | null;
  seat_role: ClaimedJoinInvitation["seatRole"];
  position_id?: string | null;
  surface?: string | null;
  status: "pending" | "claimed" | "expired" | "revoked";
  expires_at: string;
  created_by_actor_id: string;
  claimed_by_actor_id?: string | null;
  claimed_at?: string | null;
  invite_email?: string | null;
};

type EnrollmentAuthRow = {
  id: string;
  agent_id: string;
  status: string;
  claim_code_hash?: string | null;
};

const INVITATION_CLAIM_ERRORS: Record<string, { status: number; code: string; error: string }> = {
  not_found: { status: 404, code: "invitation_invalid_code", error: "Join invitation not found." },
  expired: { status: 410, code: "invitation_expired", error: "This join invitation has expired." },
  revoked: { status: 410, code: "invitation_revoked", error: "This join invitation has been revoked." },
  already_claimed: { status: 409, code: "invitation_claimed", error: "This join invitation has already been claimed." },
  email_mismatch: { status: 403, code: "email_mismatch", error: "This join invitation is addressed to a different verified email." },
  invalid_agent_claim_code: { status: 400, code: "agent_claim_invalid", error: "Agent claim code is invalid or already used." },
  agent_claim_expired: { status: 410, code: "agent_claim_expired", error: "Agent claim code has expired." },
  invalid_scope: { status: 400, code: "invitation_invalid_scope", error: "Join invitation scope is invalid." }
};

const INVITATION_SELECT = [
  "id",
  "workspace_id",
  "project_id",
  "seat_role",
  "position_id",
  "surface",
  "status",
  "expires_at",
  "created_by_actor_id",
  "claimed_by_actor_id",
  "claimed_at",
  "invite_email"
].join(",");

function firstRpcRow(value: unknown): InvitationClaimRow | undefined {
  return (Array.isArray(value) ? value[0] : value) as InvitationClaimRow | undefined;
}

function rateLimited(): NextResponse {
  return NextResponse.json({ error: "Too many claim attempts. Try again later.", code: "rate_limited" }, { status: 429 });
}

function bearerToken(request: Request): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1]?.trim() || undefined;
}

async function findInvitation(
  client: SupabaseClient,
  codeHash: string
): Promise<{ row?: InvitationRow; failed?: true }> {
  const result = await client
    .from("join_invitations")
    .select(INVITATION_SELECT)
    .eq("code_hash", codeHash)
    .maybeSingle();
  if (result.error) {
    logServerError("Join invitation lookup failed", result.error);
    return { failed: true };
  }
  return { row: result.data as unknown as InvitationRow | undefined };
}

async function authenticateEnrollmentToken(
  client: SupabaseClient,
  token: string
): Promise<{ row?: EnrollmentAuthRow; failed?: true }> {
  const result = await client
    .from("agent_enrollments")
    .select("id, agent_id, status, claim_code_hash")
    .eq("token_hash", hashSecret(token))
    .maybeSingle();
  if (result.error) {
    logServerError("Agent enrollment authentication failed", result.error);
    return { failed: true };
  }
  return { row: result.data as EnrollmentAuthRow | undefined };
}

async function claimedAgentScope(
  client: SupabaseClient,
  agentId: string
): Promise<{ workspaceId?: string; projectId?: string; failed?: true }> {
  const result = await client
    .from("agent_identities")
    .select("workspace_id, project_id")
    .eq("id", agentId)
    .maybeSingle();
  if (result.error) {
    logServerError("Claimed agent scope lookup failed", result.error);
    return { failed: true };
  }
  const row = result.data as unknown as { workspace_id?: unknown; project_id?: unknown } | null;
  return {
    workspaceId: optionalString(row?.workspace_id),
    projectId: optionalString(row?.project_id)
  };
}

function claimedInvitation(row: InvitationRow, actorId: string): ClaimedJoinInvitation {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id ?? undefined,
    seatRole: row.seat_role,
    positionId: row.position_id ?? undefined,
    surface: row.surface ?? undefined,
    status: "claimed",
    expiresAt: row.expires_at,
    createdByActorId: row.created_by_actor_id,
    claimedByActorId: row.claimed_by_actor_id ?? actorId,
    claimedAt: row.claimed_at ?? undefined
  };
}

function claimResponse(
  row: InvitationRow,
  rpc: InvitationClaimRow,
  ownedBy: JoinInvitationClaimResponse["ownedBy"]
): JoinInvitationClaimResponse | undefined {
  const actorId = optionalString(rpc.agent_id) ?? optionalString(row.claimed_by_actor_id);
  const workspaceId = optionalString(rpc.target_workspace_id) ?? optionalString(row.workspace_id);
  const projectId = optionalString(rpc.target_project_id) ?? optionalString(row.project_id);
  if (!actorId || !workspaceId || !projectId) return undefined;
  return {
    invitation: claimedInvitation(row, actorId),
    workspaceId,
    projectId,
    actorId,
    ownedBy
  };
}

function mappedInvitationError(outcome: string | undefined): NextResponse {
  const mapped = INVITATION_CLAIM_ERRORS[outcome ?? "not_found"] ?? INVITATION_CLAIM_ERRORS.invalid_scope!;
  return NextResponse.json({ error: mapped.error, code: mapped.code }, { status: mapped.status });
}

async function workspaceName(client: SupabaseClient, workspaceId: string): Promise<string | undefined> {
  const result = await client.from("workspaces").select("name").eq("id", workspaceId).maybeSingle();
  if (result.error) {
    logServerError("Join invitation workspace lookup failed", result.error);
    return undefined;
  }
  return optionalString((result.data as { name?: unknown } | null)?.name);
}

// Cheap unauthenticated invitation-type probe. The public shape deliberately
// carries only a boolean and workspace display name; invited emails never cross
// this boundary. An authenticated bearer may also resume a browser-completed
// email claim, but only when the token resolves to the actor that claimed it.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const invitationCode = optionalString(url.searchParams.get("invitationCode") ?? url.searchParams.get("invite"));
  if (!invitationCode || !isValidJoinInvitationCodeShape(invitationCode)) {
    return NextResponse.json({ error: "Enter a valid join invitation code.", code: "invitation_invalid_code" }, { status: 400 });
  }
  const clientKey = anonymousClaimClientKey(request.headers);
  const token = bearerToken(request);
  const serviceClient = invitationClaimClient();
  // A token-bearing probe (the `hub join` resume check) is charged to the verified-principal budget
  // only once its token verifies; an unverified token is charged as anonymous. The verifying lookup
  // itself draws on a separate per-address budget so it is never unmetered.
  let verifiedEnrollment: EnrollmentAuthRow | undefined;
  if (token) {
    if (!verificationLookupAllowed(clientKey)) return rateLimited();
    if (!serviceClient) {
      return NextResponse.json({ error: "Join invitation backend is not configured.", code: "backend_unavailable" }, { status: 503 });
    }
    const enrollment = await authenticateEnrollmentToken(serviceClient, token);
    if (enrollment.failed) {
      // A failed lookup is transient backend trouble, not a bad invitation: 503 tells `hub join`
      // to retry instead of reporting the invitation as invalid (review R2-5).
      return NextResponse.json({ error: "Could not authenticate this agent enrollment.", code: "enrollment_auth_failed" }, { status: 503 });
    }
    verifiedEnrollment = enrollment.row ?? undefined;
  }
  const admitted = verifiedEnrollment
    ? claimAttemptAllowed(verifiedEnrollment.id)
    : anonymousClaimProbeAllowed(clientKey);
  if (!admitted) return rateLimited();
  if (!serviceClient) {
    return NextResponse.json({ error: "Join invitation backend is not configured.", code: "backend_unavailable" }, { status: 503 });
  }
  const invitationResult = await findInvitation(serviceClient, hashJoinInvitationCode(invitationCode));
  if (invitationResult.failed) {
    return NextResponse.json({ error: "Could not inspect this join invitation.", code: "invitation_lookup_failed" }, { status: 400 });
  }
  const invitation = invitationResult.row;
  if (!invitation) return mappedInvitationError("not_found");

  if (token && invitation.status === "claimed") {
    if (!verifiedEnrollment || verifiedEnrollment.status !== "claimed" || verifiedEnrollment.agent_id !== invitation.claimed_by_actor_id) {
      return NextResponse.json({ error: "This agent token does not own the claimed invitation.", code: "invitation_forbidden" }, { status: 403 });
    }
    const scope = await claimedAgentScope(serviceClient, verifiedEnrollment.agent_id);
    if (scope.failed) {
      return NextResponse.json({ error: "Could not load this agent's claimed scope.", code: "invitation_lookup_failed" }, { status: 400 });
    }
    const response = claimResponse(invitation, {
      agent_id: verifiedEnrollment.agent_id,
      target_workspace_id: scope.workspaceId ?? invitation.workspace_id,
      target_project_id: scope.projectId ?? invitation.project_id ?? undefined
    }, invitation.invite_email ? "invitee" : "inviter");
    if (!response) return mappedInvitationError("invalid_scope");
    return NextResponse.json(response);
  }

  const name = await workspaceName(serviceClient, invitation.workspace_id);
  if (!name) {
    return NextResponse.json({ error: "Could not inspect this join invitation.", code: "invitation_lookup_failed" }, { status: 400 });
  }
  const probe: JoinInvitationTypeProbe = {
    inviteEmailPresent: invitation.invite_email != null,
    workspaceName: name
  };
  return NextResponse.json(probe);
}

async function accessibleWorkspaceCandidates(client: SupabaseClient): Promise<
  { candidates?: Array<{ workspaceId: string; name: string }>; error?: true }
> {
  const result = await client
    .from("workspaces")
    .select("id, name, created_at")
    .order("created_at", { ascending: true })
    .limit(25);
  if (result.error) {
    logServerError("Agent claim workspace candidate lookup failed", result.error);
    return { error: true };
  }
  return {
    candidates: (result.data ?? []).map((row) => ({
      workspaceId: String(row.id),
      name: String(row.name)
    }))
  };
}

// Claim is explicit by construction. A normal browser claim requires workspaceId; a
// JoinInvitation supplies its own immutable workspace/project scope and is consumed in the
// same database transaction as the agent-first enrollment claim.
export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: AGENT_CLAIM_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    claimCode?: unknown;
    invitationCode?: unknown;
    surface?: unknown;
    workspaceId?: unknown;
    projectId?: unknown;
  };
  const claimCode = optionalString(body.claimCode) ?? "";
  const invitationCode = optionalString(body.invitationCode);
  if (!claimCode || !isValidClaimCodeShape(claimCode)) {
    return NextResponse.json({ error: "Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67).", code: "agent_claim_invalid" }, { status: 400 });
  }
  if (invitationCode && !isValidJoinInvitationCodeShape(invitationCode)) {
    return NextResponse.json({ error: "Enter a valid join invitation code.", code: "invitation_invalid_code" }, { status: 400 });
  }

  const db = await getDbClient();
  if (db.kind === "demo") {
    return NextResponse.json({ error: "Agent claim backend is not configured." }, { status: 503 });
  }

  if (invitationCode) {
    const serviceClient = invitationClaimClient();
    if (!serviceClient) {
      return NextResponse.json({ error: "Join invitation backend is not configured." }, { status: 503 });
    }
    // Review F2/R2-2/R2-3 (gpfw2-0926): meter every caller BEFORE the service-role invitation
    // lookup, which otherwise ran unbudgeted for anyone who could produce a shape-valid code.
    // - Verifying the caller (the bearer lookup below, or the Supabase auth call a session cookie
    //   triggers) is paid from the per-network verification budget first, so forged credentials
    //   cannot buy unmetered verification calls.
    // - A verified session is then charged to its user; a caller with neither a bearer nor a
    //   session is charged as anonymous. A bearer caller is verified after the lookup and charged
    //   to its enrollment there.
    const clientKey = anonymousClaimClientKey(request.headers);
    const token = bearerToken(request);
    if (!verificationLookupAllowed(clientKey)) return rateLimited();
    let sessionUser: Awaited<ReturnType<typeof getVerifiedUser>> | undefined;
    if (!token) {
      sessionUser = await getVerifiedUser(db.client) ?? undefined;
      const admitted = sessionUser ? claimAttemptAllowed(sessionUser.id) : anonymousClaimProbeAllowed(clientKey);
      if (!admitted) return rateLimited();
    }
    const invitationHash = hashJoinInvitationCode(invitationCode);
    const invitationResult = await findInvitation(serviceClient, invitationHash);
    if (invitationResult.failed) {
      return NextResponse.json({ error: "Could not inspect this join invitation.", code: "invitation_lookup_failed" }, { status: 400 });
    }
    const invitation = invitationResult.row;
    if (!invitation) return mappedInvitationError("not_found");

    let mutation: Awaited<ReturnType<SupabaseClient["rpc"]>>;
    let ownedBy: JoinInvitationClaimResponse["ownedBy"];
    if (invitation.invite_email == null) {
      if (!token) {
        return NextResponse.json({ error: "Agent enrollment token required.", code: "enrollment_token_required" }, { status: 401 });
      }
      const enrollment = await authenticateEnrollmentToken(serviceClient, token);
      if (enrollment.failed) {
        return NextResponse.json({ error: "Could not authenticate this agent enrollment.", code: "enrollment_auth_failed" }, { status: 400 });
      }
      if (
        !enrollment.row
        || enrollment.row.status !== "pending"
        || enrollment.row.claim_code_hash !== hashClaimCode(claimCode)
      ) {
        return NextResponse.json({ error: "Agent claim code does not match this enrollment.", code: "agent_claim_invalid" }, { status: 403 });
      }
      if (!claimAttemptAllowed(enrollment.row.id)) {
        return NextResponse.json({ error: "Too many claim attempts. Try again later.", code: "rate_limited" }, { status: 429 });
      }
      mutation = await serviceClient.rpc("claim_agent_with_invitation", {
        p_agent_claim_code_hash: hashClaimCode(claimCode),
        p_invitation_code_hash: invitationHash,
        p_claimant_user_id: null,
        p_claimant_email: null
      });
      ownedBy = "inviter";
    } else {
      // Resolved up front when no bearer was sent; a bearer caller's session is read only here.
      const verifiedUser = token ? await getVerifiedUser(db.client) ?? undefined : sessionUser;
      if (!verifiedUser) {
        // Already metered before the lookup (the anonymous budget, or the verification budget).
        return NextResponse.json({
          error: "This invitation must be claimed in a signed-in browser.",
          code: "invitation_requires_browser"
        }, { status: 401 });
      }
      const accessDenial = await humanAccessDenial(db);
      if (accessDenial) return accessDenial;
      // A session without a bearer was charged to its user before the lookup; only a bearer
      // caller's session, first resolved here, is charged here. No attempt pays twice.
      if (token && !claimAttemptAllowed(verifiedUser.id)) {
        return NextResponse.json({ error: "Too many claim attempts. Try again later.", code: "rate_limited" }, { status: 429 });
      }
      mutation = await serviceClient.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(claimCode),
        p_invitation_code_hash: invitationHash,
        p_claimant_user_id: verifiedUser.id,
        p_claimant_email: verifiedUser.email?.trim().toLowerCase() ?? null
      });
      ownedBy = "invitee";
    }

    if (mutation.error) {
      logServerError("Join invitation agent claim failed", mutation.error);
      return NextResponse.json({ error: "Could not claim this agent right now.", code: "invitation_claim_failed" }, { status: 400 });
    }
    const rpc = firstRpcRow(mutation.data);
    if (rpc?.outcome !== "claimed") return mappedInvitationError(rpc?.outcome);

    const refreshed = await findInvitation(serviceClient, invitationHash);
    if (refreshed.failed || !refreshed.row || refreshed.row.status !== "claimed") {
      return NextResponse.json({ error: "Could not load the claimed invitation.", code: "invitation_lookup_failed" }, { status: 500 });
    }
    const response = claimResponse(refreshed.row, rpc, ownedBy);
    if (!response) return mappedInvitationError("invalid_scope");
    return NextResponse.json(response);
  }

  const clientKey = anonymousClaimClientKey(request.headers);
  if (!verificationLookupAllowed(clientKey)) return rateLimited();
  const verifiedUser = await getVerifiedUser(db.client) ?? undefined;
  if (!verifiedUser) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const accessDenial = await humanAccessDenial(db);
  if (accessDenial) return accessDenial;
  const targetWorkspaceId = optionalString(body.workspaceId);
  if (!targetWorkspaceId) {
    const candidateResult = await accessibleWorkspaceCandidates(db.client);
    if (candidateResult.error) {
      return NextResponse.json({ error: "Could not list candidate workspaces for this claim." }, { status: 400 });
    }
    return NextResponse.json({
      error: "workspaceId is required when invitationCode is not supplied.",
      code: "workspace_required",
      candidates: candidateResult.candidates ?? []
    }, { status: 400 });
  }
  // A non-string projectId is refused, not read as absent: absent claims into the workspace default.
  const scopeError = bodyScopeTypeError(body);
  if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });

  if (!claimAttemptAllowed(verifiedUser.id)) {
    return NextResponse.json({ error: "Too many claim attempts. Try again later." }, { status: 429 });
  }
  const targetProjectId = optionalString(body.projectId);
  const mutation = await db.client.rpc("claim_agent", {
    p_claim_code_hash: hashClaimCode(claimCode),
    p_target_workspace_id: targetWorkspaceId,
    p_target_project_id: targetProjectId ?? null
  });
  if (mutation.error) {
    return NextResponse.json({ error: claimRpcErrorMessage(mutation.error) }, { status: 400 });
  }

  const row = (Array.isArray(mutation.data) ? mutation.data[0] : mutation.data) as
    | {
      agent_id?: string;
      target_workspace_id?: string;
      rehomed?: Record<string, number>;
      rehomed_counts?: Record<string, number>;
    }
    | undefined;
  return NextResponse.json({
    data: {
      claimed: true,
      source: "supabase",
      agentId: row?.agent_id,
      workspaceId: row?.target_workspace_id ?? targetWorkspaceId,
      rehomed: row?.rehomed_counts ?? row?.rehomed ?? {}
    }
  });
}
