import { getControlPlaneOverview } from "@/lib/dao/control-plane-overview";
import { getDelegationQuestionInbox } from "@/lib/dao/delegation-messages";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, async (scope, params) => {
    const [overview, delegationInbox] = await Promise.all([
      getControlPlaneOverview(scope),
      getDelegationQuestionInbox({
        ...scope,
        actorId: optionalParam(params.get("actorId"))
      })
    ]);
    if (overview.kind === "error") return overview;
    return { overview: overview.data, delegationInbox };
  });
}
