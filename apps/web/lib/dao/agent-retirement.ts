import { isRetiredActor } from "@serai/core";

export type AgentEnrollmentDashboardRow = {
  id: string;
  agent_id: string;
  status: string;
  token_preview: string;
  claimed_at?: string | null;
  last_used_at?: string | null;
  agent?:
    | {
        surface?: string;
        display_name?: string;
        label?: string;
        runtime_family?: string;
        connection_mode?: string;
        metadata?: unknown;
      }
    | Array<{
        surface?: string;
        display_name?: string;
        label?: string;
        runtime_family?: string;
        connection_mode?: string;
        metadata?: unknown;
      }>;
};

export const ENROLLMENT_PAGE_SIZE = 200;
export const MAX_ENROLLMENT_SCAN_PAGES = 25;
export const MAX_ENROLLMENT_SCAN_ROWS = ENROLLMENT_PAGE_SIZE * MAX_ENROLLMENT_SCAN_PAGES;

function actorForRow(row: AgentEnrollmentDashboardRow) {
  return Array.isArray(row.agent) ? row.agent[0] : row.agent;
}

export function enrollmentActorIsRetired(row: AgentEnrollmentDashboardRow): boolean {
  const actor = actorForRow(row);
  return isRetiredActor({ metadata: (actor?.metadata ?? undefined) as Record<string, unknown> | undefined });
}

export async function collectVisibleAgentEnrollments(input: {
  limit: number;
  fetchPage: (from: number, to: number) => Promise<AgentEnrollmentDashboardRow[]>;
}): Promise<{
  rows: AgentEnrollmentDashboardRow[];
  retiredCount: number;
  /** False means retiredCount is a lower bound over only the pages needed to fill `rows`. */
  retiredCountIsExact: boolean;
  /** True when the bounded source scan ended before exhaustion, so visible rows may be incomplete. */
  scanLimitReached: boolean;
}> {
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : ENROLLMENT_PAGE_SIZE;
  if (limit === 0) {
    return { rows: [], retiredCount: 0, retiredCountIsExact: false, scanLimitReached: false };
  }

  const rows: AgentEnrollmentDashboardRow[] = [];
  let retiredCount = 0;
  let from = 0;
  let exhausted = false;
  let pagesScanned = 0;

  while (
    rows.length < limit &&
    !exhausted &&
    pagesScanned < MAX_ENROLLMENT_SCAN_PAGES &&
    from < MAX_ENROLLMENT_SCAN_ROWS
  ) {
    const to = Math.min(from + ENROLLMENT_PAGE_SIZE - 1, MAX_ENROLLMENT_SCAN_ROWS - 1);
    const page = await input.fetchPage(from, to);
    pagesScanned += 1;
    for (const enrollment of page) {
      if (enrollmentActorIsRetired(enrollment)) retiredCount += 1;
      else rows.push(enrollment);
    }
    exhausted = page.length < ENROLLMENT_PAGE_SIZE;
    from += page.length;
    if (page.length === 0) exhausted = true;
  }

  return {
    rows: rows.slice(0, limit),
    retiredCount,
    retiredCountIsExact: exhausted,
    scanLimitReached: rows.length < limit && !exhausted
  };
}
