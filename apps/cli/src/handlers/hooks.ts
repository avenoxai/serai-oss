import { parseIsoInstant, type AgentHarnessProfile, type HookEventRecord, type HubStore, type LedgerWindowCounts, type UUID } from "@serai/core";

import { parseStrictIsoTimestamp } from "../cli-validators.js";

interface TargetedHooksReadStore {
  readHooksTargeted?(input: {
    workspaceId: UUID;
    projectId?: UUID;
    since?: string;
  }): Promise<{ profiles: AgentHarnessProfile[]; recentEvents: HookEventRecord[]; windowBounded?: boolean }>;
}

type HooksStore = Pick<HubStore, "snapshot"> & TargetedHooksReadStore;

export interface HooksCommandInput {
  runtimeStore: HooksStore;
  workspaceId: UUID;
  projectId?: UUID;
  /** Raw `--since` flag: an inclusive strict ISO-8601 lower bound on hook-event `createdAt`. */
  since?: string;
}

export interface HookEventCountCommandInput {
  runtimeStore: Pick<HubStore, "countLedgerWindow">;
  workspaceId: UUID;
  projectId?: UUID;
  since?: string;
  until?: string;
}

/** Read authoritative ledger counts without hydrating or returning hook-event metadata rows. */
export async function handleHookEventCountCommand(input: HookEventCountCommandInput): Promise<{
  command: "hooks:count";
  scope: { workspaceId: UUID; projectId?: UUID };
  window: { since: string; until: string };
  counts: LedgerWindowCounts;
}> {
  if (!input.since) throw new Error("hooks count requires --since.");
  const since = parseStrictIsoTimestamp(input.since, "--since");
  const untilText = input.until ?? new Date().toISOString();
  const until = parseStrictIsoTimestamp(untilText, "--until");
  if (since.epochNanos > until.epochNanos) throw new Error("--since must be at or before --until.");

  const counts = await input.runtimeStore.countLedgerWindow({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    since: input.since,
    until: untilText
  });
  for (const [name, value] of Object.entries(counts)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`hooks count received an invalid ${name} count from the store.`);
    }
  }
  return {
    command: "hooks:count",
    scope: { workspaceId: input.workspaceId, ...(input.projectId ? { projectId: input.projectId } : {}) },
    window: { since: input.since, until: untilText },
    counts
  };
}

/**
 * Inclusive lower-bound predicate for one hook event.
 *
 * Compared on exact epoch NANOSECONDS, never on `Date.parse`/`epochMs`: millisecond truncation
 * makes a `…T19:14:45.000500Z` bound wrongly admit a `…T19:14:45.000400Z` event, which is precisely
 * how an earlier attempt at this window shipped an off-by-one-event result. Zone offsets are folded
 * into the same key, so a `+03:00` bound and a `Z` event stay comparable without a string rewrite.
 *
 * An event whose `createdAt` cannot be parsed as a strict instant is EXCLUDED: a bounded window
 * must not silently pass rows whose position in the window is unknown.
 */
function isAtOrAfter(event: HookEventRecord, sinceNanos: bigint): boolean {
  const at = parseIsoInstant(event.createdAt);
  return at !== null && at.epochNanos >= sinceNanos;
}

export function handleHooksCommand(input: HooksCommandInput): unknown | Promise<unknown> {
  const { runtimeStore, workspaceId, projectId } = input;
  // Validate before any read so a malformed bound fails fast with the shared strict-ISO message
  // instead of degrading into an unbounded listing. `parseStrictIsoTimestamp` also rejects
  // calendar-impossible instants (2026-02-30, month 13, hour 25) that `Date.parse` would normalize
  // into a different, real day than the operator typed.
  const since = input.since === undefined ? undefined : parseStrictIsoTimestamp(input.since, "--since");
  const response = (profiles: AgentHarnessProfile[], recentEvents: HookEventRecord[], windowBounded?: boolean) => ({
    profiles,
    recentEvents,
    // Echo the bound at the precision the filter actually used. An epochMs echo would floor
    // …45.000500Z to …45.000, reading back as a DIFFERENT (coarser) window than the one applied —
    // the same millisecond truncation this row exists to remove. Nanoseconds are serialized as a
    // decimal string because a bigint has no JSON representation and Number cannot hold it exactly.
    ...(since
      ? { window: { since: input.since, sinceEpochNanos: since.epochNanos.toString(), windowBounded: false } }
      : windowBounded !== undefined ? { window: { windowBounded } } : {})
  });
  if (runtimeStore.readHooksTargeted) {
    return runtimeStore.readHooksTargeted({ workspaceId, projectId, since: input.since })
      .then((targeted) => response(
        targeted.profiles,
        since
          ? targeted.recentEvents.filter((event) => isAtOrAfter(event, since.epochNanos))
          : targeted.recentEvents,
        targeted.windowBounded
      ));
  }
  const snapshot = runtimeStore.snapshot();
  return response(
    snapshot.harnessProfiles.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)),
    snapshot.hookEvents.filter((item) => item.workspaceId === workspaceId && (!projectId || !item.projectId || item.projectId === projectId) && (!since || isAtOrAfter(item, since.epochNanos)))
  );
}
