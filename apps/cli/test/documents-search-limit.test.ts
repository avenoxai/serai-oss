import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleDocumentsCommand } from "../src/handlers/documents.js";
import { CliProblemError } from "../src/cli-problem.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

describe("document-search limits", () => {
  it.each([
    [{}, 2], [{ limit: 1 }, 1], [{ maxItems: 1 }, 1], [{ maxItems: 0, limit: 2 }, 1]
  ] satisfies Array<[Record<string, unknown>, number]>)("returns a populated bounded page for %j", async (flags, expectedCount) => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    for (const title of ["Pagination Document One", "Pagination Document Two"]) await handleDocumentsCommand({
      command: "document-create",
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      flags: {
        surface: "cli",
        title,
        content: "uniquelimitsearchprobe",
      }
    });

    const result = await handleDocumentsCommand({
      command: "document-search",
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      flags: {
        surface: "cli",
        query: "uniquelimitsearchprobe",
        ...flags,
      }
    });

    expect((result as { items: unknown[] }).items).toHaveLength(expectedCount);
  });

  it("refuses a NaN maxItems before appending retrieval evidence", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(runtimeStore.snapshot());
    const refusal = handleDocumentsCommand({
      command: "document-search", runtimeStore, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      flags: { surface: "cli", query: "uniquelimitsearchprobe", maxItems: Number.NaN }
    });

    await expect(refusal).rejects.toBeInstanceOf(CliProblemError);
    await expect(refusal).rejects.toMatchObject({
      problem: { code: "invalid_arguments", message: "--limit must be a finite number.", retryable: false, transient: false }
    });
    expect(runtimeStore.snapshot()).toEqual(before);
  });
});
