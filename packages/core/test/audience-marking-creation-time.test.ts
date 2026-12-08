// PRLAND-0923-F10 round 2, F1 — the completeness backstop proves "unmarked" only from a resource's
// IMMUTABLE creation time.
//
// Under a `truncated` horizon an absent marking counts as proof of "unmarked" only for a resource
// created after the horizon (plus skew), because a marking is written with its resource or later.
// Retrieval records used to hand the backstop a MUTABLE timestamp instead (a document chunk's
// current revision time, `skill.updatedAt`, `source.lastIndexedAt`), so an OLD seat-private document
// edited after the horizon was served to other seats through `bundle.items`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createGoalProfile, linkResourceToGoal } from "../src/goals.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { isAudienceReadable, resolveResourceViewer } from "../src/sharing.js";
import type { HubDataset } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OLD = "2026-01-01T00:00:00.000Z";
const HORIZON = "2026-06-01T00:00:00.000Z";
const EDITED = "2026-09-20T00:00:00.000Z";
const DOC_ID = "doc_seat_a_private";
const SKILL_ID = "skill_seat_a_private_edited";
const SECRET = "acquisition shortlist zebra";

// Seat A's seat-private document and skill were created before the truncation horizon, so their
// markings are not in the snapshot; both were edited AFTER it.
function truncatedDatasetWithEditedPrivateResources(): HubDataset {
  const dataset = createDemoDataset();
  const template = dataset.actors.find((actor) => actor.id === "agent_readonly")!;
  dataset.actors.push({ ...structuredClone(template), id: "agent_ayse", ownerId: "user_ayse" });
  dataset.documents.push({
    id: DOC_ID, workspaceId: WS, projectId: PROJECT, scope: "project", sourceUri: "serai://t/a.md",
    path: "a.md", title: "Seat A private plan", mimeType: "text/markdown", kind: "markdown", status: "active",
    currentRevisionId: "rev2", currentVersion: 2, contentHash: "h2", metadata: {}, createdBy: "agent_ayse",
    updatedBy: "agent_ayse", createdAt: OLD, updatedAt: EDITED
  });
  dataset.documentRevisions.push({
    id: "rev2", workspaceId: WS, projectId: PROJECT, scope: "project", documentId: DOC_ID, version: 2,
    operation: "update", actorId: "agent_ayse", sourceUri: "serai://t/a.md", path: "a.md", title: "Seat A private plan",
    mimeType: "text/markdown", kind: "markdown", extractionMode: "plain-text", content: SECRET,
    contentHash: "h2", byteLength: SECRET.length, metadata: {}, createdAt: EDITED
  });
  dataset.documentChunks.push({
    id: "chunk_a_1", workspaceId: WS, projectId: PROJECT, scope: "project", documentId: DOC_ID,
    revisionId: "rev2", chunkIndex: 0, content: SECRET, contentHash: "c1", tokenCount: 3,
    tokenizerName: "test", tokenizerLibrary: "test", tokenizerLibraryVersion: "0", chunkerVersion: "0",
    embeddingModel: "none", embeddingDimensions: 0,
    scopePath: "a.md", semanticPath: "a", metadata: {}, createdAt: EDITED
  });
  const skillTemplate = dataset.skills.find((skill) => skill.status === "active" && skill.scope === "project")!;
  dataset.skills.push({
    ...structuredClone(skillTemplate),
    id: SKILL_ID,
    name: "seat-a-zebra-playbook",
    description: `private playbook: ${SECRET}`,
    createdAt: OLD,
    updatedAt: EDITED
  });
  dataset.resourceMarkings = [];
  dataset.resourceMarkingHorizons = [{ workspaceId: WS, state: "truncated", oldestLoadedAt: HORIZON }];
  return dataset;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EDITED);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("retrieval records under a truncated marking horizon", () => {
  it("keeps an edited OLD seat-private document and skill out of seat B's records and context items", () => {
    const dataset = truncatedDatasetWithEditedPrivateResources();
    const viewerB = resolveResourceViewer(dataset, WS, "agent_readonly", { projectId: PROJECT });
    const document = dataset.documents.find((item) => item.id === DOC_ID)!;
    // The resource predicate itself was already right: the document is older than the horizon.
    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: document, resourceKind: "document" })).toBe(false);

    const records = buildSearchableRecords(dataset, { workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: "codex" }, new Date(EDITED));
    expect(records.filter((record) => record.resourceId === DOC_ID || record.resourceId === SKILL_ID)).toEqual([]);

    // The task names the private text's topic; "zebra" appears only inside seat A's private rows.
    const bundle = buildContextBundle(dataset, { workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: "codex", task: "acquisition shortlist" });
    expect(JSON.stringify(bundle.items ?? [])).not.toContain("zebra");
    expect(JSON.stringify(bundle)).not.toContain("zebra");
  });

  it("still serves the same records to the workspace owner, who reads every audience", () => {
    const dataset = truncatedDatasetWithEditedPrivateResources();
    const records = buildSearchableRecords(dataset, { workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex" }, new Date(EDITED));
    expect(records.some((record) => record.resourceId === DOC_ID)).toBe(true);
    expect(records.some((record) => record.resourceId === SKILL_ID)).toBe(true);
  });

  it("serves a document CREATED after the horizon (provably unmarked) to seat B", () => {
    const dataset = truncatedDatasetWithEditedPrivateResources();
    const document = dataset.documents.find((item) => item.id === DOC_ID)!;
    document.createdAt = EDITED;
    const records = buildSearchableRecords(dataset, { workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: "codex" }, new Date(EDITED));
    expect(records.some((record) => record.resourceId === DOC_ID)).toBe(true);
  });
});

describe("goal links resolve a receipt's creation time", () => {
  it("lets an editor seat link a receipt created after the horizon, and refuses an old unmarked one", () => {
    const dataset = truncatedDatasetWithEditedPrivateResources();
    const { profile: goal } = createGoalProfile({ dataset, workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", name: "horizon goal" });
    dataset.goalProfiles.push(goal);
    const template = structuredClone(dataset.receipts.find((receipt) => receipt.projectId === PROJECT)!);
    dataset.receipts.push(
      { ...template, id: "receipt_after_horizon", startedAt: EDITED },
      { ...structuredClone(template), id: "receipt_before_horizon", startedAt: OLD }
    );
    const link = (resourceId: string) => linkResourceToGoal({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_ayse", // editor seat: may write goals, is not the workspace owner
      goalId: goal.id,
      resourceKind: "receipt",
      resourceId
    });
    expect(() => link("receipt_before_horizon")).toThrow(/^Cannot link unknown resource to goal: receipt\/receipt_before_horizon$/);
    expect(link("receipt_after_horizon").link.resourceId).toBe("receipt_after_horizon");
  });
});
