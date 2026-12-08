import { listProjects } from "@/lib/dao/projects";
import { boundedIntegerParam } from "@/lib/http-bounds";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    listProjects({
      workspaceId: scope.workspaceId,
      limit: boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 })
    })
  );
}
