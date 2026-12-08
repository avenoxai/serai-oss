import type { AgentsDashboard } from "@/lib/dao/agents";
import { getAgentsDashboard } from "@/lib/dao/agents";
import type { WorkspaceSetupProgressDashboard } from "@/lib/dao/workspace-setup-progress";
import { getWorkspaceSetupProgress } from "@/lib/dao/workspace-setup-progress";
import { boundedIntegerParam } from "@/lib/http-bounds";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export type CommandCenterDashboard = {
  agents: AgentsDashboard;
  setup: WorkspaceSetupProgressDashboard;
};

export async function GET(request: Request) {
  return dashboardRoute<CommandCenterDashboard>(request, async (scope, params) => {
    const [agents, setup] = await Promise.all([
      getAgentsDashboard({
        workspaceId: scope.workspaceId,
        // The command-center surface only reads data.source + data.agents.length === 0 (the first-run
        // gate), so a single row preserves both signals — no need to hydrate up to 200 agent rows
        // (incl. the agent_identities join + metadata JSON) on the most-hit post-login route. The
        // shared /api/agents route keeps its own full-hydration default; only this caller shrinks.
        limit: boundedIntegerParam(params.get("limit"), { defaultValue: 1, min: 1, max: 1000 })
      }),
      getWorkspaceSetupProgress({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: optionalParam(params.get("actorId"))
      })
    ]);
    if (agents.kind === "error") return agents;
    return { agents: agents.data, setup };
  });
}
