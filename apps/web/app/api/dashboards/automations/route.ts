import { isDashboardSurface, isInboundEventStatus, isTriggerKind, isTriggerManagedBy, isTriggerStatus, triggerDashboardRecord } from "@/lib/dao/triggers";
import { getWorkflowsDashboard } from "@/lib/dao/workflows";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

function optionalBoolean(value: string | null): boolean | undefined {
  if (value === null || value.trim() === "") return undefined;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export async function GET(request: Request) {
  return dashboardRoute(request, async (scope, params) => {
    const actorId = optionalParam(params.get("actorId"));
    const rawStatus = params.get("status");
    const rawManagedBy = params.get("managedBy");
    const rawKind = params.get("kind");
    const rawSurface = params.get("surface");
    const rawInboundStatus = params.get("inboundStatus");
    const triggerInput = {
      ...scope,
      actorId,
      sourceProvider: optionalParam(params.get("sourceProvider")),
      sourceEvent: optionalParam(params.get("sourceEvent")),
      status: isTriggerStatus(rawStatus) ? rawStatus : undefined,
      managedBy: isTriggerManagedBy(rawManagedBy) ? rawManagedBy : undefined,
      kind: isTriggerKind(rawKind) ? rawKind : undefined,
      surface: isDashboardSurface(rawSurface) ? rawSurface : undefined,
      inboundStatus: isInboundEventStatus(rawInboundStatus) ? rawInboundStatus : undefined,
      orphaned: optionalBoolean(params.get("orphaned")),
      limit: undefined
    };
    const [triggers, workflows] = await Promise.all([
      triggerDashboardRecord(triggerInput),
      getWorkflowsDashboard({ ...scope, actorId, surface: triggerInput.surface })
    ]);
    return { triggers, workflows };
  });
}
