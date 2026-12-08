import { getHealthDashboard } from "@/lib/dao/dashboard";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope) => getHealthDashboard(scope));
}
