import {
  computeHubAdoption,
  type HubAdoptionOptions,
  type HubAdoptionReadout
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

export type HubAdoptionDashboard = HubAdoptionReadout & {
  source: "demo" | "supabase";
};

export async function getHubAdoptionDashboard(
  input: { workspaceId?: string; projectId?: string; actorId?: string } = {},
  options: HubAdoptionOptions = {}
): Promise<HubAdoptionDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadRuntimeStoreSnapshot(
    { workspaceId, projectId },
    { sections: ["kernel", "host", "receipts"] }
  );
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    ...computeHubAdoption(dataset, { workspaceId, projectId }, options)
  };
}
