import {
  getRunTimelineForRead,
  resolveRunEventCursorForRead,
  type ListRunEventsInput,
  type RunEventReadStore,
  type RunTimeline
} from "@serai/core/runs";

export type RunTimelineReadScope = Pick<
  ListRunEventsInput,
  "workspaceId" | "projectId" | "runId" | "actorId" | "sessionId" | "surface"
>;

export interface RunTimelineReadPage {
  sinceSequence?: number;
  afterEventId?: string;
  limit?: number;
}

/**
 * Read the CLI's already-authorized scope through the run capability alone.
 * Command parsing and actor authorization stay with the host; this reader cannot
 * inspect credentials, approvals or another capability's collections.
 */
export async function readRunTimelinePage(
  runtimeStore: RunEventReadStore,
  timelineScope: RunTimelineReadScope,
  page: RunTimelineReadPage
): Promise<{ timeline: RunTimeline }> {
  const pageInput: ListRunEventsInput = {
    ...timelineScope,
    sinceSequence: page.sinceSequence,
    after: page.afterEventId
      ? await resolveRunEventCursorForRead(runtimeStore, timelineScope, page.afterEventId)
      : undefined,
    limit: page.limit
  };
  return { timeline: await getRunTimelineForRead(runtimeStore, pageInput) };
}
