import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  clearRetrievalCache,
  extractExactAnchors,
  resolveRetrievalQueryContext,
  retrieveForContext
} from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";

function slugTuning(value: 0 | 1): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.slugExactMatchEnabled"];
  if (!knob) throw new Error("missing retrieval.slugExactMatchEnabled tuning knob");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.slug-exact-${value}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.slugExactMatchEnabled": { ...knob, value }
    }
  };
}

function retrieve(taskHint: string, tuning: HubTuning) {
  const dataset = createDemoDataset();
  dataset.memories.push({
    id: "0f37b655-c9db-49fc-8544-c55dc15497c0",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "release-aurora",
    subject: "Canonical launch decision",
    content: "The decisive opaque marker is cobalt.",
    source: "human",
    confidence: 1,
    createdAt: "2026-07-11T00:00:00.000Z"
  });
  clearRetrievalCache();
  return retrieveForContext(dataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    taskHint,
    tuning,
    forceRefresh: true
  }, new Date("2026-07-11T00:01:00.000Z"));
}

describe("slug exact-match retrieval", () => {
  it("keeps generic exact-anchor extraction byte-identical regardless of the knob", () => {
    const query =
      "Trace ADR-12, 123e4567-e89b-12d3-a456-426614174000, ser-12345, ./packages/core/src/store.ts, and release-aurora";
    const expected = [
      "123e4567-e89b-12d3-a456-426614174000",
      "ADR-12",
      "ser-12345",
      "./packages/core/src/store.ts"
    ];

    expect(extractExactAnchors(query)).toEqual(expected);
    expect(extractExactAnchors(query, slugTuning(0))).toEqual(expected);
    expect(extractExactAnchors(query, slugTuning(1))).toEqual(expected);
  });

  it("carries the normalized whole query on a separate context channel only when enabled", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "  Release-Aurora  "
    };

    expect(resolveRetrievalQueryContext(dataset, { ...input, tuning: slugTuning(0) }).slugAnchor).toBeUndefined();
    expect(resolveRetrievalQueryContext(dataset, { ...input, tuning: slugTuning(1) }).slugAnchor).toBe("release-aurora");
  });

  it("does not turn generic prose into a slug anchor", () => {
    const context = resolveRetrievalQueryContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "current calyra payment routing value",
      tuning: slugTuning(1)
    });

    expect(context.slugAnchor).toBeUndefined();
  });

  it("exact-hits a whole trimmed case-insensitive slug when enabled", () => {
    const result = retrieve("  Release-Aurora  ", slugTuning(1));

    expect(result.summary.exactMatch).toBe(true);
    expect(result.items[0]).toMatchObject({
      sourceId: "0f37b655-c9db-49fc-8544-c55dc15497c0",
      scopePath: "release-aurora"
    });
  });

  it("does not promote a partial slug when enabled", () => {
    const result = retrieve("release-aur", slugTuning(1));

    expect(result.summary.exactMatch).toBe(false);
  });

  it.each(["", "   "])("does not create a slug anchor for empty input %j", (query) => {
    const context = resolveRetrievalQueryContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: query,
      tuning: slugTuning(1)
    });

    expect(context.slugAnchor).toBeUndefined();
    expect(retrieve(query, slugTuning(1)).summary.exactMatch).toBe(false);
  });
});
