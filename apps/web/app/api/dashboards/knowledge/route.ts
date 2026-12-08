import { getContextDashboard } from "@/lib/dao/control-plane-overview";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope) => getContextDashboard(scope));
}
