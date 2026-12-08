import { NextResponse, type NextRequest } from "next/server";
import { mutateOperatingMode, type OperatingModeMutationAction, type OperatingModeMutationScope } from "@/lib/dao/operating-mode";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { operatingModeHttpResponse } from "@/lib/operating-mode-outcome";
import { scopeFromRequest } from "@/lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "@/lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseAction(value: unknown): OperatingModeMutationAction | undefined {
  return value === "set" || value === "clear" ? value : undefined;
}

function parseTargetScope(value: unknown): OperatingModeMutationScope | undefined {
  return value === "workspace" || value === "project" ? value : undefined;
}

function parseTtlHours(value: unknown): number | undefined | { error: string } {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return { error: "ttlHours must be a positive number." };
  }
  return value;
}

export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 16_384 });
  if (parsed.error) return parsed.error;
  if (!isRecord(parsed.body)) return NextResponse.json({ error: "Expected a JSON object." }, { status: 400 });

  const payload = parsed.body;
  const action = parseAction(payload.action);
  const targetScope = parseTargetScope(payload.scope);
  if (!action || !targetScope) {
    return NextResponse.json({ error: "action and scope are required." }, { status: 400 });
  }
  const ttlHours = parseTtlHours(payload.ttlHours);
  if (typeof ttlHours === "object" && ttlHours && "error" in ttlHours) {
    return NextResponse.json({ error: ttlHours.error }, { status: 400 });
  }

  const scope = resolveWorkspaceProjectMutationScope(payload, scopeFromRequest(request));
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });

  try {
    const result = await mutateOperatingMode({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: typeof payload.actorId === "string" ? payload.actorId : undefined,
      action,
      targetScope,
      mode: typeof payload.mode === "string" ? payload.mode : undefined,
      ttlHours: typeof ttlHours === "number" ? ttlHours : undefined,
      approvalId: typeof payload.approvalId === "string" ? payload.approvalId : undefined
    });
    // The change went through the governed mode tools. Only `executed` is a 200; a change waiting
    // on an approval is 202 and a refused one is 403 (see operatingModeHttpResponse).
    const response = operatingModeHttpResponse(result);
    return NextResponse.json(response.body, { status: response.status });
  } catch (error) {
    // Not reached for a refusal or a backend failure: mutateOperatingMode maps every error thrown
    // inside the write (WebAuthError included) to a result and logs the backend ones itself.
    logServerError("Failed to update operating mode", error);
    return NextResponse.json({ error: "Unable to update operating mode." }, { status: 400 });
  }
}
