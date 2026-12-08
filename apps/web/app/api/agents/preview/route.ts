import { hashClaimCode, isValidClaimCodeShape } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebSession, WebAuthError } from "../../../../lib/actor-auth";
import { getDbClient } from "../../../../lib/db";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { logServerError } from "@/lib/server-log";

// Read-only preview of an agent's holding pen, keyed on the one-time claim code. Powers the
// transparency view at /app/agents — the owner sees what would be re-homed BEFORE clicking
// "Claim." Decision 12 in reports/onboardingwizard.md.
//
// Trust model: the plaintext claim code is the magic. An authenticated user (the about-to-claim
// human) hashes it client-side via this route and the preview_agent_enrollment SQL function
// (SECURITY DEFINER) returns the summary. Pending-only by design — an expired/claimed/revoked
// code returns 404, identical to a never-existed code, so we never leak state.

type SummaryEntry = number;

type PreviewRow = {
  enrollment_id: string;
  agent_id: string;
  agent_display_name: string | null;
  surface: string;
  runtime_family: string | null;
  connection_mode: string | null;
  holding_pen_workspace_id: string | null;
  provisional_since: string | null;
  claim_expires_at: string;
  summary: Record<string, SummaryEntry> | null;
};

const AGENT_CLAIM_BODY_MAX_BYTES = 16 * 1024;

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function POST(request: Request) {
  // Authorization comes before body-shape validation: on a live backend the session wall runs before
  // the body is read, so a caller it refuses gets 401/403 whatever they sent. Demo mode has no
  // session to check and answers a well-shaped code with the unconfigured-backend 503 below.
  const db = await getDbClient();
  if (db.kind !== "demo") {
    try {
      await authorizeWebSession(db);
    } catch (error) {
      if (error instanceof WebAuthError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  }

  const parsed = await readBoundedJsonBody(request, { maxBytes: AGENT_CLAIM_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as { claimCode?: unknown };
  const claimCode = optionalString(body.claimCode) ?? "";
  if (!claimCode || !isValidClaimCodeShape(claimCode)) {
    return NextResponse.json(
      { error: "Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67).", code: "agent_claim_invalid" },
      { status: 400 }
    );
  }

  if (db.kind === "demo") {
    return NextResponse.json(
      { error: "Agent preview backend is not configured." },
      { status: 503 }
    );
  }

  const rpc = await db.client.rpc("preview_agent_enrollment", {
    p_claim_code_hash: hashClaimCode(claimCode)
  });
  if (rpc.error) {
    logServerError("Agent preview RPC failed", rpc.error);
    return NextResponse.json(
      { error: "Could not preview this agent right now.", code: "agent_preview_failed" },
      { status: 400 }
    );
  }

  const row = (Array.isArray(rpc.data) ? rpc.data[0] : rpc.data) as PreviewRow | undefined;
  if (!row) {
    return NextResponse.json({ error: "Code unknown or expired." }, { status: 404 });
  }

  return NextResponse.json({
    data: {
      source: "supabase",
      preview: {
        enrollmentId: row.enrollment_id,
        agentId: row.agent_id,
        agentDisplayName: row.agent_display_name ?? "Agent",
        surface: row.surface,
        runtimeFamily: row.runtime_family ?? "generic-agent",
        connectionMode: row.connection_mode ?? "cli",
        holdingPenWorkspaceId: row.holding_pen_workspace_id,
        provisionalSince: row.provisional_since,
        claimExpiresAt: row.claim_expires_at,
        summary: row.summary ?? {}
      }
    }
  });
}
