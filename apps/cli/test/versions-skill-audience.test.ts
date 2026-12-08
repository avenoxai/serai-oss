import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  InMemoryHubStore,
  saveSkillBody
} from "@serai/core";
import { handleAdminCommand } from "../src/handlers/admin.js";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

// prland-0923 L3, independent-review F1. `hub versions` reads the version ledger with the
// service-role store, so row-level security never runs: this handler is the gate. Every recorded
// skill body write stores the body (baseline and new bytes), so a seat outside the skill's audience
// must get none of those rows — through `versions` OR through `ledger.latestVersions`.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_codex";
const OTHER_SEAT_ACTOR = "agent_ayse";
const SKILL_ID = "skill_private_teardown";

async function privateSkillStore(): Promise<InMemoryHubStore> {
  const data = createDemoDataset();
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
  const store = new InMemoryHubStore(data);
  const saved = await saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, slug: "lane-teardown-check",
    body: "# Lane teardown\n\n1. SECRET-REPAIRED-STEP\n", now: new Date().toISOString()
  });
  expect(saved.saved).toBe(true);
  return store;
}

async function pagedAudienceStore(): Promise<InMemoryHubStore> {
  const store = await privateSkillStore();
  const data = store.snapshot();
  // The first hydrated rows and newest ledger head belong to a different seat. A visible
  // page must still fill from the older, readable rows already present in this snapshot.
  data.resourceVersions = data.resourceVersions.filter((version) => version.resourceId === SKILL_ID);
  for (const [index, resourceId] of ["visible_memory_one", "visible_memory_two"].entries()) {
    // Distinct descending times keep insertion order and latest-head order aligned.
    vi.setSystemTime(new Date(Date.parse("2026-09-22T05:00:00.000Z") - index * 1000));
    store.createResourceVersion({
      dataset: data, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
      resourceKind: "memory", resourceId, resourceName: resourceId,
      snapshot: { content: `Readable ${resourceId}` }, changeSummary: "Visible pagination fixture"
    });
  }
  return store;
}

function versionsAs(runtimeStore: InMemoryHubStore, actorId: string, flags: Record<string, unknown>) {
  return handleAdminCommand({
    command: "versions",
    flags: { limit: 50, ...flags },
    runtimeStore,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    argv: [],
    invokeGovernedCliTool: async () => ({})
  }) as Promise<{ versions: Array<{ resourceId: string }>; ledger: { latestVersions: Array<{ resourceId: string }> } }>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-23T05:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("hub versions — skill audience", () => {
  it.each([
    ["the single-lineage history read", { resourceKind: "skill", resourceId: SKILL_ID }],
    ["the hydrated heads read", {}]
  ])("gives another seat no body of a seat-private skill through %s", async (_label, flags) => {
    const store = await privateSkillStore();

    const result = await versionsAs(store, OTHER_SEAT_ACTOR, flags);

    expect(result.versions.filter((version) => version.resourceId === SKILL_ID)).toEqual([]);
    expect(result.ledger.latestVersions.filter((version) => version.resourceId === SKILL_ID)).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);
  });

  it("still gives the owning seat the baseline and the repaired body", async () => {
    const store = await privateSkillStore();

    const result = await versionsAs(store, OWNER_ACTOR, { resourceKind: "skill", resourceId: SKILL_ID });

    const serialized = JSON.stringify(result.versions);
    expect(result.versions).toHaveLength(2);
    expect(serialized).toContain("SECRET-ORIGINAL-STEP");
    expect(serialized).toContain("SECRET-REPAIRED-STEP");
    expect(result.ledger.latestVersions.some((version) => version.resourceId === SKILL_ID)).toBe(true);
  });

  it.each([1, 2, 3, 50])("fills a limit-%s page with readable rows before capping either projection", async (limit) => {
    const store = await pagedAudienceStore();
    const before = structuredClone(store.snapshot());

    const result = await versionsAs(store, OTHER_SEAT_ACTOR, { limit });

    const expectedIds = ["visible_memory_one", "visible_memory_two"].slice(0, limit);
    expect(result.versions.map((version) => version.resourceId)).toEqual(expectedIds);
    expect(result.ledger.latestVersions.map((version) => version.resourceId)).toEqual(expectedIds);
    expect(JSON.stringify(result)).not.toContain(SKILL_ID);
    expect(JSON.stringify(result)).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);
    expect(store.snapshot()).toEqual(before);
  });

  it("preserves an explicitly empty page", async () => {
    const result = await versionsAs(await pagedAudienceStore(), OTHER_SEAT_ACTOR, { limit: 0 });
    expect(result.versions).toEqual([]);
    expect(result.ledger.latestVersions).toEqual([]);
  });

  it("preserves the owning seat's limited private result", async () => {
    const result = await versionsAs(await pagedAudienceStore(), OWNER_ACTOR, { limit: 1 });
    expect(result.versions.map((version) => version.resourceId)).toEqual([SKILL_ID]);
    expect(result.ledger.latestVersions.map((version) => version.resourceId)).toEqual([SKILL_ID]);
  });

  it("keeps kind and exact-resource filters on versions while the ledger stays scope-wide", async () => {
    const store = await pagedAudienceStore();
    const byKind = await versionsAs(store, OTHER_SEAT_ACTOR, { resourceKind: "skill", limit: 1 });
    expect(byKind.versions).toEqual([]);
    expect(byKind.ledger.latestVersions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);

    const exact = await versionsAs(store, OTHER_SEAT_ACTOR, {
      resourceKind: "memory", resourceId: "visible_memory_two", limit: 1
    });
    expect(exact.versions.map((version) => version.resourceId)).toEqual(["visible_memory_two"]);
    expect(exact.ledger.latestVersions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);
  });

  it("does not refill a page from versions outside the selected scope or missing skills", async () => {
    const store = await pagedAudienceStore();
    const data = store.snapshot();
    const visible = data.resourceVersions.find((version) => version.resourceId === "visible_memory_one")!;
    data.resourceVersions.unshift(
      { ...visible, id: "other_workspace_version", workspaceId: "ws_other", resourceId: "other_workspace" },
      { ...visible, id: "other_project_version", projectId: "proj_other", resourceId: "other_project" },
      { ...visible, id: "missing_skill_version", resourceKind: "skill", resourceId: "missing_skill" }
    );

    const result = await versionsAs(store, OTHER_SEAT_ACTOR, { limit: 1 });
    expect(result.versions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);
    expect(result.ledger.latestVersions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);
    expect(JSON.stringify(result)).not.toMatch(/other_workspace|other_project|missing_skill/);
  });

  it("returns a visible limited page through the real CLI in JSON and human output", async () => {
    const data = (await pagedAudienceStore()).snapshot();
    vi.useRealTimers();
    const root = mkdtempSync(join(tmpdir(), "serai-version-audience-page-"));
    const storePath = join(root, "store.jsonl");
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".serai"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
        schemaVersion: 1, workspace: WS, project: PROJECT
      }));
      const events = [
        ...data.workspaces.map((record) => ({ type: "workspace", record })),
        ...data.projects.map((record) => ({ type: "project", record })),
        ...data.actors.map((record) => ({ type: "actor", record })),
        ...data.members.map((record) => ({ type: "workspace_member", record })),
        ...data.skills.map((record) => ({ type: "skill", record })),
        ...data.resourceMarkings.map((record) => ({ type: "resource_marking", record })),
        ...data.resourceVersions.map((record) => ({ type: "resource_version", record }))
      ];
      const journal = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
      writeFileSync(storePath, journal);
      const env = { SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: storePath, SERAI_AUTH_MODE: "local" };
      for (const outputFlags of [["--json"], []]) {
        const output = await runHub([
          "versions", "--actor", OTHER_SEAT_ACTOR, "--surface", "codex", "--limit", "1", ...outputFlags
        ], env, "", root);
        expect(output.code, output.stderr || output.stdout).toBe(0);
        const result = parseJson(output.stdout) as {
          versions: Array<{ resourceId: string }>;
          ledger: { latestVersions: Array<{ resourceId: string }> };
        };
        expect(result.versions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);
        expect(result.ledger.latestVersions.map((version) => version.resourceId)).toEqual(["visible_memory_one"]);
        expect(output.stdout).not.toContain(SKILL_ID);
        expect(output.stdout).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);
      }
      expect(readFileSync(storePath, "utf8")).toBe(journal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
