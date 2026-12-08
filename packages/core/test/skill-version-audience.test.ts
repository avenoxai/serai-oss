import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildContextBundle,
  createDemoDataset,
  createResourceMarking,
  createResourceVersion,
  createSkillCandidate,
  filterReadableResourceVersions,
  InMemoryHubStore,
  saveSkillBody,
  type HubDataset,
  type ResourceVersionRecord
} from "../src/index.js";

// prland-0923 L3, independent-review F1. Every recorded skill body write lands in
// `resource_versions` with the body — the baseline AND the new bytes. The live hub reads that
// ledger with the service role, so row-level security never applies to `hub versions`,
// `hub_list_versions` or the context frame's version ledger: the application-layer gate is the only
// one. A seat that cannot LOAD a skill (audience marking, or SEC-05A pre-publication isolation)
// must get none of its versions, while the owning seat still gets all of them.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_codex"; // owned by user_avenox
const OTHER_SEAT_ACTOR = "agent_ayse"; // active editor seat owned by user_ayse
const SKILL_ID = "skill_private_teardown";
const ORIGINAL = "# Lane teardown\n\n1. SECRET-ORIGINAL-STEP\n";
const REPAIRED = "# Lane teardown\n\n1. SECRET-REPAIRED-STEP\n";

function dataset(options: { audience?: "seat-private" | "workspace-shared"; status?: "active" | "candidate"; marked?: boolean } = {}): HubDataset {
  const data = createDemoDataset();
  data.skills.push(createSkillCandidate({
    id: SKILL_ID,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_ACTOR,
    name: "lane teardown check",
    description: "Tear down a fleet lane worktree only after the push landed.",
    triggerReason: "Repeated lane teardown mistakes.",
    draftContent: ORIGINAL,
    draftManifest: { version: 1 },
    status: options.status ?? "active",
    origin: "agent"
  }));
  if (options.marked !== false) {
    data.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: SKILL_ID,
      audience: options.audience ?? "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: OWNER_ACTOR
    }));
  }
  data.actors.push({
    id: OTHER_SEAT_ACTOR,
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_ayse",
    surface: "codex",
    label: "Ayse Codex",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write", "skill-forge"],
    displayName: "Ayse Codex"
  });
  return data;
}

/** The owning seat repairs its skill: a baseline of ORIGINAL, then REPAIRED, both with bodies. */
async function ownerRepair(options: Parameters<typeof dataset>[0] = {}) {
  const store = new InMemoryHubStore(dataset(options));
  const saved = await saveSkillBody({
    store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_ACTOR,
    slug: "lane-teardown-check",
    body: REPAIRED,
    now: new Date().toISOString()
  });
  expect(saved.saved).toBe(true);
  expect(saved.skillId).toBe(SKILL_ID);
  const versions = store.snapshot().resourceVersions.filter((version) => version.resourceId === SKILL_ID);
  expect(versions.map((version) => (version.snapshot as Record<string, unknown>).draftContent).sort())
    .toEqual([ORIGINAL, REPAIRED].sort());
  return { store, versions };
}

function bodies(versions: readonly ResourceVersionRecord[]): string {
  return JSON.stringify(versions);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-23T05:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("filterReadableResourceVersions", () => {
  it("gives another seat neither the baseline nor the repaired body of a seat-private skill", async () => {
    const { store, versions } = await ownerRepair();

    const visible = filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR }, versions);

    expect(visible).toEqual([]);
    expect(bodies(visible)).not.toMatch(/SECRET-(ORIGINAL|REPAIRED)-STEP/);
  });

  it("still gives the owning seat every version", async () => {
    const { store, versions } = await ownerRepair();

    expect(filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR }, versions))
      .toEqual(versions);
  });

  it("does not over-refuse a workspace-shared skill for another seat", async () => {
    const { store, versions } = await ownerRepair({ audience: "workspace-shared" });

    expect(filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR }, versions))
      .toEqual(versions);
  });

  it("hides an unpublished candidate's versions from every seat but its author, even unmarked", async () => {
    // SEC-05A: a candidate/draft/testing skill is readable only by its own author seat, marking or not.
    const { store, versions } = await ownerRepair({ status: "candidate", marked: false });

    expect(filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR }, versions)).toEqual([]);
    expect(filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR }, versions)).toEqual(versions);
  });

  it("refuses a skill version with no actor, or whose skill the reader's dataset does not hold", async () => {
    const { store, versions } = await ownerRepair({ audience: "workspace-shared" });

    expect(filterReadableResourceVersions(store.snapshot(), { workspaceId: WS, projectId: PROJECT }, versions)).toEqual([]);
    const withoutSkill = { ...store.snapshot(), skills: store.snapshot().skills.filter((skill) => skill.id !== SKILL_ID) };
    expect(filterReadableResourceVersions(withoutSkill, { workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR }, versions)).toEqual([]);
  });

  it("leaves every other resource kind to the caller's own filters", () => {
    const data = dataset();
    const documentVersion = createResourceVersion({
      dataset: data, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
      resourceKind: "document", resourceId: "doc_other", resourceName: "doc", snapshot: { body: "v1" }, changeSummary: "doc"
    }).version;

    expect(filterReadableResourceVersions(data, { workspaceId: WS, projectId: PROJECT, actorId: OTHER_SEAT_ACTOR }, [documentVersion]))
      .toEqual([documentVersion]);
  });
});

describe("context bundle version ledger", () => {
  function frameVersions(data: HubDataset, actorId: string) {
    const bundle = buildContextBundle(data, { workspaceId: WS, projectId: PROJECT, actorId, surface: "codex" });
    return bundle.versionLedger.latestVersions.filter((version) => version.resourceId === SKILL_ID);
  }

  it("omits an unpublished candidate's body from another seat's frame and keeps it in the author's", async () => {
    // An unmarked candidate passes the audience model (it reads as project-shared), so the
    // pre-publication rule is what must keep its body out of other seats' frames.
    const { store } = await ownerRepair({ status: "candidate", marked: false });

    expect(frameVersions(store.snapshot(), OTHER_SEAT_ACTOR)).toEqual([]);
    expect(frameVersions(store.snapshot(), OWNER_ACTOR).map((version) => (version.snapshot as Record<string, unknown>).draftContent))
      .toEqual([REPAIRED]);
  });
});
