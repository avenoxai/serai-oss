import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { runEventKinds, type RunEventKind, type RunTimeline, type RunTimelineItem } from "@serai/core";
import { RunHistory } from "../app/app/activity/run-history";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

function zeroCounts(overrides: Partial<Record<RunEventKind, number>> = {}): Record<RunEventKind, number> {
  const counts = Object.fromEntries(runEventKinds.map((kind) => [kind, 0])) as Record<RunEventKind, number>;
  return { ...counts, ...overrides };
}

function item(overrides: Partial<RunTimelineItem> & Pick<RunTimelineItem, "id" | "runId">): RunTimelineItem {
  return {
    source: "run_event",
    sequence: 1,
    occurredAt: "2026-09-05T10:00:00.000Z",
    eventType: "ToolRequested",
    safePayload: {},
    ...overrides
  };
}

function timeline(overrides: Partial<RunTimeline> = {}): RunTimeline {
  return {
    generatedAt: "2026-09-05T12:00:00.000Z",
    workspaceId: "ws-test",
    projectId: "proj-test",
    items: [],
    cursors: {},
    counts: zeroCounts(),
    truncated: false,
    ...overrides
  };
}

// The workspace dashboard is where the Agent column resolves ids to names; History reuses that
// cached payload rather than adding an endpoint.
function seedActors(client: ReturnType<typeof createTestQueryClient>) {
  seedDashboard(client, "workspace", {
    source: "supabase",
    workspace: { id: "ws-test", name: "Test Workspace", slug: "test" },
    projects: [],
    actors: [
      { id: "agent_codex", displayName: "Codex Lane", surface: "codex", connectionMode: "cli", path: "~/serai", status: "primary" },
      { id: "agent_cc", displayName: "Claude Code Lane", surface: "claude-code", connectionMode: "cli", path: "~/serai", status: "ready" }
    ],
    members: [],
    keyRecords: [],
    encryptionPolicy: []
  });
}

const twoActorTimeline = () =>
  timeline({
    items: [
      item({
        id: "evt_1",
        runId: "run_alpha",
        sequence: 1,
        eventType: "RunStarted",
        actorId: "agent_codex",
        surface: "codex",
        title: "Codex lane",
        safePayload: { title: "Refactor the orphan walk" },
        occurredAt: "2026-09-05T10:00:00.000Z"
      }),
      item({
        id: "evt_2",
        runId: "run_beta",
        sequence: 4,
        actorId: "agent_cc",
        surface: "claude-code",
        toolName: "github.push_branch",
        occurredAt: "2026-09-05T10:05:00.000Z"
      })
    ],
    cursors: { latestSequence: 4, latestOccurredAt: "2026-09-05T10:05:00.000Z" },
    counts: zeroCounts({ RunStarted: 1, ToolRequested: 1 })
  });

describe("RunHistory attribution columns", () => {
  it("names both agents behind interleaved rows using the workspace identities", () => {
    const client = createTestQueryClient();
    seedActors(client);

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }), { client });

    expect(html).toContain("Codex Lane");
    expect(html).toContain("Claude Code Lane");
    // The raw ids stay available for correlation (title attribute), but the cell reads as a name.
    expect(html).toContain('title="agent_codex"');
    expect(html).toContain('title="agent_cc"');
  });

  it("renders an Agent column header alongside the existing timeline columns", () => {
    const client = createTestQueryClient();
    seedActors(client);

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }), { client });

    for (const header of ["Run", "Run seq", "Agent", "Event", "Tool", "Status", "Receipt", "Occurred"]) {
      expect(html).toContain(`>${header}<`);
    }
  });

  it("falls back to the raw actor id when the identity is not in the workspace directory", () => {
    const client = createTestQueryClient();
    seedActors(client);
    const data = timeline({
      items: [item({ id: "evt_ghost", runId: "run_gamma", actorId: "agent_not_enrolled" })],
      counts: zeroCounts({ ToolRequested: 1 })
    });

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: data }), { client });

    expect(html).toContain("agent_not_enrolled");
  });

  it("still renders every row when the identity directory has not loaded", () => {
    // No workspace dashboard seeded: attribution degrades to ids instead of erroring the table.
    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }));

    expect(html).toContain("agent_codex");
    expect(html).toContain("agent_cc");
    expect(html).not.toContain("Codex Lane");
  });

  it("marks an event that carries no actor id as unattributed rather than blank", () => {
    const client = createTestQueryClient();
    seedActors(client);
    const data = timeline({
      items: [item({ id: "evt_anon", runId: "run_delta" })],
      counts: zeroCounts({ ToolRequested: 1 })
    });

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: data }), { client });

    expect(html).toContain("unattributed");
  });
});

describe("RunHistory run column", () => {
  it("links each row to that run's own history view", () => {
    const client = createTestQueryClient();
    seedActors(client);

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }), { client });

    expect(html).toContain('href="/activity?view=history&amp;runId=run_alpha"');
    expect(html).toContain('href="/activity?view=history&amp;runId=run_beta"');
  });

  it("names a run by its title when the page carries the run's RunStarted payload", () => {
    const client = createTestQueryClient();
    seedActors(client);

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }), { client });

    expect(html).toContain("Refactor the orphan walk");
  });

  it("falls back to a short run id for a run whose RunStarted event is outside the page", () => {
    const client = createTestQueryClient();
    seedActors(client);
    const data = timeline({
      items: [item({ id: "evt_mid", runId: "0b9c1d2e-3f45-4a67-89bc-def012345678", sequence: 12 })],
      counts: zeroCounts({ ToolRequested: 1 })
    });

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: data }), { client });

    expect(html).toContain("0b9c1d2e…");
    expect(html).toContain('title="0b9c1d2e-3f45-4a67-89bc-def012345678"');
  });
});

describe("RunHistory sequence labelling", () => {
  it("labels the sequence as per-run instead of implying a global order", () => {
    const client = createTestQueryClient();
    seedActors(client);

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: twoActorTimeline() }), { client });

    expect(html).toContain("Run seq");
    expect(html).toContain("Position within its own run, not a global order");
    expect(html).toContain("Each run counts its own events");
  });

  it("reports the paged window, not a head sequence, for a multi-run page", () => {
    const client = createTestQueryClient();
    seedActors(client);
    const data = { ...twoActorTimeline(), truncated: true, counts: zeroCounts({ ToolRequested: 40 }) };

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: data }), { client });

    expect(html).toContain("newest 2 of 40");
    expect(html).not.toContain("latest #");
  });

  it("keeps the run's own head sequence in the badge when the page is scoped to one run", () => {
    const client = createTestQueryClient();
    seedActors(client);
    const data = { ...twoActorTimeline(), runId: "run_alpha" };

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: data }), { client });

    expect(html).toContain("latest #4");
  });
});

describe("RunHistory empty state", () => {
  it("renders a partial cached timeline payload instead of throwing on a missing counts map", () => {
    // The dashboard cache can hold an envelope written by an older client (or a fixture) without
    // every field; the surface must degrade, not crash the whole Activity page.
    const partial = { items: [], cursors: { latestSequence: 0 } } as unknown as RunTimeline;

    const html = renderWithHubProviders(createElement(RunHistory, { timeline: partial }));

    expect(html).toContain("No run events in scope.");
    expect(html).toContain("0 events");
  });

  it("spans the empty message across every column", () => {
    const html = renderWithHubProviders(createElement(RunHistory, { timeline: timeline() }));

    expect(html).toContain("No run events in scope.");
    // The table now carries Run + Agent alongside the original six columns.
    expect(html).toContain('colSpan="8"');
  });
});
