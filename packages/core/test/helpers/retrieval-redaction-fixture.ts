import { createDemoDataset } from "../../src/fixtures.js";
import { createEmptyDataset } from "../../src/store/empty-dataset.js";

export const REDACTION_FIXTURE_NOW = new Date("2026-10-03T00:00:00.000Z");

/** Offline shared receipts plus actor-owned scratchpads; one metadata input per record. */
export function retrievalRedactionFixture() {
  const seed = createDemoDataset();
  const dataset = createEmptyDataset();
  dataset.workspaces = seed.workspaces;
  dataset.projects = seed.projects;
  dataset.members = seed.members;
  const actor = seed.actors.find((item) => item.id === "agent_codex")!;
  dataset.actors = Array.from({ length: 8 }, (_, index) => ({ ...actor, id: `fixture_actor_${index}` }));
  function metadata(id: string) {
    return {
      fixtureId: id,
      ...Object.fromEntries(Array.from({ length: 48 }, (_, index) => [
        `detail_${index}`, `Offline cedar metadata ${index} café 日本語 `.repeat(60)
      ]))
    };
  }
  const receipt = seed.receipts.find((item) => item.workspaceId === "ws_demo" && item.projectId === "proj_serai")!;
  dataset.receipts = Array.from({ length: 40 }, (_, index) => ({
    ...receipt, id: `fixture_receipt_${index}`,
    startedAt: REDACTION_FIXTURE_NOW.toISOString(), completedAt: REDACTION_FIXTURE_NOW.toISOString(),
    metadata: metadata(`receipt_${index}`)
  }));
  dataset.scratchpadNotes = dataset.actors.flatMap((owner) => Array.from({ length: 5 }, (_, index) => ({
    id: `fixture_note_${owner.id}_${index}`, workspaceId: "ws_demo", projectId: "proj_serai",
    scope: "project" as const, createdBy: owner.id, ownerId: owner.id, runtimeFamily: owner.runtimeFamily, status: "open" as const, kind: "idea" as const,
    title: "Cedar fixture", body: `PRIVATE_CANARY_${owner.id}`, surface: "cli", sourceReceiptIds: [],
    createdAt: REDACTION_FIXTURE_NOW.toISOString(), updatedAt: REDACTION_FIXTURE_NOW.toISOString(), metadata: metadata(`note_${owner.id}_${index}`)
  })));
  return dataset;
}
