import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, isTransientInfrastructureError, type DelegateBatchInput, type DelegateBatchResult } from "@serai/core";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import { readFleetManifest, writeFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "serai-launch-reservation-"));
  dirs.push(dir);
  vi.stubEnv("SERAI_SESSION_ID", "");
  const file = join(dir, "lanes.json");
  const manifestPath = join(dir, "manifest.json");
  const fleetDir = join(dir, "worktrees");
  writeFileSync(file, JSON.stringify([{ instructions: "Review existing behavior", laneRole: "qa", metadata: { laneId: "review" } }]));
  const store = new InMemoryHubStore(createDemoDataset());
  const delegateBatch = store.delegateBatch.bind(store);
  let calls = 0;
  let onDelegation: ((path: string) => void) | undefined;
  let interceptor: ((input: DelegateBatchInput, real: (input: DelegateBatchInput) => DelegateBatchResult) => DelegateBatchResult) | undefined;
  store.delegateBatch = (input) => {
    calls += 1;
    onDelegation?.(manifestPath);
    return interceptor ? interceptor(input, delegateBatch) : delegateBatch(input);
  };
  const launch = (flags: Record<string, unknown> = {}) => handleDelegationCommand({
    command: "fleet:launch",
    flags: {
      file, projectRoot: repoRoot, manifest: manifestPath, fleetDir,
      baseCommit: "HEAD", spawnTemplate: "echo {prompt}",
      profile: "manual", maxConcurrent: 1, styleContract: "off", surface: "codex", json: true,
      spawn: false, provision: false,
      input: JSON.stringify({ resources: {
        cpuCount: 8, totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 12 * 1024 ** 3,
        swapTotalBytes: 0, swapUsedBytes: 0, loadAverage1m: 0,
        existingCodexProcesses: 0, existingFleetLaneProcesses: 0
      } }),
      ...flags
    },
    runtimeStore: store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    argv: ["node", "hub", "fleet", "launch"],
    flushRuntimeStore: async () => undefined, refreshRuntimeStoreForPoll: async () => undefined
  });
  return {
    dir, manifestPath, fleetDir, launch, calls: () => calls,
    setOnDelegation: (fn: (path: string) => void) => { onDelegation = fn; },
    setInterceptor: (fn: typeof interceptor) => { interceptor = fn; }
  };
}

/** The client-visible shape of a dropped connection (transient, retryable). */
function connectionReset(): Error {
  return Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
}

async function launchFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the launch to fail");
}

describe("fleet launch owner reservation", () => {
  it("refuses an existing destination before a second delegation", async () => {
    const env = fixture();
    await env.launch();
    const before = readFileSync(env.manifestPath, "utf8");
    await expect(env.launch()).rejects.toThrow(/already exists|create-only/);
    expect(env.calls()).toBe(1);
    expect(readFileSync(env.manifestPath, "utf8")).toBe(before);
    expect(existsSync(env.fleetDir)).toBe(false);
  });

  it("preserves a concurrent owner claim while finalizing delegation", async () => {
    const env = fixture();
    let claim: FleetManifest["ownerClaim"];
    env.setOnDelegation((path) => {
      const reserved = readFleetManifest(path);
      claim = {
        sessionId: "concurrent-owner", generation: "11111111-1111-4111-8111-111111111111",
        renewedAt: "2026-10-17T12:00:00.000Z", ttlMinutes: 10,
        worktrees: [{ worktreePath: reserved.lanes[0]!.worktreePath, baseCommit: "a".repeat(40), headCommit: "b".repeat(40) }]
      };
      writeFleetManifest(path, { ...reserved, ownerClaim: claim });
    });
    await env.launch();
    const finalized = readFleetManifest(env.manifestPath);
    expect(finalized.ownerClaim).toEqual(claim);
    expect(finalized.lanes[0]!.taskId).toBeTruthy();
    expect(existsSync(env.fleetDir)).toBe(false);
  });

  it("refuses a concurrent reserved PID change without overwriting it", async () => {
    const env = fixture();
    let concurrent = "";
    env.setOnDelegation((path) => {
      const reserved = readFleetManifest(path);
      reserved.lanes[0]!.pid = 424242;
      writeFleetManifest(path, reserved);
      concurrent = readFileSync(path, "utf8");
    });
    await expect(env.launch()).rejects.toThrow(/reservation changed/);
    expect(readFileSync(env.manifestPath, "utf8")).toBe(concurrent);
    expect(readFleetManifest(env.manifestPath).lanes[0]!.taskId).toBeUndefined();
    expect(existsSync(env.fleetDir)).toBe(false);
  });

  it("refuses an explicit fan-out group its idempotency key does not replay, before reserving or delegating", async () => {
    const env = fixture();
    await env.launch({ fanOutGroupId: "group-first", idempotencyKey: "launch-replay" });
    const first = readFileSync(env.manifestPath, "utf8");
    const replayPath = join(env.dir, "replay.json");
    await expect(env.launch({ manifest: replayPath, fanOutGroupId: "group-second", idempotencyKey: "launch-replay" }))
      .rejects.toThrow(/different fan-out group/);
    // No second delegation and no wrong-group reservation left behind to wedge the path.
    expect(env.calls()).toBe(1);
    expect(existsSync(replayPath)).toBe(false);
    expect(readFileSync(env.manifestPath, "utf8")).toBe(first);
    expect(existsSync(env.fleetDir)).toBe(false);
    // The replay the key does own still lands on that path.
    await env.launch({ manifest: replayPath, fanOutGroupId: "group-first", idempotencyKey: "launch-replay" });
    expect(readFleetManifest(replayPath).fanOutGroupId).toBe("group-first");
    expect(readFleetManifest(replayPath).lanes[0]!.taskId).toBe(readFleetManifest(env.manifestPath).lanes[0]!.taskId);
  });

  it.each([
    ["without an idempotency key", undefined],
    ["with the same idempotency key", "transient-key"]
  ])("releases the reservation after a transient pre-commit delegation failure so a retry %s succeeds", async (_label, idempotencyKey) => {
    const env = fixture();
    let failures = 1;
    env.setInterceptor((input, real) => {
      if (failures > 0) {
        failures -= 1;
        throw connectionReset();
      }
      return real(input);
    });
    const failure = await launchFailure(env.launch({ idempotencyKey }));
    expect(isTransientInfrastructureError(failure)).toBe(true);
    expect(existsSync(env.manifestPath)).toBe(false);
    await env.launch({ idempotencyKey });
    expect(env.calls()).toBe(2);
    const manifest = readFleetManifest(env.manifestPath);
    expect(manifest.lanes[0]!.status).toBe("delegated");
    expect(manifest.lanes[0]!.taskId).toBeTruthy();
    expect(existsSync(env.fleetDir)).toBe(false);
  });

  it("rejoins the committed group when a lost response is retried onto the same manifest, without --fanOutGroupId", async () => {
    const env = fixture();
    let committed: DelegateBatchResult | undefined;
    env.setInterceptor((input, real) => {
      const result = real(input);
      if (!committed) {
        committed = result;
        throw connectionReset();
      }
      return result;
    });
    expect(isTransientInfrastructureError(await launchFailure(env.launch({ idempotencyKey: "lost-response" })))).toBe(true);
    expect(existsSync(env.manifestPath)).toBe(false);
    await env.launch({ idempotencyKey: "lost-response" });
    const manifest = readFleetManifest(env.manifestPath);
    expect(manifest.fanOutGroupId).toBe(committed!.fanOutGroupId);
    expect(manifest.lanes[0]!.taskId).toBe(committed!.items[0]!.task.id);
    expect(manifest.lanes[0]!.status).toBe("delegated");
  });

  it("rejoins the committed group on a fresh manifest path, after a lost response or a success", async () => {
    const env = fixture();
    let committed: DelegateBatchResult | undefined;
    env.setInterceptor((input, real) => {
      const result = real(input);
      if (!committed) {
        committed = result;
        throw connectionReset();
      }
      return result;
    });
    await launchFailure(env.launch({ idempotencyKey: "lost-then-fresh" }));
    const fresh = join(env.dir, "fresh.json");
    await env.launch({ manifest: fresh, idempotencyKey: "lost-then-fresh" });
    expect(readFleetManifest(fresh).fanOutGroupId).toBe(committed!.fanOutGroupId);
    expect(readFleetManifest(fresh).lanes[0]!.taskId).toBe(committed!.items[0]!.task.id);
    // A plain replay of the now-successful launch onto another new path rejoins it too.
    const another = join(env.dir, "another.json");
    await env.launch({ manifest: another, idempotencyKey: "lost-then-fresh" });
    expect(readFleetManifest(another).fanOutGroupId).toBe(committed!.fanOutGroupId);
    expect(readFleetManifest(another).lanes[0]!.taskId).toBe(committed!.items[0]!.task.id);
  });

  it("leaves no orphan default-path reservation and names the retried manifest after the replayed group", async () => {
    const env = fixture();
    const cacheDir = join(env.dir, "cache");
    vi.stubEnv("SERAI_CACHE_DIR", cacheDir);
    const fleetsDir = join(cacheDir, "fleets");
    const listFleets = () => existsSync(fleetsDir) ? readdirSync(fleetsDir) : [];
    let attempt = 0;
    let committed: DelegateBatchResult | undefined;
    env.setInterceptor((input, real) => {
      attempt += 1;
      if (attempt === 1) throw connectionReset();
      const result = real(input);
      if (attempt === 2) {
        committed = result;
        throw connectionReset();
      }
      return result;
    });
    await launchFailure(env.launch({ manifest: undefined, idempotencyKey: "default-path" }));
    expect(listFleets()).toEqual([]);
    await launchFailure(env.launch({ manifest: undefined, idempotencyKey: "default-path" }));
    expect(listFleets()).toEqual([]);
    const result = await env.launch({ manifest: undefined, idempotencyKey: "default-path" }) as {
      manifestPath: string; fanOutGroupId: string;
    };
    expect(result.fanOutGroupId).toBe(committed!.fanOutGroupId);
    expect(result.manifestPath).toBe(join(resolve(cacheDir), "fleets", committed!.fanOutGroupId, "manifest.json"));
    expect(listFleets()).toEqual([committed!.fanOutGroupId]);
    expect(readFleetManifest(result.manifestPath).lanes[0]!.taskId).toBe(committed!.items[0]!.task.id);
  });

  it("releases the reservation when a concurrent same-key launch wins the group, so the retry rejoins it", async () => {
    const env = fixture();
    let winner: DelegateBatchResult | undefined;
    env.setInterceptor((input, real) => {
      // Another launch with this key commits between our replay lookup and our delegation.
      winner ??= real({ ...input, fanOutGroupId: "group-concurrent-winner" });
      return real(input);
    });
    await expect(env.launch({ idempotencyKey: "raced-key" })).rejects.toThrow(/different fan-out group/);
    expect(existsSync(env.manifestPath)).toBe(false);
    await env.launch({ idempotencyKey: "raced-key" });
    const manifest = readFleetManifest(env.manifestPath);
    expect(manifest.fanOutGroupId).toBe("group-concurrent-winner");
    expect(manifest.lanes[0]!.taskId).toBe(winner!.items[0]!.task.id);
  });
});
