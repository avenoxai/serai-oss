import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isoInstantToEpochMs, type AgentRegistration } from "@serai/core";
import {
  OwnerApiKeyAuthError,
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { isUuid } from "@/lib/scope-refs";
import { logServerError } from "@/lib/server-log";
import { bodyScopeTypeError } from "@/lib/workspace-api-services";

export const dynamic = "force-dynamic";

// Same rule as the canonical bindAgentToSeat path (packages/core/src/crew.ts): an expiry is a strict,
// zoned, calendar-possible ISO-8601 instant or it is absent (undefined / null), and it must be later
// than the binding time. The empty string is not "no expiry", and Date.parse is not a validator: it
// reads phrases, zone-less values as local time, and relocates impossible dates. A registration
// whose expiry is not after its binding time would be expired the moment it existed.
function optionalIso(value: unknown, bindingTimeMs: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const epochMs = isoInstantToEpochMs(value);
  if (epochMs === null) {
    // The typed refusal: the owner API answers any other thrown value with fixed text.
    throw new OwnerApiKeyAuthError(400, "expiresAt must be an ISO-8601 timestamp with a zone.");
  }
  if (epochMs <= bindingTimeMs) {
    throw new OwnerApiKeyAuthError(400, "expiresAt must be later than the binding time.");
  }
  return new Date(epochMs).toISOString();
}

function publicRegistration(registration: AgentRegistration) {
  return {
    id: registration.id,
    workspaceId: registration.workspaceId,
    projectId: registration.projectId,
    scope: registration.scope,
    actorId: registration.actorId,
    seatProfileId: registration.seatProfileId,
    ownerId: registration.ownerId,
    sessionId: registration.sessionId,
    boundBy: registration.boundBy,
    boundAt: registration.boundAt,
    expiresAt: registration.expiresAt,
    revokedAt: registration.revokedAt,
    revokedBy: registration.revokedBy,
    status: registration.status,
    sourceReceiptIds: registration.sourceReceiptIds,
    metadata: registration.metadata
  };
}

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as {
      workspaceId?: string;
      projectId?: string | null;
      actorId?: string;
      agentId?: string;
      seatProfileId?: string;
      sessionId?: string;
      expiresAt?: unknown;
      metadata?: Record<string, unknown>;
    };
    const actorId = (typeof body.actorId === "string" ? body.actorId.trim() : "")
      || (typeof body.agentId === "string" ? body.agentId.trim() : "");
    const seatProfileId = typeof body.seatProfileId === "string" ? body.seatProfileId.trim() : "";
    if (!actorId || !seatProfileId) {
      return NextResponse.json({ error: "actorId and seatProfileId are required." }, { status: 400 });
    }
    if (body.sessionId !== undefined && body.sessionId !== null && typeof body.sessionId !== "string") {
      return NextResponse.json({ error: "sessionId must be a string." }, { status: 400 });
    }
    const scopeError = bodyScopeTypeError(body);
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const bindingTimeMs = Date.now();
    const expiresAt = optionalIso(body.expiresAt, bindingTimeMs);
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: body.workspaceId?.trim() || undefined,
      projectId: body.projectId === null ? null : body.projectId?.trim() || undefined
    });
    const metadata = {
      ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
      source: "owner-api-key",
      ownerApiKeyId: auth.key.id
    };

    // Integrity guards mirroring the canonical bindAgentToSeat path (packages/core/src/crew.ts):
    // the actor must exist in the target workspace, the seat profile must belong to that
    // workspace and match the registration's project scope, and ownerId derives from the seat
    // profile. The owner API is deliberately human-authority (RLS enforces workspace write),
    // but a raw insert must not mint orphan or cross-workspace registrations.
    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const actor = dataset.actors.find((item) => item.workspaceId === scope.workspaceId && item.id === actorId);
      if (!actor) return NextResponse.json({ error: "Unknown actor for workspace." }, { status: 400 });
      const profile = dataset.seatProfiles.find((item) => item.id === seatProfileId);
      if (!profile || profile.workspaceId !== scope.workspaceId) {
        return NextResponse.json({ error: "Unknown seat profile for workspace." }, { status: 400 });
      }
      if (profile.scope !== "global" && (!scope.projectId || profile.projectId !== scope.projectId)) {
        return NextResponse.json({ error: "Seat profile project scope does not match registration scope." }, { status: 400 });
      }
      const duplicate = dataset.agentRegistrations.find(
        (registration) =>
          registration.workspaceId === scope.workspaceId &&
          registration.actorId === actorId &&
          registration.status === "active" &&
          (registration.sessionId ?? "") === (body.sessionId ?? "")
      );
      if (duplicate) return NextResponse.json({ error: "Active agent registration already exists." }, { status: 409 });

      const now = new Date(bindingTimeMs).toISOString();
      const registration: AgentRegistration = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        scope: scope.projectId ? "project" : "global",
        projectId: scope.projectId,
        actorId,
        seatProfileId,
        ownerId: profile.ownerId,
        sessionId: body.sessionId?.trim() || undefined,
        boundBy: auth.ownerId,
        boundAt: now,
        expiresAt,
        status: "active",
        sourceReceiptIds: [],
        metadata
      };
      auth.store.snapshot().agentRegistrations.push(registration);
      const output = { registration: publicRegistration(registration) };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_bind_agent",
        request: { workspaceId: scope.workspaceId, projectId: scope.projectId, actorId, seatProfileId, sessionId: body.sessionId, expiresAt },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt }, { status: 201 });
    }

    // agent_identities.id and seat_profiles.id are uuid columns. A non-uuid id cannot match a row, and the
    // lookup would fail with a type error that surfaces as the generic "Could not validate" 400. Answer
    // the same fixed "Unknown ..." 400 an id that matches no row gets; the id itself is never echoed.
    if (!isUuid(actorId)) return NextResponse.json({ error: "Unknown actor for workspace." }, { status: 400 });

    const actorLookup = await auth.client
      .from("agent_identities")
      .select("id")
      .eq("workspace_id", scope.workspaceId)
      .eq("id", actorId)
      .maybeSingle();
    if (actorLookup.error) {
      logServerError("Owner agent bind actor lookup failed", actorLookup.error);
      return NextResponse.json({ error: "Could not validate the agent." }, { status: 400 });
    }
    if (!actorLookup.data) return NextResponse.json({ error: "Unknown actor for workspace." }, { status: 400 });

    if (!isUuid(seatProfileId)) {
      return NextResponse.json({ error: "Unknown seat profile for workspace." }, { status: 400 });
    }

    const profileLookup = await auth.client
      .from("seat_profiles")
      .select("id, workspace_id, project_id, scope, owner_id")
      .eq("id", seatProfileId)
      .maybeSingle();
    if (profileLookup.error) {
      logServerError("Owner agent bind seat profile lookup failed", profileLookup.error);
      return NextResponse.json({ error: "Could not validate the seat profile." }, { status: 400 });
    }
    const profileRow = profileLookup.data;
    if (!profileRow || profileRow.workspace_id !== scope.workspaceId) {
      return NextResponse.json({ error: "Unknown seat profile for workspace." }, { status: 400 });
    }
    if (profileRow.scope !== "global" && (!scope.projectId || profileRow.project_id !== scope.projectId)) {
      return NextResponse.json({ error: "Seat profile project scope does not match registration scope." }, { status: 400 });
    }

    const result = await auth.client
      .from("agent_registrations")
      .insert({
        workspace_id: scope.workspaceId,
        project_id: scope.projectId ?? null,
        scope: scope.projectId ? "project" : "global",
        actor_id: actorId,
        seat_profile_id: seatProfileId,
        owner_id: profileRow.owner_id,
        session_id: body.sessionId?.trim() || null,
        bound_by: auth.ownerId,
        expires_at: expiresAt ?? null,
        status: "active",
        metadata
      })
      .select("*")
      .single();
    if (result.error) {
      logServerError("Owner agent bind insert failed", result.error);
      return NextResponse.json(
        { error: result.error.code === "23505" ? "Active agent registration already exists." : "Could not bind agent." },
        { status: result.error.code === "23505" ? 409 : 400 }
      );
    }
    const output = { registration: result.data };
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_bind_agent",
      request: { workspaceId: scope.workspaceId, projectId: scope.projectId, actorId, seatProfileId, sessionId: body.sessionId, expiresAt },
      output
    });
    return NextResponse.json({ data: { source: "supabase", ...output }, receipt }, { status: 201 });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
