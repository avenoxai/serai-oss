import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  APPROVALS_SYNC_DOWN_MESSAGE,
  ApprovalsSyncBanner,
  shouldShowApprovalsSyncBanner
} from "../app/app/approvals/approvals-sync-banner";
import { HubSyncStatusProvider } from "../components/app-shell/hub-sync-status-context";
import type { HubSyncStatus } from "../lib/sync/use-hub-sync";

function renderBanner(status: HubSyncStatus): string {
  return renderToString(
    createElement(HubSyncStatusProvider, { value: status, children: createElement(ApprovalsSyncBanner) })
  );
}

describe("shouldShowApprovalsSyncBanner", () => {
  it.each<[HubSyncStatus, boolean]>([
    ["live", false],
    ["degraded", true],
    ["unavailable", true]
  ])("status=%s -> show=%s", (status, expected) => {
    // The banner shows whenever realtime is NOT live: "degraded" is the dropped/errored channel
    // (the exact freeze case) and "unavailable" is no realtime client — both ride the poll fallback.
    expect(shouldShowApprovalsSyncBanner(status)).toBe(expected);
  });
});

describe("APPROVALS_SYNC_DOWN_MESSAGE", () => {
  it("is honest about degradation and the poll fallback", () => {
    expect(APPROVALS_SYNC_DOWN_MESSAGE).toMatch(/unavailable/i);
    expect(APPROVALS_SYNC_DOWN_MESSAGE).toMatch(/poll/i);
    expect(APPROVALS_SYNC_DOWN_MESSAGE).toMatch(/stale/i);
  });
});

describe("ApprovalsSyncBanner (context-driven render)", () => {
  it("renders the banner with a status role when realtime is unavailable", () => {
    const html = renderBanner("unavailable");
    expect(html).toContain(APPROVALS_SYNC_DOWN_MESSAGE);
    expect(html).toContain('role="status"');
  });

  it("renders the banner when realtime is degraded (dropped channel)", () => {
    expect(renderBanner("degraded")).toContain(APPROVALS_SYNC_DOWN_MESSAGE);
  });

  it("renders nothing when realtime is live", () => {
    const html = renderBanner("live");
    expect(html).toBe("");
    expect(html).not.toContain(APPROVALS_SYNC_DOWN_MESSAGE);
  });

  it("degrades safe to showing the banner when rendered outside a provider", () => {
    // Context default is "unavailable", so a misplaced banner errs toward honesty, not a false "live".
    const html = renderToString(createElement(ApprovalsSyncBanner));
    expect(html).toContain(APPROVALS_SYNC_DOWN_MESSAGE);
  });
});
