import { getRecipesDashboard } from "@/lib/dao/recipes";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getRecipesDashboard({ ...scope, actorId: optionalParam(params.get("actorId")) })
  );
}
