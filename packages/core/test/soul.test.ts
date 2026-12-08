import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  createSoulProfile,
  listSoulEventsForProfile,
  listSoulProfilesForScope,
  recordSoulEvolutionEvent,
  renderSoulInjection,
  resolveSoulContext
} from "../src/soul.js";
import * as soulModule from "../src/soul.js";
import { sha256 } from "../src/receipt.js";
import type { HubDataset, SoulProfile } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("resolveSoulContext", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the active global Soul profile for a project when no project override exists", () => {
    const dataset = createDemoDataset();
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    expect(soul.profile?.id).toBe("soul_echo");
    expect(soul.injection.enabled).toBe(true);
    expect(soul.policy.optional).toBe(true);
    expect(soul.policy.separateFromMemory).toBe(true);
    expect(soul.policy.separateFromSkills).toBe(true);
  });

  it("project-scoped active profiles override workspace-global profiles", () => {
    const dataset = createDemoDataset();
    dataset.soulProfiles.push({
      ...dataset.soulProfiles[0]!,
      id: "soul_project",
      scope: "project",
      projectId: "proj_serai",
      name: "Project Soul",
      updatedAt: "2026-05-17T13:00:00.000Z"
    });

    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    expect(soul.profile?.id).toBe("soul_project");
  });

  it("does not inject when the lifecycle is not enabled by the profile mode", () => {
    const dataset = createDemoDataset();
    dataset.soulProfiles[0]!.injectionMode = "session-start";
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      lifecycle: "compaction"
    });

    expect(soul.profile?.id).toBe("soul_echo");
    expect(soul.injection.enabled).toBe(false);
  });

  it("honors appliesToSurfaces when selecting a profile", () => {
    const dataset = createDemoDataset();
    dataset.soulProfiles[0]!.appliesToSurfaces = ["hermes"];
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    expect(soul.profile).toBeUndefined();
    expect(soul.injection.enabled).toBe(false);
  });

  it("renders a prompt-safe injection block when enabled", () => {
    const dataset = createDemoDataset();
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    const rendered = renderSoulInjection(soul);
    expect(rendered).toContain("# Soul: Echo");
    expect(rendered).toContain("Boundaries:");
    expect(rendered).toContain("Recent evolution:");
    expect(rendered).toContain("never overrides");
  });

  // ctx-audit-v1 P3c: the body and evolution summaries are agent-written and unbounded,
  // and the soul block is the first soft block the frame budget drops — uncapped, a fat
  // Soul evicted itself whole. Render must trim the two unbounded fields instead.
  it("trims an oversized body at the render cap with a recovery marker, leaving short bodies byte-identical", () => {
    const dataset = createDemoDataset();
    const short = resolveSoulContext(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    const shortBody = short.profile!.body;
    expect(renderSoulInjection(short)).toContain(shortBody);

    dataset.soulProfiles = dataset.soulProfiles.map((profile) =>
      profile.id === short.profile!.id ? { ...profile, body: "persona texture ".repeat(1000) } : profile
    );
    const fat = resolveSoulContext(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    const rendered = renderSoulInjection(fat);
    expect(rendered).toContain("[body trimmed — full profile via hub souls show]");
    expect(rendered.length).toBeLessThan(fat.profile!.body.length);
    // The surviving prefix is the body's own prefix — deterministic truncation, no rewriting.
    expect(fat.profile!.body.startsWith("persona texture")).toBe(true);
    expect(rendered).toContain("persona texture");
  });

  it("caps each recent-evolution summary line independently", () => {
    const dataset = createDemoDataset();
    const base = resolveSoulContext(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    dataset.soulEvents.push({
      id: "soul_event_sprawl",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      ownerId: base.profile!.ownerId,
      profileId: base.profile!.id,
      eventType: "agent-reflection",
      summary: `sprawling reflection ${"x".repeat(2000)}`,
      sourceReceiptIds: [],
      createdAt: "2026-07-01T00:00:00.000Z"
    });
    const soul = resolveSoulContext(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    const rendered = renderSoulInjection(soul);
    const sprawlLine = rendered.split("\n").find((line) => line.includes("sprawling reflection"));
    expect(sprawlLine).toBeDefined();
    expect(sprawlLine!.length).toBeLessThan(300);
    expect(sprawlLine!.endsWith("…")).toBe(true);
  });

  // P0.R4: the seeded always-on Echo persona must resolve and render for the
  // claude-code surface (the operator's headline want), not only codex. This
  // pins the resolution the harness SessionStart injection now surfaces.
  it("resolves and renders the always-on Echo persona for the claude-code surface", () => {
    const dataset = createDemoDataset();
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "claude-code"
    });

    expect(soul.profile?.id).toBe("soul_echo");
    expect(soul.injection.enabled).toBe(true);
    expect(soul.injection.mode).toBe("always");
    expect(renderSoulInjection(soul)).toContain("# Soul: Echo");
  });
});

describe("Soul profile writes", () => {
  it("creates a write-risk planned receipt for a new Soul profile", () => {
    const dataset = createDemoDataset();
    const result = createSoulProfile({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Builder Mode",
      summary: "A focused project persona.",
      body: "Keep answers crisp and operational.",
      status: "draft",
      injectionMode: "session-start"
    });

    expect(result.profile.id).toMatch(UUID_PATTERN);
    expect(result.profile.scope).toBe("project");
    expect(result.profile.ownerId).toBe("user_avenox");
    expect(result.profile.visibility).toBe("project");
    expect(result.receipt.toolName).toBe("hub_create_soul_profile");
    expect(result.receipt.riskLevel).toBe("write");
    expect(result.receipt.status).toBe("planned");
  });

  it("refuses to create a second Soul profile with the same name in the same scope", () => {
    const dataset = createDemoDataset();
    const base = {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Duplicate Probe",
      summary: "First profile.",
      body: "First body."
    };
    const first = createSoulProfile(base);
    dataset.soulProfiles.push(first.profile);
    const before = dataset.soulProfiles.length;

    expect(() => createSoulProfile({ ...base, summary: "Second profile." })).toThrow(
      new RegExp(`Soul profile already exists in this scope: Duplicate Probe \\(id ${first.profile.id}`)
    );
    expect(dataset.soulProfiles).toHaveLength(before);

    // The same name at the other scope is a different natural key.
    expect(() => createSoulProfile({ ...base, projectId: undefined })).not.toThrow();
  });

  it("blocks read-only actors from creating Soul profiles", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createSoulProfile({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        name: "Viewer Soul",
        summary: "Read-only actors must not create persona profiles.",
        body: "This would be a durable write."
      })
    ).toThrow(/Creating Soul profiles requires a write-capable agent identity/);
  });

  it("records receipt-backed evolution events", () => {
    const dataset = createDemoDataset();
    const result = recordSoulEvolutionEvent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      profileId: "soul_echo",
      eventType: "human-note",
      summary: "Prefer concise closeouts.",
      sourceReceiptIds: ["receipt_context"]
    });

    expect(result.event.id).toMatch(UUID_PATTERN);
    expect(result.event.ownerId).toBe("user_avenox");
    expect(result.event.eventType).toBe("human-note");
    expect(result.event.sourceReceiptIds).toEqual(["receipt_context"]);
    expect(result.receipt.toolName).toBe("hub_record_soul_event");
  });

  it("blocks read-only actors from recording Soul evolution events", () => {
    const dataset = createDemoDataset();
    expect(() =>
      recordSoulEvolutionEvent({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        profileId: "soul_echo",
        eventType: "agent-reflection",
        summary: "Viewer actors must not inject Soul continuity."
      })
    ).toThrow(/Recording Soul evolution events requires a write-capable agent identity/);
  });

  it("rejects profile ids outside the caller's Soul scope", () => {
    const dataset = createDemoDataset();
    dataset.workspaces.push({
      id: "ws_other",
      ownerId: "user_avenox",
      slug: "other",
      name: "Other Workspace",
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    dataset.soulProfiles.push({
      ...dataset.soulProfiles[0]!,
      id: "soul_other",
      workspaceId: "ws_other",
      scope: "global",
      projectId: undefined,
      name: "Foreign Soul"
    });

    expect(() =>
      recordSoulEvolutionEvent({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        profileId: "soul_other",
        eventType: "agent-reflection",
        summary: "Foreign profile ids must not supply owner scope."
      })
    ).toThrow(/Soul profile soul_other not found in scope/);
  });

  it("scopes profile event reads to the profile workspace", () => {
    const dataset = createDemoDataset();
    dataset.soulEvents.push({
      id: "soul_event_foreign",
      workspaceId: "ws_other",
      scope: "global",
      ownerId: "user_other",
      profileId: "soul_echo",
      actorId: "agent_other",
      eventType: "agent-reflection",
      summary: "Foreign workspace event must not render in Echo.",
      sourceReceiptIds: [],
      createdAt: "2026-05-17T13:00:00.000Z"
    });

    const events = listSoulEventsForProfile(dataset, "soul_echo", 10);

    expect(events.map((event) => event.id)).not.toContain("soul_event_foreign");
  });

  it.each([
    [2, 2],
    [1.9, 1],
    [0, 0],
    [-1, 0],
    [-1000, 0]
  ])("returns the newest events for limit %s as a page of %s, never a tail-trimmed list", (limit, expected) => {
    const dataset = createDemoDataset();
    const template = dataset.soulEvents[0]!;
    dataset.soulEvents = ["a", "b", "c"].map((suffix, index) => ({
      ...template,
      id: `soul_event_limit_${suffix}`,
      profileId: "soul_echo",
      createdAt: `2026-05-17T1${index}:00:00.000Z`
    }));

    const events = listSoulEventsForProfile(dataset, "soul_echo", limit);

    expect(events.map((event) => event.id)).toEqual(["soul_event_limit_c", "soul_event_limit_b", "soul_event_limit_a"].slice(0, expected));
    const context = resolveSoulContext(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "claude-code", limit });
    // The injected context pages its recent events through the same helper.
    expect(context.profile?.id).toBe("soul_echo");
    expect(context.recentEvents.map((event) => event.id)).toEqual(events.map((event) => event.id));
  });

  it.each([Number.NaN, Infinity, -Infinity])("uses the six-event default for a nonfinite bound %s", (limit) => {
    const dataset = createDemoDataset();
    const template = dataset.soulEvents[0]!;
    dataset.soulEvents = Array.from({ length: 8 }, (_, index) => ({
      ...template, id: `soul_nonfinite_${index}`, profileId: "soul_echo",
      createdAt: `2026-05-17T12:00:0${index}.000Z`
    }));
    expect(listSoulEventsForProfile(dataset, "soul_echo", limit).map((event) => event.id)).toEqual(
      [7, 6, 5, 4, 3, 2].map((index) => `soul_nonfinite_${index}`)
    );
  });

  it("lists global and project scoped profiles together", () => {
    const dataset = createDemoDataset();
    dataset.soulProfiles.push({
      ...dataset.soulProfiles[0]!,
      id: "soul_project",
      scope: "project",
      projectId: "proj_serai",
      name: "Project Soul"
    });

    const profiles = listSoulProfilesForScope(dataset, "ws_demo", "proj_serai");
    expect(profiles.map((profile) => profile.id)).toEqual(["soul_project", "soul_echo"]);
  });
});

describe("recordSoulEvolutionEvent demo-default resolution", () => {
  // The CLI (`soul-event` without --resourceId) and the MCP tool (profileId omitted) send the demo
  // sentinel "soul_echo". In a real workspace that id does not exist, so the hub resolves the active
  // profile instead: project-scoped first, then global, newest first.
  const DEMO_ID = "soul_echo";
  const NOW = "2026-10-03T00:00:00.000Z";

  function realWorkspaceDataset(profiles: Array<Partial<SoulProfile> & Pick<SoulProfile, "id">>): HubDataset {
    const dataset = createDemoDataset();
    const template = dataset.soulProfiles.find((profile) => profile.id === DEMO_ID)!;
    dataset.soulProfiles = profiles.map((profile) => ({
      ...template,
      scope: "global" as const,
      projectId: undefined,
      status: "active" as const,
      createdAt: NOW,
      updatedAt: NOW,
      ...profile
    }));
    dataset.soulEvents = [];
    return dataset;
  }

  function record(dataset: HubDataset, profileId = DEMO_ID) {
    return recordSoulEvolutionEvent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      profileId,
      eventType: "agent-reflection",
      summary: "Resolution fixture."
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exports the demo sentinel the CLI and MCP defaults send", () => {
    expect(soulModule.DEMO_SOUL_PROFILE_ID).toBe("soul_echo");
  });

  it.each([
    {
      label: "the project-scoped active profile wins over a global one",
      profiles: [
        { id: "soul_global", scope: "global" as const, updatedAt: "2026-10-02T00:00:00.000Z" },
        { id: "soul_project", scope: "project" as const, projectId: "proj_serai", updatedAt: "2026-09-01T00:00:00.000Z" }
      ],
      expected: "soul_project"
    },
    {
      label: "only a global active profile resolves",
      profiles: [{ id: "soul_global_only", scope: "global" as const }],
      expected: "soul_global_only"
    },
    {
      label: "the newest active profile wins within a scope, inactive ones are skipped",
      profiles: [
        { id: "soul_old", updatedAt: "2026-08-01T00:00:00.000Z" },
        { id: "soul_new", updatedAt: "2026-09-30T00:00:00.000Z" },
        { id: "soul_draft_newest", status: "draft" as const, updatedAt: "2026-10-01T00:00:00.000Z" }
      ],
      expected: "soul_new"
    },
    {
      label: "a profile limited to other surfaces still resolves (no surface filter)",
      profiles: [{ id: "soul_codex_only", appliesToSurfaces: ["codex" as const] }],
      expected: "soul_codex_only"
    }
  ])("resolves the demo sentinel to the active profile: $label", ({ profiles, expected }) => {
    const result = record(realWorkspaceDataset(profiles));
    expect(result.event.profileId).toBe(expected);
    expect(result.event.ownerId).toBe("user_avenox");
    // The receipt binds the resolved id, never the sentinel.
    const receiptInput = { eventType: "agent-reflection", summary: "Resolution fixture.", sourceReceiptIds: [] };
    expect(result.receipt.inputHash).toBe(sha256({ profileId: expected, ...receiptInput }));
    expect(result.receipt.inputHash).not.toBe(sha256({ profileId: DEMO_ID, ...receiptInput }));
  });

  it("names --resourceId / profileId and lists in-scope profiles when none is active", () => {
    const dataset = realWorkspaceDataset([
      { id: "soul_draft", status: "draft" },
      { id: "soul_disabled", status: "disabled", scope: "project", projectId: "proj_serai" }
    ]);
    expect(() => record(dataset)).toThrow(
      "No active Soul profile in scope for workspace ws_demo; pass --resourceId (CLI) or profileId (MCP). " +
      "In-scope profiles: soul_disabled (disabled), soul_draft (draft)"
    );
  });

  it("caps the in-scope listing at five ids and says none when the scope is empty", () => {
    const many = realWorkspaceDataset(
      Array.from({ length: 7 }, (_unused, index) => ({ id: `soul_draft_${index}`, status: "draft" as const, updatedAt: `2026-09-0${index + 1}T00:00:00.000Z` }))
    );
    expect(() => record(many)).toThrow(/In-scope profiles: soul_draft_6 \(draft\), soul_draft_5 \(draft\), soul_draft_4 \(draft\), soul_draft_3 \(draft\), soul_draft_2 \(draft\)$/);
    expect(() => record(realWorkspaceDataset([]))).toThrow(/In-scope profiles: none$/);
  });

  it("keeps the not-found error for an explicit unknown id (no silent fallback)", () => {
    const dataset = realWorkspaceDataset([{ id: "soul_active" }]);
    expect(() => record(dataset, "soul_typo")).toThrow(/Soul profile soul_typo not found in scope/);
  });

  it("records against soul_echo directly in the demo dataset", () => {
    const result = record(createDemoDataset());
    expect(result.event.profileId).toBe(DEMO_ID);
  });

  it("does not resolve outside the caller's workspace", () => {
    const dataset = realWorkspaceDataset([{ id: "soul_foreign", workspaceId: "ws_other" }]);
    expect(() => record(dataset)).toThrow(/No active Soul profile in scope for workspace ws_demo/);
  });
});
