import type { QueryClient } from "@tanstack/react-query";
import { hubKeys, type HubScopeKey } from "@/lib/query/keys";

type InvalidationClient = Pick<QueryClient, "invalidateQueries">;

export function invalidateApprovalDecisionDashboards(queryClient: InvalidationClient, scope: HubScopeKey) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "approvals") }),
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "agents") }),
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "command-center") }),
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "receipts") })
  ]);
}

export function invalidateDelegationQuestionDashboards(queryClient: InvalidationClient, scope: HubScopeKey) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "agents") }),
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, "command-center") })
  ]);
}
