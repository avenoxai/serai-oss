import { NextResponse, type NextRequest } from "next/server";
import {
  isTriggerKind,
  isTriggerManagedBy,
  isTriggerStatus,
  parseDashboardLimit,
  registerTriggerRecord,
  triggerDashboardRecord,
  type RegisterTriggerDaoInput
} from "../../../lib/dao/triggers";
import { WebAuthError } from "../../../lib/actor-auth";
import { scopeFromRequest } from "../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";
import { readBoundedJsonBody } from "@/lib/http-bounds";

export const dynamic = "force-dynamic";

function objectBody(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const rawStatus = params.get("status");
  const rawManagedBy = params.get("managedBy");
  const rawKind = params.get("kind");
  try {
    const result = await triggerDashboardRecord({
      workspaceId: params.get("workspaceId") ?? undefined,
      projectId: params.get("projectId") ?? undefined,
      actorId: params.get("actorId") ?? undefined,
      sourceProvider: params.get("sourceProvider") ?? undefined,
      sourceEvent: params.get("sourceEvent") ?? undefined,
      status: isTriggerStatus(rawStatus) ? rawStatus : undefined,
      managedBy: isTriggerManagedBy(rawManagedBy) ? rawManagedBy : undefined,
      kind: isTriggerKind(rawKind) ? rawKind : undefined,
      limit: parseDashboardLimit(params.get("limit"))
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to list triggers." }, { status: 400 });
  }
}

function parseRegisterInput(value: unknown, requestScope: ReturnType<typeof scopeFromRequest>): RegisterTriggerDaoInput | { error: string; status?: number } {
  const body = objectBody(value);
  if (!body) return { error: "Expected a JSON object." };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const sourceProvider = typeof body.sourceProvider === "string" ? body.sourceProvider.trim() : "";
  const sourceEvent = typeof body.sourceEvent === "string" ? body.sourceEvent.trim() : "";
  const kind = body.kind ?? "webhook";
  const managedBy = body.managedBy ?? "code";
  if (!name || !sourceProvider || !sourceEvent) return { error: "name, sourceProvider, and sourceEvent are required." };
  if (!isTriggerKind(kind)) return { error: "kind must be manual, webhook, schedule, app-event, or gardener-pass." };
  if (!isTriggerManagedBy(managedBy)) return { error: "managedBy must be code or ui." };
  if (body.status !== undefined && !isTriggerStatus(body.status)) return { error: "status must be active, paused, orphaned, or archived." };
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof body.actorId === "string" ? body.actorId : undefined,
    ownerId: typeof body.ownerId === "string" ? body.ownerId : undefined,
    surface: typeof body.surface === "string" ? body.surface as RegisterTriggerDaoInput["surface"] : undefined,
    kind,
    managedBy,
    status: body.status as RegisterTriggerDaoInput["status"],
    name,
    displayName: typeof body.displayName === "string" ? body.displayName : undefined,
    description: typeof body.description === "string" ? body.description : undefined,
    sourceProvider,
    sourceEvent,
    codePath: typeof body.codePath === "string" ? body.codePath : undefined,
    codeSymbol: typeof body.codeSymbol === "string" ? body.codeSymbol : undefined,
    codeVersion: typeof body.codeVersion === "string" ? body.codeVersion : undefined,
    targetToolName: typeof body.targetToolName === "string" ? body.targetToolName : undefined,
    safeConfig: objectBody(body.safeConfig)
  };
}

export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024, emptyBody: undefined });
  if (parsed.error) return parsed.error;
  const input = parseRegisterInput(parsed.body, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: input.status ?? 400 });
  try {
    const result = await registerTriggerRecord(input);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to register trigger." }, { status: 400 });
  }
}
