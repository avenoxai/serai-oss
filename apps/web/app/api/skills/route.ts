import { NextResponse, type NextRequest } from "next/server";
import { authorizeWebViewer, WebAuthError } from "../../../lib/actor-auth";
import {
  listSkillDashboard
} from "../../../lib/dao/skills";
import { getRequestDbClient } from "../../../lib/request-context";
import { scopeFromRequest } from "../../../lib/request-scope";
import { loadRuntimeStoreSnapshot } from "../../../lib/runtime-store";
import { requireWebScope } from "../../../lib/scope-resolver";
import { clampSkillDashboardResult, skillDashboardLimit } from "../../../lib/skill-dashboard-bounds";

export const dynamic = "force-dynamic";

function scopeFromUrl(request: NextRequest) {
  return scopeFromRequest(request);
}

export async function GET(request: NextRequest) {
  const requestedScope = scopeFromUrl(request);
  try {
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, requestedScope);
    const authStore = await loadRuntimeStoreSnapshot(scope, { sections: ["kernel"] });
    await authorizeWebViewer(db, authStore.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ kind: "error", message: error.message }, { status: error.status });
    }
    throw error;
  }
  const result = await listSkillDashboard(requestedScope);
  const status = result.kind === "error" ? result.status ?? 503 : 200;
  return NextResponse.json(clampSkillDashboardResult(result, skillDashboardLimit(request)), { status });
}

export async function POST() {
  return NextResponse.json(
    {
      kind: "error",
      message: "Standalone dashboard skill creation is disabled. Use an agent-created recommendation, then curate it from the dashboard."
    },
    { status: 405 }
  );
}
