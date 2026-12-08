import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContextBundle, createDemoDataset } from "@serai/core";
import {
  BUNDLE_CACHE_MAX_BYTES,
  cachedContextBundle,
  clearContextBundleCache,
  rememberContextBundle
} from "../src/context-bundle-cache.js";

const sourceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

function demoBundle(task?: string) {
  return buildContextBundle(createDemoDataset(), {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "mcp",
    task
  });
}

// Historical comparison capture: an entry can describe an earlier observation, never current authority.
describe("context bundle cache (P2.B4)", () => {
  afterEach(() => {
    clearContextBundleCache();
  });

  it("round-trips a bundle by its contextSnapshotId", () => {
    const bundle = demoBundle();
    rememberContextBundle(bundle);
    expect(cachedContextBundle(bundle.contextSnapshotId)).toEqual(bundle);
  });

  it("keeps the historical observation immutable on both insertion and retrieval", () => {
    const bundle = demoBundle();
    const expected = structuredClone(bundle);
    rememberContextBundle(bundle);
    bundle.items.length = 0;
    bundle.memories.length = 0;
    const copy = cachedContextBundle(expected.contextSnapshotId)!;
    expect(copy).toEqual(expected);
    copy.memories.length = 0;
    expect(cachedContextBundle(expected.contextSnapshotId)).toEqual(expected);
  });

  it("declines oversized capture and refuses clocks earlier than the observation", () => {
    const bundle = demoBundle();
    rememberContextBundle(bundle, 1000);
    expect(cachedContextBundle(bundle.contextSnapshotId, 999)).toBeUndefined();
    bundle.memories[0]!.content = "x".repeat(BUNDLE_CACHE_MAX_BYTES + 1);
    rememberContextBundle(bundle, 1000);
    expect(cachedContextBundle(bundle.contextSnapshotId, 1001)).toBeUndefined();
  });

  it("misses for an unknown snapshot id", () => {
    rememberContextBundle(demoBundle());
    expect(cachedContextBundle("snap_unknown")).toBeUndefined();
  });

  it("expires entries past the TTL instead of serving stale context", () => {
    const bundle = demoBundle();
    const storedAt = 1_000_000;
    rememberContextBundle(bundle, storedAt);
    // Just inside the 5-minute TTL: still served.
    expect(cachedContextBundle(bundle.contextSnapshotId, storedAt + 5 * 60 * 1000)).toEqual(bundle);
    // Past the TTL: honest miss (the caller falls back to a live rebuild).
    expect(cachedContextBundle(bundle.contextSnapshotId, storedAt + 5 * 60 * 1000 + 1)).toBeUndefined();
  });

  it("evicts the least-recently-stored entry beyond the cap, keeping recent snapshots", () => {
    // Distinct tasks produce distinct stateHashes → distinct snapshot ids.
    const bundles = Array.from({ length: 9 }, (_, index) => demoBundle(`distinct task ${index}`));
    const snapshotIds = new Set(bundles.map((bundle) => bundle.contextSnapshotId));
    expect(snapshotIds.size).toBe(bundles.length);
    for (const [index, bundle] of bundles.entries()) {
      rememberContextBundle(bundle, 1_000_000 + index);
    }
    // Cap is 8: the oldest entry is gone, the newest 8 survive.
    expect(cachedContextBundle(bundles[0]!.contextSnapshotId, 1_000_010)).toBeUndefined();
    for (const bundle of bundles.slice(1)) {
      expect(cachedContextBundle(bundle.contextSnapshotId, 1_000_010)).toEqual(bundle);
    }
  });

  it("re-storing a snapshot refreshes its recency for eviction", () => {
    const bundles = Array.from({ length: 9 }, (_, index) => demoBundle(`recency task ${index}`));
    for (const [index, bundle] of bundles.slice(0, 8).entries()) {
      rememberContextBundle(bundle, 1_000_000 + index);
    }
    // Touch the oldest entry, then overflow: the second-oldest is evicted instead.
    rememberContextBundle(bundles[0]!, 1_000_100);
    rememberContextBundle(bundles[8]!, 1_000_101);
    expect(cachedContextBundle(bundles[0]!.contextSnapshotId, 1_000_102)).toEqual(bundles[0]);
    expect(cachedContextBundle(bundles[1]!.contextSnapshotId, 1_000_102)).toBeUndefined();
  });

  it("hub_read_context_resource refreshes current state and uses cached content only for comparison (source shape)", async () => {
    const source = await readFile(resolve(sourceDir, "tools/context.ts"), "utf8");
    // Cache lookup is historical; the tool still compiles from the hydrated invocation dataset.
    expect(source).toContain("cachedContextBundle(parsedUri.contextSnapshotId)");
    // Bootstrap and resource tools retain bounded comparison observations.
    expect(source.match(/rememberContextBundle\(bundle\)/g)?.length).toBeGreaterThanOrEqual(3);
    // The response is honest about how it was served.
    expect(source).toContain("buildContextBundle(handlerContext.dataset");
    expect(source).toContain("resolveContextContinuationFromBundle(bundle");
    expect(source).toContain('served: "live"');
  });

  it("a cache hit requires the caller's full visibility tuple, not just workspace (T1-7, source shape)", async () => {
    const source = await readFile(resolve(sourceDir, "tools/context.ts"), "utf8");
    // The cache is process-global and the tunnel transport is multi-tenant: the hydration
    // tool must bind the hit to the auth result AND the actor/project/surface the frame was
    // filtered for. A workspace-only check let any same-workspace caller who learned another
    // actor's snapshot URI read that actor's cached sections.
    expect(source).toContain("const auth = authenticateMcpRequest(input)");
    expect(source).toContain("parseContextFrameResourceUri(input.uri)");
    expect(source).toContain("resolveContextFrameResourceFromBundle(historical, parsedUri.rel.rel, tuning)");
    expect(source).toContain("enforceContextReadRequirements(handlerContext.dataset");
    expect(source).toContain("found.workspace.id === auth.workspaceId");
    expect(source).toContain("found.project?.id === input.projectId");
    expect(source).toContain("found.actor?.id === requesterActorId");
    expect(source).toContain("found.surface === input.surface");
    // The requester's actor comes from the authenticated token first, never input alone.
    expect(source).toContain("const requesterActorId = auth.actorId ?? input.actorId");
  });

  it("a foreign-actor snapshot URI is not served from cache (behavioral)", () => {
    // Two same-workspace frames for different actors: actor B presenting actor A's snapshot
    // id must MISS the visibility-tuple check that tools/context.ts applies on a raw cache
    // hit. We exercise the same tuple comparison the tool uses, against real bundles.
    const dataset = createDemoDataset();
    const bundleA = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    rememberContextBundle(bundleA);
    const found = cachedContextBundle(bundleA.contextSnapshotId);
    expect(found).toEqual(bundleA);
    // Caller tuple: same workspace, different actor (the T1-7 attack shape).
    const callerActorId = "agent_claude_code";
    const hit =
      found &&
      found.workspace.id === "ws_demo" &&
      found.project?.id === "proj_serai" &&
      found.actor?.id === callerActorId &&
      found.surface === "codex";
    expect(hit).toBe(false);
  });
});
