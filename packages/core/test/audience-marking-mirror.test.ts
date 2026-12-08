// PRLAND-0923-F10 round 2, F5 — the hook-path mirror snapshot must carry every ACL row it vouches
// for.
//
// The mirror is a project-scoped projection of a Supabase snapshot. Its scope filter dropped every
// row whose projectId differed from the mirror's project, ACL rows included, while it kept
// workspace-global resources and copied the `complete` horizon. A global memory promoted to
// project-shared for P1 (the promotion writes the marking with projectId = P1) therefore lost its
// marking in P2's mirror and resolved to its legacy workspace-shared audience there.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { isAudienceReadable, resolveResourceViewer } from "../src/sharing.js";
import { loadMirrorSnapshot, persistMirrorSnapshot } from "../src/store/mirror.js";
import type { HubDataset } from "../src/types.js";

const WS = "ws_demo";
const P1 = "proj_serai";
const P2 = "proj_avenoxos";
const MEMORY_ID = "mem_global_shared_to_p1_only";
const P2_READER = "agent_reader_p2";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-l8-mirror-acl-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function datasetWithGlobalMemorySharedToP1(): HubDataset {
  const dataset = createDemoDataset();
  expect(dataset.projects.map((project) => project.id)).toEqual(expect.arrayContaining([P1, P2]));
  const template = dataset.memories.find((memory) => memory.scope === "global")!;
  dataset.memories.push({ ...structuredClone(template), id: MEMORY_ID, scope: "global", projectId: undefined, content: "global memory shared to P1 only" });
  dataset.resourceMarkings.push({
    id: "rsb_p1_only", workspaceId: WS, resourceKind: "memory", resourceId: MEMORY_ID,
    audience: "project-shared", projectId: P1, createdBy: "user_avenox",
    createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z"
  });
  dataset.resourceMarkingHorizons = [{ workspaceId: WS, state: "complete" }];
  const reader = dataset.actors.find((actor) => actor.id === "agent_readonly")!;
  dataset.actors.push({ ...structuredClone(reader), id: P2_READER, projectId: P2 });
  return dataset;
}

function p2ReaderCanRead(dataset: HubDataset): boolean {
  const memory = dataset.memories.find((item) => item.id === MEMORY_ID)!;
  const viewer = resolveResourceViewer(dataset, WS, P2_READER, { projectId: P2 });
  return isAudienceReadable({ dataset, viewer, resource: memory, resourceKind: "memory" });
}

describe("mirror snapshot ACL projection", () => {
  it("keeps a P1-only marking of a global resource in P2's mirror, so P2 still cannot read it", () => {
    const dataset = datasetWithGlobalMemorySharedToP1();
    expect(p2ReaderCanRead(dataset)).toBe(false);

    persistMirrorSnapshot(dir, dataset, { workspaceId: WS, projectId: P2 });
    const mirror = loadMirrorSnapshot(dir, { expectedScope: { workspaceId: WS, projectId: P2 } })!.dataset;

    expect(mirror.memories.some((memory) => memory.id === MEMORY_ID)).toBe(true);
    expect(mirror.resourceMarkingHorizons).toEqual([{ workspaceId: WS, state: "complete" }]);
    expect(p2ReaderCanRead(mirror)).toBe(false);
    expect(mirror.resourceMarkings.some((marking) => marking.id === "rsb_p1_only")).toBe(true);
  });

  it("keeps crews and crew members of other projects too, and still drops foreign workspaces", () => {
    const dataset = datasetWithGlobalMemorySharedToP1();
    dataset.resourceCrews.push({ id: "crew_p1", workspaceId: WS, projectId: P1, scope: "project", name: "P1 crew", slug: "p1-crew", createdBy: "user_avenox", createdAt: "2026-09-01T00:00:00.000Z" });
    dataset.resourceCrewMembers.push({ id: "crew_member_p1", workspaceId: WS, crewId: "crew_p1", ownerId: "user_reader", addedBy: "user_avenox", createdAt: "2026-09-01T00:00:00.000Z" });
    dataset.resourceMarkings.push({
      id: "rsb_foreign", workspaceId: "ws_other", resourceKind: "memory", resourceId: "mem_foreign",
      audience: "seat-private", seatOwnerId: "user_other", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z"
    });

    persistMirrorSnapshot(dir, dataset, { workspaceId: WS, projectId: P2 });
    const mirror = loadMirrorSnapshot(dir, { expectedScope: { workspaceId: WS, projectId: P2 } })!.dataset;

    expect(mirror.resourceCrews.map((crew) => crew.id)).toContain("crew_p1");
    expect(mirror.resourceCrewMembers.map((member) => member.id)).toContain("crew_member_p1");
    expect(mirror.resourceMarkings.map((marking) => marking.id)).not.toContain("rsb_foreign");
  });
});
