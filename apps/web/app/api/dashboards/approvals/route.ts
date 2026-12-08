import { getApprovalsDashboard } from "@/lib/dao/dashboard";
import { dashboardRoute, queryFlag } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) => getApprovalsDashboard({
    ...scope,
    includeHistory: queryFlag(params.get("includeHistory"), true)
  }));
}
