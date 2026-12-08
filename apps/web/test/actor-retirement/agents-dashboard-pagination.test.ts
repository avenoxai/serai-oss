import { describe, expect, it, vi } from "vitest";
import {
  collectVisibleAgentEnrollments,
  ENROLLMENT_PAGE_SIZE,
  MAX_ENROLLMENT_SCAN_PAGES,
  MAX_ENROLLMENT_SCAN_ROWS,
  type AgentEnrollmentDashboardRow
} from "../../lib/dao/agent-retirement";

function row(id: string, retired = false): AgentEnrollmentDashboardRow {
  return {
    id,
    agent_id: `agent_${id}`,
    status: "claimed",
    token_preview: `preview_${id}`,
    claimed_at: "2026-07-11T00:00:00.000Z",
    agent: { metadata: retired ? { retired: true } : {} }
  };
}

describe("agents dashboard retirement pagination", () => {
  it("continues past a retired-only first page to find older live agents", async () => {
    const retiredPage = Array.from({ length: 200 }, (_, index) => row(`retired_${index}`, true));
    const livePage = Array.from({ length: 50 }, (_, index) => row(`live_${index}`));
    const fetchPage = vi.fn(async (from: number) => from === 0 ? retiredPage : livePage);

    const result = await collectVisibleAgentEnrollments({ limit: 200, fetchPage });

    expect(fetchPage.mock.calls).toEqual([[0, 199], [200, 399]]);
    expect(result.rows.map((item) => item.id)).toEqual(livePage.map((item) => item.id));
    expect(result.retiredCount).toBe(200);
    expect(result.retiredCountIsExact).toBe(true);
    expect(result.scanLimitReached).toBe(false);
  });

  it("preserves source ordering and marks a stopped-page retired count as a lower bound", async () => {
    const firstPage = [row("live_a"), row("retired_a", true), row("live_b")];
    while (firstPage.length < 200) firstPage.push(row(`tail_${firstPage.length}`));
    const fetchPage = vi.fn(async () => firstPage);

    const result = await collectVisibleAgentEnrollments({ limit: 2, fetchPage });

    expect(result.rows.map((item) => item.id)).toEqual(["live_a", "live_b"]);
    expect(result.retiredCount).toBe(1);
    expect(result.retiredCountIsExact).toBe(false);
    expect(result.scanLimitReached).toBe(false);
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("stops an all-retired corpus at the declared scan budget and reports incomplete results", async () => {
    const fetchPage = vi.fn(async (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => row(`retired_${from + index}`, true))
    );

    const result = await collectVisibleAgentEnrollments({ limit: 1, fetchPage });

    expect(fetchPage).toHaveBeenCalledTimes(MAX_ENROLLMENT_SCAN_PAGES);
    expect(fetchPage.mock.calls[0]).toEqual([0, ENROLLMENT_PAGE_SIZE - 1]);
    expect(fetchPage.mock.calls.at(-1)).toEqual([
      MAX_ENROLLMENT_SCAN_ROWS - ENROLLMENT_PAGE_SIZE,
      MAX_ENROLLMENT_SCAN_ROWS - 1
    ]);
    expect(result.rows).toEqual([]);
    expect(result.retiredCount).toBe(MAX_ENROLLMENT_SCAN_ROWS);
    expect(result.retiredCountIsExact).toBe(false);
    expect(result.scanLimitReached).toBe(true);
  });
});
