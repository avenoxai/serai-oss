import { getFleetDashboard } from "@/lib/dao/fleet";
import { boundedIntegerParam } from "@/lib/http-bounds";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getFleetDashboard({
      ...scope,
      actorId: optionalParam(params.get("actorId")),
      staleHours: boundedIntegerParam(params.get("staleHours"), { defaultValue: 24, min: 1, max: 720 })
    })
  );
}
