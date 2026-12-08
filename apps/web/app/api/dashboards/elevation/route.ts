import { getOwnerElevationDashboard } from "@/lib/dao/owner-elevation";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope) => getOwnerElevationDashboard(scope));
}
