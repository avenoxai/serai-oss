import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  createDemoDataset,
  type ContextFrameV1
} from "@serai/core";
import {
  cachedAgentFirstContractHash,
  cachedContextFrameContractHash,
  cachedHydratedContextFrame,
  CONTEXT_FRAME_CACHE_MAX_BYTES,
  CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES,
  contextFrameContractCachePath,
  rememberContextFrameContractHash,
  rememberHydratedContextFrame
} from "../src/dispatch/context-frame-cache.js";

interface CacheFileForTest {
  entries?: Record<string, { contractHash?: string; updatedAt?: string }>;
  frames?: Record<string, { storedAt?: string; frame?: unknown }>;
}

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  lifecycle: "session-start" as const,
  sessionId: "sess_probe"
};

function cacheKey(sessionId: string): string {
  return [
    scope.workspaceId,
    scope.projectId,
    scope.actorId,
    scope.surface,
    scope.lifecycle,
    sessionId
  ].join("|");
}

function currentFrame(): ContextFrameV1 {
  return buildContextFrameFromBundle(buildContextBundle(createDemoDataset(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: scope.surface
  }), { include: ["memories"] });
}

describe("context frame contract cache", () => {
  let root: string;
  let previousCwd: string;
  const savedCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-context-frame-cache-"));
    previousCwd = process.cwd();
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, ".serai"), { recursive: true });
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, project: "proj_serai" }));
    process.chdir(root);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
    if (savedCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
    else process.env.SERAI_CONTEXT_CACHE_PATH = savedCachePath;
  });

  function readCache(): CacheFileForTest {
    return JSON.parse(readFileSync(contextFrameContractCachePath()!, "utf8")) as CacheFileForTest;
  }

  it("writes new cache files under .serai/cache instead of the legacy root path", () => {
    const resolvedRoot = realpathSync(root);
    const preferredPath = join(resolvedRoot, ".serai", "cache", "context-frame-cache.json");
    const legacyPath = join(resolvedRoot, ".serai", "context-frame-cache.json");
    expect(contextFrameContractCachePath()).toBe(preferredPath);

    rememberContextFrameContractHash(scope, "contract_hash_current");

    expect(existsSync(preferredPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    expect(cachedContextFrameContractHash(scope)).toBe("contract_hash_current");
  });

  it("ctx·A5: persists and reads the agent-first contract hash beside the frame hash", () => {
    rememberContextFrameContractHash(scope, "frame_hash_v1", "agent_first_hash_v1");
    expect(cachedContextFrameContractHash(scope)).toBe("frame_hash_v1");
    expect(cachedAgentFirstContractHash(scope)).toBe("agent_first_hash_v1");
  });

  it("ctx·A5: a frame-only remember preserves a previously-stored agent-first hash", () => {
    rememberContextFrameContractHash(scope, "frame_hash_v1", "agent_first_hash_v1");
    rememberContextFrameContractHash(scope, "frame_hash_v2");
    expect(cachedContextFrameContractHash(scope)).toBe("frame_hash_v2");
    expect(cachedAgentFirstContractHash(scope)).toBe("agent_first_hash_v1");
  });

  it("reads the legacy root cache file when the relocated cache has not been written yet", () => {
    const legacyPath = join(root, ".serai", "context-frame-cache.json");
    writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      entries: {
        [cacheKey(scope.sessionId)]: {
          contractHash: "contract_hash_legacy",
          updatedAt: "2026-06-22T11:59:00.000Z"
        }
      }
    }));

    expect(cachedContextFrameContractHash(scope)).toBe("contract_hash_legacy");
  });

  it("bounds the session-scoped contract index by LRU count", () => {
    for (let index = 0; index < CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES + 12; index += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 5, 22, 12, index, 0)));
      rememberContextFrameContractHash({ ...scope, sessionId: `sess_${index}` }, `hash_${index}`);
    }

    const entries = readCache().entries ?? {};
    expect(Object.keys(entries)).toHaveLength(CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES);
    expect(entries[cacheKey("sess_0")]).toBeUndefined();
    expect(entries[cacheKey(`sess_${CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES + 11}`)]?.contractHash).toBe(
      `hash_${CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES + 11}`
    );
  });

  it("prunes expired contract entries and hydrated frames on read", () => {
    mkdirSync(join(root, ".serai", "cache"), { recursive: true });
    writeFileSync(contextFrameContractCachePath()!, JSON.stringify({
      version: 1,
      entries: {
        [cacheKey(scope.sessionId)]: {
          contractHash: "contract_hash_expired",
          updatedAt: "2026-06-20T12:00:00.000Z"
        }
      },
      frames: {
        snap_expired: {
          storedAt: "2026-06-22T10:00:00.000Z",
          scope,
          frame: { included: { memories: [] } }
        }
      }
    }));

    expect(cachedContextFrameContractHash(scope)).toBeUndefined();
    expect(cachedHydratedContextFrame("snap_expired", scope)).toBeUndefined();
    const cache = readCache();
    expect(cache.entries?.[cacheKey(scope.sessionId)]).toBeUndefined();
    expect(cache.frames?.snap_expired).toBeUndefined();
  });

  it("treats a cached v1 frame without the required skillHints compatibility field as a miss", () => {
    const frame = currentFrame();
    rememberHydratedContextFrame(frame.contextSnapshotId, frame, scope);
    expect(cachedHydratedContextFrame(frame.contextSnapshotId, scope)?.frame.skillHints).toEqual(frame.skillHints);

    const cache = readCache();
    const legacyFrame = cache.frames?.[frame.contextSnapshotId]?.frame as Record<string, unknown>;
    delete legacyFrame.skillHints;
    writeFileSync(contextFrameContractCachePath()!, JSON.stringify(cache));

    expect(cachedHydratedContextFrame(frame.contextSnapshotId, scope)).toBeUndefined();
  });

  it("treats a cached v1 frame without required receipt coverage as a miss", () => {
    const frame = currentFrame();
    rememberHydratedContextFrame(frame.contextSnapshotId, frame, scope);

    const cache = readCache();
    const legacyFrame = cache.frames?.[frame.contextSnapshotId]?.frame as ContextFrameV1;
    delete (legacyFrame.state.retrievalSummary as { receiptCoverage?: unknown }).receiptCoverage;
    writeFileSync(contextFrameContractCachePath()!, JSON.stringify(cache));

    expect(cachedHydratedContextFrame(frame.contextSnapshotId, scope)).toBeUndefined();
  });

  it("caps total cache bytes by pruning oldest hydrated frames first", () => {
    const frame = currentFrame();
    for (let index = 0; index < 4; index += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 5, 22, 12, index, 0)));
      rememberHydratedContextFrame(`snap_${index}`, {
        ...frame,
        contextSnapshotId: `snap_${index}`,
        included: { memories: "x".repeat(220_000) }
      } as unknown as ContextFrameV1, { ...scope, sessionId: `sess_${index}` });
    }

    const cache = readCache();
    expect(statSync(contextFrameContractCachePath()!).size).toBeLessThanOrEqual(CONTEXT_FRAME_CACHE_MAX_BYTES);
    expect(Object.keys(cache.frames ?? {}).length).toBeLessThan(4);
    expect(cache.frames?.snap_3).toBeDefined();
    expect(cache.frames?.snap_0).toBeUndefined();
  });
});
