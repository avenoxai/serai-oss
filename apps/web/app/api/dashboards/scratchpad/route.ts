import {
  getScratchpadDashboard,
  isDashboardSurface,
  isScratchpadKind,
  isScratchpadListStatus
} from "@/lib/dao/scratchpad";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, async (scope, params) => {
    const rawSurface = params.get("surface");
    const rawKind = params.get("kind");
    const rawStatus = params.get("status");
    return getScratchpadDashboard({
      ...scope,
      actorId: optionalParam(params.get("actorId")),
      surface: isDashboardSurface(rawSurface) ? rawSurface : undefined,
      kind: isScratchpadKind(rawKind) ? rawKind : undefined,
      status: isScratchpadListStatus(rawStatus) ? rawStatus : undefined
    });
  });
}
