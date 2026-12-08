import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type { ContextBundleInput, ContextFramePurpose, HubDataset } from "../src/types.js";

const now = "2026-10-02T12:00:00.000Z";
const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

// Keep a bounded, fresh fixture; the byte pins intentionally cover the full public bundle,
// including property order. These values are captured BEFORE extracting any phases.
function fixture(empty = false): HubDataset {
  const dataset = createDemoDataset();
  const identity = new Set(["workspaces", "projects", "actors", "members"]);
  for (const [key, value] of Object.entries(dataset)) {
    if (Array.isArray(value) && !identity.has(key)) {
      Reflect.set(dataset, key, empty ? [] : value.slice(0, 3));
    }
  }
  if (!empty) {
    const memory = dataset.memories[0]!;
    dataset.memories = Array.from({ length: 5 }, (_, index) => ({
      ...memory,
      id: `phase_memory_${index}`,
      subject: `phase memory ${index}`,
      content: `context phase ranking evidence ${index}`,
      validAt: `2026-10-0${index + 1}T00:00:00.000Z`,
      ...(index === 1 ? { supersedes: ["phase_memory_0"] } : {})
    }));
  }
  return dataset;
}

const cases: Array<{
  name: string;
  input?: Partial<ContextBundleInput> & { framePurpose?: ContextFramePurpose };
  empty?: boolean;
  degraded?: boolean;
  mode?: boolean;
}> = [
  { name: "project defaults" },
  { name: "session-start contract", input: { lifecycle: "session-start" } },
  { name: "empty collections", empty: true },
  { name: "global scope", input: { projectId: undefined } },
  { name: "zero limit", input: { limit: 0 } },
  { name: "one item", input: { limit: 1 } },
  { name: "ceiling clamp", input: { limit: 1000 } },
  { name: "nonfinite limit", input: { limit: Number.NaN } },
  { name: "independent caps", input: { limit: 2, collectionLimits: { memories: 0, documents: 1, tools: 1, receipts: 0, latestVersions: 1 } } },
  { name: "query and tiny retrieval budget", input: { limit: 1, task: "context phase ranking evidence", budget: { maxItems: 1, maxTokens: 64 } } },
  { name: "intent and allocator", input: { limit: 1, sessionIntent: "context phase ranking evidence", tuning: applyTuningOverrides(DEFAULT_TUNING, { "retrieval.collectionBudgetAllocatorEnabled": 1 }, 1) } },
  { name: "authority annotations", input: { limit: 2, tuning: applyTuningOverrides(DEFAULT_TUNING, { "retrieval.authorityAnnotationEnabled": 1 }, 1) } },
  { name: "liveness retrieval bypass", input: { framePurpose: "liveness", knownStateHash: "previous-state" } },
  { name: "active mode and testing stage", mode: true },
  { name: "degraded hydration", degraded: true, input: { limit: 1 } }
];

function byteHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

describe("buildContextBundle phase byte pins", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    clearRetrievalCache();
  });
  afterEach(() => {
    clearRetrievalCache();
    vi.useRealTimers();
  });

  it.each(cases)("$name preserves bundle bytes, hashes, truncation, and freshness", ({ name, input, empty, degraded, mode }) => {
    const dataset = fixture(empty);
    if (mode) {
      const profile = dataset.harnessProfiles[0]!;
      dataset.harnessProfiles = [{
        ...profile,
        surface: "codex",
        rules: { ...profile.rules, mode: "safe", testingStage: { enabled: true, label: "phase fixture" } }
      }];
    }
    if (degraded) {
      setDatasetHydrationDiagnostics(dataset, {
        source: "supabase",
        generatedAt: now,
        degraded: true,
        reason: "offline fixture hydration timeout",
        tables: [{ table: "memories", collection: "memories", status: "degraded", returned: 5, window: 5, reason: "offline fixture timeout" }]
      });
    }
    const before = JSON.stringify(dataset);
    const bundle = buildContextBundle(dataset, { ...scope, ...input });
    expect(JSON.stringify(dataset)).toBe(before);
    if (mode) {
      expect(bundle.policy.activeMode?.name).toBe("safe");
      expect(bundle.testingStage?.enabled).toBe(true);
    }
    if (name === "authority annotations") {
      // The opt-in origin metadata is recorded provenance, not inferred operator authority.
      expect(bundle.items.filter(item => item.sourceId.startsWith("phase_memory_"))
        .map(item => item.metadata?.source)).toEqual(["human", "human"]);
    }
    expect({
      bytes: Buffer.byteLength(JSON.stringify(bundle)),
      bundle: byteHash(bundle),
      contractHash: bundle.contractHash,
      stateHash: bundle.stateHash,
      livenessHash: bundle.livenessHash,
      snapshot: bundle.contextSnapshotId,
      render: bundle.contextRenderId,
      truncation: bundle.diagnostics.truncatedCollections,
      freshness: byteHash(bundle.diagnostics.freshness),
      hydration: byteHash(bundle.diagnostics.hydration)
    }).toMatchSnapshot();
  });
});
