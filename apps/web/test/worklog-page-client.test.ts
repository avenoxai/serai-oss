import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorklogPageView } from "../app/app/worklog/page-client";
import type { WorklogDashboard, WorklogTimelineEntry } from "../lib/dao/worklog";

function entry(overrides: Partial<WorklogTimelineEntry>): WorklogTimelineEntry {
  return {
    id: "worklog_entry",
    kind: "decision",
    title: "Default worklog entry",
    summary: "A concise direction summary.",
    actorId: "agent_codex",
    actorLabel: "Codex",
    surface: "codex",
    scope: "project",
    projectId: "proj_serai",
    refs: {},
    recordedAt: "2026-07-06T12:00:00.000Z",
    createdAt: "2026-07-06T12:00:00.000Z",
    relativeAge: "5m ago",
    ...overrides
  };
}

function dashboard(entries: WorklogTimelineEntry[], overrides: Partial<WorklogDashboard> = {}): WorklogDashboard {
  return {
    source: "demo",
    kind: null,
    limit: 50,
    total: entries.length,
    hasMore: false,
    entries,
    ...overrides
  };
}

describe("WorklogPageView", () => {
  it("renders entries newest-first with kind, actor, scope, age, and refs", () => {
    const data = dashboard([
      entry({
        id: "entry_new",
        kind: "milestone",
        title: "Newest milestone",
        summary: "The worklog web timeline shipped.",
        refs: { tasks: ["task_web_lane"], links: ["https://example.com/worklog"] },
        relativeAge: "2m ago"
      }),
      entry({
        id: "entry_old",
        kind: "decision",
        title: "Older decision",
        summary: "Keep the page read-only for v1.",
        refs: { commits: ["abc123"] },
        relativeAge: "1h ago"
      })
    ]);

    const html = renderToString(
      createElement(WorklogPageView, {
        dashboard: data,
        facet: "all",
        limit: 50,
        onFacetChange: () => undefined,
        onLoadMore: () => undefined
      })
    ).replaceAll("<!-- -->", "");

    expect(html.indexOf("Newest milestone")).toBeLessThan(html.indexOf("Older decision"));
    expect(html).toContain("milestone");
    expect(html).toContain("decision");
    expect(html).toContain("Codex");
    expect(html).toContain("project");
    expect(html).toContain("2m ago");
    expect(html).toContain("task:task_web_lane");
    expect(html).toContain("commit:abc123");
    expect(html).toContain("https://example.com/worklog");
  });

  it("marks the active kind filter and renders the empty hub log copy", () => {
    const html = renderToString(
      createElement(WorklogPageView, {
        dashboard: dashboard([], { kind: "direction" }),
        facet: "direction",
        limit: 50,
        onFacetChange: () => undefined,
        onLoadMore: () => undefined
      })
    ).replaceAll("<!-- -->", "");

    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("The worklog captures decisions, milestones, and direction changes. Add one with");
    expect(html).toContain("hub log");
  });

  it("shows load-more affordance when the page is capped below total", () => {
    const html = renderToString(
      createElement(WorklogPageView, {
        dashboard: dashboard([entry({ id: "entry_visible" })], { total: 75, hasMore: true }),
        facet: "all",
        limit: 50,
        onFacetChange: () => undefined,
        onLoadMore: () => undefined
      })
    ).replaceAll("<!-- -->", "");

    expect(html).toContain("Showing 1 of 75 entries.");
    expect(html).toContain("Load more");
  });

  it("keeps an explicit older-history fallback when the web cap is reached", () => {
    const html = renderToString(
      createElement(WorklogPageView, {
        dashboard: dashboard([entry({ id: "entry_visible" })], { limit: 200, total: 260, hasMore: true }),
        facet: "all",
        limit: 200,
        onFacetChange: () => undefined,
        onLoadMore: () => undefined
      })
    ).replaceAll("<!-- -->", "");

    expect(html).toContain("Newest 200 entries shown");
    expect(html).toContain("hub worklog --since &lt;ISO timestamp&gt; --json");
    expect(html).not.toContain("Load more");
  });
});
