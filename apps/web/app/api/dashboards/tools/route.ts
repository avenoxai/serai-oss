import { getExtensionsDashboard } from "@/lib/dao/extensions";
import { getOperatingMode } from "@/lib/dao/operating-mode";
import { listTrustPresets } from "@/lib/dao/trust-presets";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, async (scope, params) => {
    const input = { ...scope, actorId: optionalParam(params.get("actorId")) };
    const [extensions, trustPresets, operatingMode] = await Promise.all([
      getExtensionsDashboard(input),
      listTrustPresets(scope),
      getOperatingMode(scope)
    ]);
    if (trustPresets.kind === "error") return trustPresets;
    if (operatingMode.kind === "error") return operatingMode;
    return { extensions, trustPresets: trustPresets.data, operatingMode: operatingMode.data };
  });
}
