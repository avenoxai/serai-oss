import {
  analyzeContextStats,
  incrementDocumentInjectionFeedback,
  type HubStore,
  type LedgerWindowCounts,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";

type ContextStatsStore = Pick<HubStore, "snapshot" | "appendRetrievalUsage" | "countLedgerWindow">;

export interface ContextStatsCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: ContextStatsStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  actorFlagProvided: boolean;
}

export async function handleContextStatsCommand(input: ContextStatsCommandInput): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, actorFlagProvided } = input;
  const sinceHours = Number(flags.sinceHours ?? 24);
  const now = new Date();
  let windowAuthorityCounts: LedgerWindowCounts | undefined;
  if (Number.isFinite(sinceHours) && sinceHours >= 0) {
    try {
      windowAuthorityCounts = await runtimeStore.countLedgerWindow({
        workspaceId,
        projectId,
        since: new Date(now.getTime() - sinceHours * 60 * 60 * 1000).toISOString(),
        until: now.toISOString()
      });
    } catch {
      // The report remains useful on the hydrated slice, but its coverage block must stay
      // explicitly unknown when the authoritative COUNT(*) cannot be obtained.
      windowAuthorityCounts = undefined;
    }
  }
  const stats = analyzeContextStats({
    dataset: runtimeStore.snapshot(),
    workspaceId,
    ...(projectId ? { projectId } : {}),
    ...(actorFlagProvided && actorId ? { actorId } : {}),
    surface: assertSurface(String(flags.surface)),
    ...(flags.session ? { sessionId: String(flags.session) } : {}),
    sinceHours,
    now,
    ...(windowAuthorityCounts ? { windowAuthorityCounts } : {})
  });
  if (flags.recordFeedback !== true || stats.feedbackSignals.length === 0) return stats;
  const retrievalUsage = incrementDocumentInjectionFeedback({
    existing: runtimeStore.snapshot().retrievalUsage,
    workspaceId,
    signals: stats.feedbackSignals,
    updatedAt: new Date().toISOString()
  }).map((record) => runtimeStore.appendRetrievalUsage(record));
  return { ...stats, recordedFeedback: { retrievalUsage } };
}
