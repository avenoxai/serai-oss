import { getOperationsDashboard } from "@/lib/dao/operations";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getOperationsDashboard({
      ...scope,
      actorId: optionalParam(params.get("actorId")),
      slug: optionalParam(params.get("slug"))
    })
  );
}
