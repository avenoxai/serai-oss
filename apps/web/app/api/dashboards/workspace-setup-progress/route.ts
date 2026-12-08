import { getWorkspaceSetupProgress } from "@/lib/dao/workspace-setup-progress";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

// PRD operator-activation-loop E3 — read model for the first-run wizard. The wizard renders the
// 7-step ladder + activation verdict from here; progress survives a reload because it is read from
// workspace_setup_progress, never client memory (E3.A5).
export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getWorkspaceSetupProgress({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: optionalParam(params.get("actorId"))
    })
  );
}
