import { NextResponse } from "next/server";
import { getWorkspaceSettings, renameWorkspace, updateWorkspaceGardenerSettings } from "@/lib/dao/workspaces";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function workspaceErrorResponse(message: string, status: number | undefined) {
  // DAO auth failures originate as WebAuthError and carry their authoritative 401/403 status.
  // Preserve that typed boundary before applying backend-error masking; in particular the
  // closed-beta denial is intentionally not phrased like the membership errors below.
  if (status === 401) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (status === 403) {
    return NextResponse.json({ error: message }, { status: 403 });
  }
  if (message === "Workspace not found.") {
    return NextResponse.json({ error: message }, { status: 404 });
  }
  if (message === "Workspace name is required.") {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  if (message === "gardener must be an object." || message.startsWith("Unknown gardener setting: ") || message.startsWith("gardener.")) {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  if (/demo mode/i.test(message)) {
    return NextResponse.json({ error: message }, { status: status ?? 503 });
  }

  logServerError("[workspaces.detail.PATCH] failed", message);
  return NextResponse.json({ error: "Failed to update workspace." }, { status: 500 });
}

export async function GET(_request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await context.params;
  const result = await getWorkspaceSettings(workspaceId);
  if (result.kind === "error") {
    return workspaceErrorResponse(result.message, result.status);
  }
  if (result.kind === "demo") {
    return NextResponse.json({ kind: "demo", reason: result.reason, data: { gardener: result.gardener } });
  }
  return NextResponse.json({ data: { workspace: result.workspace, gardener: result.gardener } });
}

export async function PATCH(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await context.params;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null or a scalar; treat any non-object like POST /api/workspaces does.
  const body = parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body as Record<string, unknown>
    : {};
  if (body.gardener !== undefined) {
    const result = await updateWorkspaceGardenerSettings(workspaceId, body.gardener);
    if (result.kind === "error") {
      return workspaceErrorResponse(result.message, result.status);
    }
    return NextResponse.json({ data: result.data });
  }
  if (body.name !== undefined && typeof body.name !== "string") {
    return NextResponse.json({ error: "Workspace name must be a string." }, { status: 400 });
  }
  const name = (body.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "Workspace name is required." }, { status: 400 });
  }

  // Owner-only rename. Slug and id are durable scope keys and are not exposed on this route —
  // the owner can change the display name without touching anything an agent or marker file
  // references. (Decision 6 mirror for workspaces.)
  const result = await renameWorkspace(workspaceId, name);
  if (result.kind === "error") {
    return workspaceErrorResponse(result.message, result.status);
  }
  return NextResponse.json({ data: { workspace: result.data } });
}
