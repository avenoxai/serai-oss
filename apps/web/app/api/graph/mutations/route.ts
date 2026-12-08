import { NextResponse, type NextRequest } from "next/server";
import {
  GraphMutationAccessError,
  GraphMutationConflictError,
  GraphMutationValidationError,
  type GraphMutationInput,
  type GraphMutationType
} from "@serai/core";
import { applyGraphMutationRecord } from "../../../../lib/dao/graph";
import { WebAuthError } from "../../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

const MUTATION_TYPES: GraphMutationType[] = [
  "register_mcp_connection",
  "enable_connector",
  "install_extension",
  "bind_extension_tool",
  "activate_session_extension",
  "register_context_source",
  "add_skill",
  "bind_agent_to_seat",
  "revoke_agent_registration",
  "request_approval",
  "decide_approval",
  "upsert_policy_rule",
  "grant_resource_share",
  "promote_resource",
  "create_goal",
  "update_goal",
  "link_resource_to_goal",
  "unlink_resource_from_goal",
  "advance_setup_step",
  "save_layout",
  "enqueue_task",
  "start_run"
];

function isMutationType(value: unknown): value is GraphMutationType {
  return typeof value === "string" && MUTATION_TYPES.includes(value as GraphMutationType);
}

// The ONLY canvas write endpoint (Batch 11). Every editing gesture POSTs here; there is no
// other write path from the graph UI. Each gesture is routed through the unified envelope.
export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null or a scalar; treat any non-object as empty.
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body
    : {}) as Partial<GraphMutationInput>;

  if (!isMutationType(body.mutationType)) {
    return NextResponse.json({ error: "Unknown or missing mutationType." }, { status: 400 });
  }
  const scope = resolveWorkspaceProjectMutationScope(
    {
      workspaceId: body.workspaceId,
      projectId: body.projectId
    },
    scopeFromRequest(request)
  );
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const actorId = typeof body.actorId === "string" && body.actorId.trim() ? body.actorId.trim() : undefined;
  if (!scope.workspaceId || !scope.projectId || !actorId) {
    return NextResponse.json({ error: "Workspace, project, and actor scope are required." }, { status: 400 });
  }

  const input: GraphMutationInput = {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId,
    mutationType: body.mutationType,
    target: body.target,
    params: body.params ?? {},
    parentVersionId: body.parentVersionId,
    idempotencyKey: body.idempotencyKey
  };

  try {
    const result = await applyGraphMutationRecord(input);
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof GraphMutationConflictError) {
      // Optimistic concurrency: the client's parentVersionId is stale (LG6).
      return NextResponse.json(
        {
          error: error.message,
          conflict: true,
          resourceId: error.resourceId,
          headVersionId: error.actualHeadVersionId
        },
        { status: 409 }
      );
    }
    if (error instanceof GraphMutationValidationError) {
      return NextResponse.json({ error: error.message, field: error.field, errors: error.errors }, { status: 400 });
    }
    if (error instanceof GraphMutationAccessError) {
      return NextResponse.json({ error: error.message, role: error.role }, { status: 403 });
    }
    logServerError("[graph.mutations.POST] failed", error);
    return NextResponse.json({ error: "Could not apply graph mutation." }, { status: 400 });
  }
}
