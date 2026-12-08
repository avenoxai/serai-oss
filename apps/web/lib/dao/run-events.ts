import {
  type AgentSurface,
  type RunTimeline
} from "@serai/core";
import { authorizeWebViewer, resolveRequestedActorFilter } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

// Read-only: runTimelineRecord only calls store.getRunTimeline (buildRunTimeline over the
// snapshot — no store mutation) and never flushes, so it is served from the shared read
// snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string; runId?: string; sinceSequence?: number }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["execution"] });
}

export type RunTimelineDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  runId?: string;
  sessionId?: string;
  surface?: AgentSurface;
  sinceSequence?: number;
  limit?: number;
};

export async function runTimelineRecord(
  input: RunTimelineDaoInput
): Promise<{ source: "demo" | "supabase"; timeline: RunTimeline }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId, runId: input.runId, sinceSequence: input.sinceSequence });
  const dataset = store.snapshot();
  // T1-9: the raw query-string actorId is never identity — it enters the wall only as
  // `requestedActorId`, which the authenticated path ignores by design (see actor-auth.test.ts).
  const auth = await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });
  // ...but the wall authorizes the SCOPE; it is not itself a filter. Run timelines are
  // workspace/project-scoped, not actor-private (5e284abbc), so an absent actorId means "the
  // whole authorized scope" — matching the CLI's `--actor` opt-in and MCP's `filterActorId`
  // opt-in. Passing the wall's resolved actorId here instead narrowed History to one arbitrary
  // owned seat, or to an empty page for a member holding no seat in scope, while the sibling
  // Live/war-room tab on the same page showed every actor.
  // The already-loaded store carries the resolver's targeted identity read, so validating a
  // requested actor costs at most ONE keyed row — never a second hydration of this scope.
  const filterActorId = await resolveRequestedActorFilter(
    store,
    dataset,
    { workspaceId, projectId },
    auth,
    input.actorId
  );
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    timeline: store.getRunTimeline({
      workspaceId,
      projectId,
      runId: input.runId,
      actorId: filterActorId,
      sessionId: input.sessionId,
      surface: input.surface,
      sinceSequence: input.sinceSequence,
      limit: input.limit
    })
  };
}
