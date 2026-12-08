import { getMemoryDashboard } from "@/lib/dao/memory-page";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope) => getMemoryDashboard(scope));
}
