import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubToken, createResourceMarking, createResourceVersion, createSkillCandidate, saveSkillBody } from "@serai/core";

// prland-0923 L3, independent-review F1. `hub_list_versions` reads the version ledger with the
// runtime store (the service role on the live hub), so row-level security never runs: this handler
// is the gate. Every recorded skill body write stores the body, so a seat outside a seat-private
// skill's audience must get none of its rows, in `versions` or in `ledger.latestVersions`.

const SECRET = "sk-FAKE_TEST_TOKEN_list_versions_xxxxxxxxxxxxxxxxxxxx";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_codex";
const OTHER_SEAT_ACTOR = "agent_ayse";
const SKILL_ID = "skill_private_teardown";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function token(actorId: string, userId: string): string {
  return createHubToken({ secret: SECRET, userId, workspaceId: WS, actorId, expiresInSeconds: 900 }).token;
}

async function setup(options: { emptyVersionLedger?: boolean } = {}) {
  const context = await import("../src/server-context.js");
  const { registerVersionsTools } = await import("../src/tools/versions.js");
  registerVersionsTools();
  const handler = context.toolLoader.getEntry("hub_list_versions")?.handler as
    (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
  expect(handler).toBeDefined();

  const store = context.getRuntimeStore();
  const data = store.snapshot();
  if (options.emptyVersionLedger) data.resourceVersions.length = 0;
  data.skills.push(createSkillCandidate({
    id: SKILL_ID, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, name: "lane teardown check",
    description: "Tear down a fleet lane worktree only after the push landed.",
    triggerReason: "Repeated lane teardown mistakes.",
    draftContent: "# Lane teardown\n\n1. SECRET-ORIGINAL-STEP\n", draftManifest: { version: 1 },
    status: "active", origin: "agent"
  }));
  data.resourceMarkings.push(createResourceMarking({
    workspaceId: WS, projectId: PROJECT, resourceKind: "skill", resourceId: SKILL_ID,
    audience: "seat-private", seatOwnerId: "user_avenox", createdBy: OWNER_ACTOR
  }));
  data.actors.push({
    id: OTHER_SEAT_ACTOR, workspaceId: WS, projectId: PROJECT, ownerId: "user_ayse", surface: "codex",
    label: "Ayse Codex", runtimeFamily: "coding-agent", connectionMode: "cli",
    capabilities: ["context-read", "receipt-write", "skill-forge"], displayName: "Ayse Codex"
  });
  const saved = await saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, slug: "lane-teardown-check",
    body: "# Lane teardown\n\n1. SECRET-REPAIRED-STEP\n", now: new Date().toISOString()
  });
  expect(saved.saved).toBe(true);
  return handler;
}

type Listed = { versions: Array<{ resourceId: string }>; ledger: { latestVersions: Array<{ resourceId: string }> } };

describe("hub_list_versions — skill audience", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-23T05:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ["the single-lineage history read", { resourceKind: "skill", resourceId: SKILL_ID }],
    ["the hydrated heads read", {}]
  ])("gives another seat no body of a seat-private skill through %s", async (_label, filters) => {
    const handler = await setup();

    const listed = parseToolResponse<Listed>(await handler({
      hubToken: token(OTHER_SEAT_ACTOR, "user_ayse"), projectId: PROJECT, limit: 50, ...filters
    }));

    expect(listed.versions.filter((version) => version.resourceId === SKILL_ID)).toEqual([]);
    expect(listed.ledger.latestVersions.filter((version) => version.resourceId === SKILL_ID)).toEqual([]);
    expect(JSON.stringify(listed)).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);
  });

  it("still gives the owning seat the baseline and the repaired body", async () => {
    const handler = await setup();

    const listed = parseToolResponse<Listed>(await handler({
      hubToken: token(OWNER_ACTOR, "user_avenox"), projectId: PROJECT, limit: 50, resourceKind: "skill", resourceId: SKILL_ID
    }));

    const serialized = JSON.stringify(listed.versions);
    expect(listed.versions).toHaveLength(2);
    expect(serialized).toContain("SECRET-ORIGINAL-STEP");
    expect(serialized).toContain("SECRET-REPAIRED-STEP");
  });

  it("fills a one-item page from readable rows behind a newer private skill", async () => {
    const handler = await setup({ emptyVersionLedger: true });
    const store = (await import("../src/server-context.js")).getRuntimeStore();
    vi.setSystemTime(new Date("2026-09-23T04:00:00Z"));
    const readable = createResourceVersion({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
      resourceKind: "memory", resourceId: "memory_readable_behind_private_skill",
      resourceName: "Readable memory", snapshot: { content: "readable" },
      changeSummary: "Create the readable regression fixture."
    }).version;
    store.appendResourceVersion(readable);

    const listed = parseToolResponse<Listed>(await handler({
      hubToken: token(OTHER_SEAT_ACTOR, "user_ayse"), projectId: PROJECT, limit: 1
    }));

    expect(listed.versions.map((version) => version.resourceId)).toEqual([readable.resourceId]);
    expect(listed.ledger.latestVersions.map((version) => version.resourceId)).toEqual([readable.resourceId]);
  });
  it.each([1, 2, 3, 50])("never pages a hidden skill row to another seat at limit %i, and fills the page with readable rows", async (limit) => {
    const handler = await setup({ emptyVersionLedger: true });
    const store = (await import("../src/server-context.js")).getRuntimeStore();
    // Three readable memories, all older than both private skill rows.
    const readableIds = ["memory_page_a", "memory_page_b", "memory_page_c"];
    readableIds.forEach((resourceId, index) => {
      vi.setSystemTime(new Date(`2026-09-23T0${index + 1}:00:00Z`));
      store.appendResourceVersion(createResourceVersion({
        dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
        resourceKind: "memory", resourceId, resourceName: resourceId, snapshot: { content: resourceId },
        changeSummary: "Readable row behind the private skill."
      }).version);
    });
    const hiddenRows = store.snapshot().resourceVersions.filter((version) => version.resourceId === SKILL_ID);
    expect(hiddenRows.length).toBeGreaterThanOrEqual(2);

    const other = parseToolResponse<Listed>(await handler({
      hubToken: token(OTHER_SEAT_ACTOR, "user_ayse"), projectId: PROJECT, limit
    }));

    const expected = Math.min(limit, readableIds.length);
    for (const rows of [other.versions, other.ledger.latestVersions]) {
      expect(rows.map((version) => version.resourceId)).not.toContain(SKILL_ID);
      expect(rows).toHaveLength(expected);
      expect(readableIds).toEqual(expect.arrayContaining(rows.map((version) => version.resourceId)));
    }
    expect(JSON.stringify(other)).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);

    // The owning seat still sees its skill rows through the same unfiltered listing.
    const owner = parseToolResponse<Listed>(await handler({
      hubToken: token(OWNER_ACTOR, "user_avenox"), projectId: PROJECT, limit: 50
    }));
    expect(owner.versions.filter((version) => version.resourceId === SKILL_ID)).toHaveLength(hiddenRows.length);
    expect(owner.ledger.latestVersions.map((version) => version.resourceId)).toContain(SKILL_ID);
  });

  it("gives a caller bound to no actor no skill row and a full page of readable rows", async () => {
    const handler = await setup({ emptyVersionLedger: true });
    const store = (await import("../src/server-context.js")).getRuntimeStore();
    vi.setSystemTime(new Date("2026-09-23T04:00:00Z"));
    store.appendResourceVersion(createResourceVersion({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
      resourceKind: "memory", resourceId: "memory_for_actorless_reader", resourceName: "Readable memory",
      snapshot: { content: "readable" }, changeSummary: "Readable row behind the private skill."
    }).version);
    const actorless = createHubToken({ secret: SECRET, userId: "user_ayse", workspaceId: WS, expiresInSeconds: 900 }).token;

    const listed = parseToolResponse<Listed>(await handler({ hubToken: actorless, projectId: PROJECT, limit: 1 }));

    expect(listed.versions.map((version) => version.resourceId)).toEqual(["memory_for_actorless_reader"]);
    expect(listed.ledger.latestVersions.map((version) => version.resourceId)).toEqual(["memory_for_actorless_reader"]);
  });
});
