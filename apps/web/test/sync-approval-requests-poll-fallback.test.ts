import { describe, expect, it } from "vitest";
import {
  HUB_POLL_FALLBACK_INTERVAL_MS,
  POLL_FALLBACK_INVALIDATION_MAP,
  SYNC_INVALIDATION_MAP,
  dashboardPollFallbackInterval
} from "../lib/sync/sync-map";

// approval_requests is the load-bearing binding queue. Before this change it was realtime-broadcast
// ONLY, so a silently dropped workspace channel froze the pending queue. It now ALSO carries a poll
// fallback: realtime stays the fast path, and a dead channel degrades to a bounded poll rather than a
// freeze. These pin both halves of that contract so a future edit cannot quietly drop either one.

describe("approval_requests poll fallback", () => {
  it("is present in the poll-fallback map and routes the approvals domain", () => {
    expect(POLL_FALLBACK_INVALIDATION_MAP.approval_requests).toBeDefined();
    expect(POLL_FALLBACK_INVALIDATION_MAP.approval_requests).toContain("approvals");
  });

  it("makes the approvals dashboard poll on a bounded interval", () => {
    expect(dashboardPollFallbackInterval("approvals")).toBe(HUB_POLL_FALLBACK_INTERVAL_MS);
    expect(dashboardPollFallbackInterval("approvals")).toBeGreaterThan(0);
  });

  it("polls every domain the fallback entry targets", () => {
    for (const domain of POLL_FALLBACK_INVALIDATION_MAP.approval_requests ?? []) {
      expect(dashboardPollFallbackInterval(domain)).toBeGreaterThan(0);
    }
  });

  it("keeps realtime as the primary path (still in the realtime invalidation map)", () => {
    // The dual role is the whole point: realtime for latency, poll only as the safety net.
    expect(SYNC_INVALIDATION_MAP.approval_requests).toBeDefined();
    expect(SYNC_INVALIDATION_MAP.approval_requests).toContain("approvals");
  });

  it("does not turn on polling for unrelated domains (receipts stays realtime-only)", () => {
    expect(dashboardPollFallbackInterval("receipts")).toBe(false);
  });
});
