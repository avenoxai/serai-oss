import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScratchpadPageClient, ScratchpadPageView, STATUS_FACETS, scratchpadStatusParam } from "../app/app/scratchpad/page-client";
import { scratchpadApiForTests } from "../lib/query/scratchpad";
import type { ScratchpadDashboard, ScratchpadKindStats } from "../lib/dao/scratchpad";
import { groupScratchpadListItems } from "../lib/scratchpad-projection";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

type ScratchpadNoteFixture = ScratchpadDashboard["notes"][number];

function note(overrides: Partial<ScratchpadNoteFixture>): ScratchpadNoteFixture {
  return {
    id: "scratchpad_note",
    face: "scratchpad",
    surface: "codex",
    runtimeFamily: "coding-agent",
    kind: "friction",
    area: "web",
    severity: "low",
    status: "open",
    title: "Scratchpad fixture note",
    labels: [],
    occurrenceCount: 1,
    firstSeenAt: "2026-06-12T08:00:00.000Z",
    lastSeenAt: "2026-06-12T09:15:30.000Z",
    reporterActorIds: ["agent_codex"],
    reporterSurfaces: ["codex"],
    relatedNoteIds: [],
    createdAt: "2026-06-12T08:00:00.000Z",
    updatedAt: "2026-06-12T09:15:30.000Z",
    ...overrides
  };
}

function dashboard(notes: ScratchpadNoteFixture[]): ScratchpadDashboard {
  const groups = groupScratchpadListItems(notes);
  const byKind: ScratchpadKindStats = {
    friction: 0,
    bug: 0,
    improvement: 0,
    idea: 0,
    praise: 0
  };
  for (const group of groups) byKind[group.canonical.kind] += 1;
  return {
    source: "demo",
    stats: {
      total: groups.length,
      open: groups.filter((group) => group.canonical.status === "open").length,
      occurrences: groups.reduce((total, group) => total + group.canonical.occurrenceCount, 0),
      byKind
    },
    notes,
    groups
  };
}

const VIEW_FILTERS = {
  kindFacet: "all" as const,
  faceFacet: "all" as const,
  labelFacet: "all" as const,
  onKindFacetChange: () => undefined,
  onFaceFacetChange: () => undefined,
  onLabelFacetChange: () => undefined
};

describe("ScratchpadPageClient", () => {
  it("renders first and last seen timestamps with full ISO hover titles", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "scratchpad", dashboard([
      note({ id: "scratchpad_note_timestamp", title: "Loading state felt blank" })
    ]));

    const html = renderWithHubProviders(createElement(ScratchpadPageClient), { client });

    expect(html).toContain("Loading state felt blank");
    expect(html).toContain('aria-label="Finding status"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>active<\/button>/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>all<\/button>/);
    expect(html).toContain('title="2026-06-12T08:00:00.000Z"');
    expect(html).toContain('title="2026-06-12T09:15:30.000Z"');
  });

  it("keeps every kind distinct in stats and kind facets", () => {
    const data = dashboard([
      note({ id: "scratchpad_friction", kind: "friction", title: "Slow approval gate" }),
      note({ id: "scratchpad_bug", kind: "bug", title: "Webhook replay failed" }),
      note({ id: "scratchpad_improvement", kind: "improvement", title: "Batch review" }),
      note({ id: "scratchpad_idea", kind: "idea", title: "Compact review filter" })
    ]);

    const html = renderToString(createElement(ScratchpadPageView, {
      dashboard: data,
      ...VIEW_FILTERS
    }));

    expect(html).toContain("Friction");
    expect(html).toContain("Bugs");
    expect(html).toContain("Improvements");
    expect(html).toContain("Ideas");
  });

  it("narrows canonical rows by kind, face, and label facets", () => {
    const data = dashboard([
      note({
        id: "scratchpad_bug",
        kind: "bug",
        face: "tool-issue",
        labels: ["reliability"],
        title: "Webhook replay failed"
      }),
      note({
        id: "scratchpad_idea",
        kind: "idea",
        face: "scratchpad",
        labels: ["ux"],
        title: "Add a compact review filter"
      })
    ]);

    const toolHtml = renderToString(createElement(ScratchpadPageView, {
      dashboard: data,
      ...VIEW_FILTERS,
      kindFacet: "bug",
      faceFacet: "tool-issue",
      labelFacet: "reliability"
    }));
    expect(toolHtml).toContain("Webhook replay failed");
    expect(toolHtml).not.toContain("Add a compact review filter");

    const emptyHtml = renderToString(createElement(ScratchpadPageView, {
      dashboard: data,
      ...VIEW_FILTERS,
      kindFacet: "praise"
    }));
    expect(emptyHtml).toContain("No canonical scratchpad groups match the selected kind, face, and label facets.");
  });

  it("shows canonical recurrence evidence and retains folded duplicate records", () => {
    const canonical = note({
      id: "scratchpad_canonical",
      title: "Repeated timeout",
      labels: ["reliability"],
      occurrenceCount: 2,
      reporterActorIds: ["agent-one"]
    });
    const duplicate = note({
      id: "scratchpad_duplicate",
      duplicateOfId: canonical.id,
      title: "Timeout from Hermes",
      labels: ["operator-experience"],
      occurrenceCount: 3,
      reporterActorIds: ["agent-two"],
      reporterSurfaces: ["hermes"],
      surface: "hermes",
      lastSeenAt: "2026-06-13T09:15:30.000Z",
      updatedAt: "2026-06-13T09:15:30.000Z"
    });

    const html = renderToString(createElement(ScratchpadPageView, {
      dashboard: dashboard([canonical, duplicate]),
      ...VIEW_FILTERS
    })).replace(/<!-- -->/g, "");

    expect(html).toContain("Repeated timeout");
    expect(html).toContain("5");
    expect(html).toContain("2 reporters");
    expect(html).toContain("codex, hermes");
    expect(html).toContain("1 folded duplicate record");
    expect(html).toContain("Timeout from Hermes");
    expect(html).toContain("operator-experience");
  });
});


describe("scratchpad status facet wiring", () => {
  it("presses the selected non-default facet instead of active", () => {
    const html = renderToString(createElement(ScratchpadPageView, {
      dashboard: dashboard([note({ id: "scratchpad_history", status: "resolved", title: "Closed finding" })]),
      ...VIEW_FILTERS,
      statusFacet: "all" as const
    }));

    expect(html).toMatch(/aria-pressed="true"[^>]*>all<\/button>/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>active<\/button>/);
    expect(html).toContain("Closed finding");
  });

  // Pins the mapping that turns a facet click into a different request. Inverting it
  // (or narrowing which facets travel) makes the facet bar decorative: the highlight
  // moves, the table does not.
  it.each(STATUS_FACETS.filter((facet) => facet !== "active"))("sends the %s facet as a request param", (facet) => {
    expect(scratchpadStatusParam(facet)).toBe(facet);
  });

  it("omits the param for the active default rather than sending a redundant one", () => {
    expect(scratchpadStatusParam("active")).toBeUndefined();
  });

  it("serialises a non-active facet into the scratchpad request", () => {
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    expect(scratchpadApiForTests.scratchpadUrl(scope, { status: "all" })).toContain("status=all");
    expect(scratchpadApiForTests.scratchpadUrl(scope, { status: "resolved" })).toContain("status=resolved");
    expect(scratchpadApiForTests.scratchpadUrl(scope, { status: undefined })).not.toContain("status=");
  });
});
