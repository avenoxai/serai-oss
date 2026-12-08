import { graphSnapshotRecord } from "@/lib/dao/graph";
import { dashboardRoute, optionalParam, queryFlag } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    graphSnapshotRecord({
      ...scope,
      actorId: optionalParam(params.get("actorId")),
      includeLive: queryFlag(params.get("includeLive"), true)
    })
  );
}
