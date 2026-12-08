import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createReceipt,
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION,
  InMemoryHubStore,
  sha256,
  type LocalCacheLifecyclePlan
} from "@serai/core";
import {
  handleLocalCacheLifecycleCommand,
  inspectLocalCacheLifecycle,
  readLocalCachePlan,
  relativePathLeavesCacheRoot
} from "../src/local-cache-lifecycle.js";

const NOW = new Date("2026-07-24T12:00:00.000Z");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-cache-lifecycle-"));
  roots.push(root);
  const cache = join(root, ".serai", "cache");
  mkdirSync(cache, { recursive: true });
  return realpathSync(cache);
}

function writeFleet(cache: string, input: {
  id?: string;
  status?: "completed" | "failed" | "spawned";
  pid?: number;
  worktreePath?: string;
  held?: boolean;
} = {}): string {
  const fleet = join(cache, "fleets", input.id ?? "done");
  mkdirSync(fleet, { recursive: true });
  writeFileSync(join(fleet, "manifest.json"), JSON.stringify({
    lanes: [{
      status: input.status ?? "completed",
      ...(input.pid ? { pid: input.pid } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {})
    }]
  }));
  writeFileSync(join(fleet, "conductor.log"), "finished\n");
  if (input.held) writeFileSync(join(fleet, ".lifecycle-hold"), "incident\n");
  const old = new Date("2026-07-20T00:00:00.000Z");
  for (const file of ["manifest.json", "conductor.log", ...(input.held ? [".lifecycle-hold"] : [])]) {
    utimesSync(join(fleet, file), old, old);
  }
  utimesSync(fleet, old, old);
  return fleet;
}

describe("local cache host inspection", () => {
  it("collects fleet artifact metadata during the inventory traversal", () => {
    const cache = fixtureRoot();
    const fleet = writeFleet(cache);
    const nested = join(fleet, "logs");
    mkdirSync(nested);
    writeFileSync(join(nested, "lane.log"), "nested output\n");
    const visited = new Map<string, number>();
    const listed = new Map<string, number>();

    const snapshot = inspectLocalCacheLifecycle(cache, {
      now: NOW,
      dependencies: {
        isProcessAlive: () => false,
        git: () => "",
        lstat: (path) => {
          visited.set(path, (visited.get(path) ?? 0) + 1);
          return lstatSync(path);
        },
        readdir: (path) => {
          listed.set(path, (listed.get(path) ?? 0) + 1);
          return readdirSync(path);
        }
      }
    });

    const fleetPaths = [
      fleet,
      join(fleet, "manifest.json"),
      join(fleet, "conductor.log"),
      nested,
      join(nested, "lane.log")
    ];
    expect(Object.fromEntries(fleetPaths.map((path) => [path, visited.get(path)]))).toEqual(
      Object.fromEntries(fleetPaths.map((path) => [path, 1]))
    );
    expect(listed.get(fleet)).toBe(1);
    expect(listed.get(nested)).toBe(1);

    const artifact = snapshot.artifacts.find((item) => item.path === fleet)!;
    expect(artifact.bytes).toBe(fleetPaths.reduce((bytes, path) => bytes + lstatSync(path).size, 0));
    const latestMtime = Math.max(...fleetPaths.map((path) => lstatSync(path).mtimeMs));
    expect(artifact.modifiedAt).toBe(new Date(latestMtime).toISOString());
    expect(artifact.metadata?.containsSymlink).toBe(false);
  });

  // Maintainer follow-up to #386: the inventory walk never descends a symlinked `fleets` root, so
  // its children are missing from the walk's per-fleet totals. They must stay fleet artifacts with
  // their liveness guards, not fall through to an unguarded "other" entry.
  it("keeps the fleet guards for fleets under a symlinked fleets root", () => {
    const cache = fixtureRoot();
    const elsewhere = join(cache, "..", "fleets-on-another-disk");
    mkdirSync(join(elsewhere, "live"), { recursive: true });
    writeFileSync(join(elsewhere, "live", "manifest.json"), JSON.stringify({ lanes: [{ status: "spawned", pid: 321 }] }));
    writeFileSync(join(elsewhere, "live", "conductor.log"), "running\n");
    writeFileSync(join(elsewhere, "stray.txt"), "not a fleet\n");
    // The third argument is ignored everywhere but Windows, where it asks for a junction: a plain
    // symlink needs Developer Mode or the symbolic-link privilege there and fails EPERM without one.
    // The inventory cares about one property of the alias, asserted on every host: lstat reports the
    // fleets root as a link, so the walk does not descend it.
    symlinkSync(elsewhere, join(cache, "fleets"), "junction");
    expect(lstatSync(join(cache, "fleets")).isSymbolicLink()).toBe(true);

    const snapshot = inspectLocalCacheLifecycle(cache, {
      now: NOW,
      dependencies: { isProcessAlive: (pid) => pid === 321, git: () => "" }
    });

    const live = snapshot.artifacts.find((item) => item.path === join(cache, "fleets", "live"))!;
    expect(live).toMatchObject({
      id: "fleet:live",
      kind: "fleet",
      guards: { terminal: false, processAbsent: false, noLiveLease: false },
      metadata: { laneCount: 1, containsSymlink: false }
    });
    const files = ["manifest.json", "conductor.log"].map((name) => join(elsewhere, "live", name));
    expect(live.bytes).toBe(lstatSync(join(elsewhere, "live")).size + files.reduce((bytes, path) => bytes + lstatSync(path).size, 0));
    expect(snapshot.artifacts.find((item) => item.path === join(cache, "fleets", "stray.txt"))).toMatchObject({ id: "other:stray.txt", kind: "other" });
  });

  it("reports fleet/worktree/log/archive/DLQ byte categories without deleting anything", () => {
    const cache = fixtureRoot();
    writeFleet(cache);
    mkdirSync(join(cache, "outbox.archive"), { recursive: true });
    writeFileSync(join(cache, "outbox.archive", "old.dropped.jsonl.gz"), "archive");
    writeFileSync(join(cache, "outbox.dlq.jsonl"), "unresolved");
    const snapshot = inspectLocalCacheLifecycle(cache, {
      now: NOW,
      dependencies: { isProcessAlive: () => false, git: () => "" }
    });

    expect(snapshot.totalBytes).toBeGreaterThan(0);
    expect(snapshot.bytesByKind.fleet).toBeGreaterThan(0);
    expect(snapshot.bytesByKind.log).toBeGreaterThan(0);
    expect(snapshot.bytesByKind.archive).toBeGreaterThan(0);
    expect(snapshot.bytesByKind.dlq).toBeGreaterThan(0);
    expect(snapshot.artifacts.find((item) => item.kind === "fleet")?.guards).toMatchObject({
      terminal: true,
      processAbsent: true,
      noLiveLease: true
    });
    expect(snapshot.artifacts.find((item) => item.kind === "dlq")?.guards.dlqTerminal).toBe(false);
  });

  it("blocks active PIDs, dirty worktrees, unpushed heads, recent heartbeats, and holds", () => {
    const cache = fixtureRoot();
    const worktree = join(cache, "worktree");
    mkdirSync(worktree);
    writeFleet(cache, { pid: 321, worktreePath: worktree, held: true });
    const snapshot = inspectLocalCacheLifecycle(cache, {
      now: NOW,
      dependencies: {
        isProcessAlive: (pid) => pid === 321,
        git: (_cwd, args) => args[0] === "status" ? " M source.ts" : ""
      }
    });
    const fleet = snapshot.artifacts.find((item) => item.kind === "fleet")!;
    expect(fleet.guards).toMatchObject({
      processAbsent: false,
      worktreeClean: false,
      commitsDurable: false,
      noHold: false
    });
  });
});

describe("local cache lifecycle CLI contract", () => {
  it("persists a mode-0600 frozen plan, requires an explicit apply flag, and applies it once", async () => {
    const cache = fixtureRoot();
    const fleet = writeFleet(cache);
    const dependencies = { isProcessAlive: () => false as const, git: () => "origin/main" };
    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies
    });
    const planPath = String(planned.planPath);
    const plan = readLocalCachePlan(planPath);
    expect(statSync(planPath).mode & 0o777).toBe(0o600);
    expect(plan).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(plan.items.find((item) => item.artifact.path === fleet)?.eligible).toBe(true);
    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: plan.hash },
      now: NOW,
      dependencies
    })).rejects.toThrow(/requires --apply/);

    const applied = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: plan.hash, apply: true },
      now: NOW,
      dependencies
    });
    expect(applied.execution).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      totals: { deleted: 1, failed: 0 }
    });
    expect(() => readFileSync(join(fleet, "manifest.json"))).toThrow();

    const replayed = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: plan.hash, apply: true },
      now: NOW,
      dependencies
    });
    expect(replayed.execution).toMatchObject({ totals: { deleted: 0, skipped: 1 } });
  });

  it.each([
    ["emptied (the name survived, the content did not)", () => ""],
    ["cut short", (whole: string) => whole.slice(0, Math.floor(whole.length / 2))],
    ["missing", () => undefined]
  ])("refuses to apply a plan file that is %s, and removes nothing", async (_label, tear) => {
    const cache = fixtureRoot();
    const fleet = writeFleet(cache);
    const dependencies = { isProcessAlive: () => false as const, git: () => "origin/main" };
    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies
    });
    const planPath = String(planned.planPath);
    const planHash = readLocalCachePlan(planPath).hash;
    const torn = tear(readFileSync(planPath, "utf8"));
    if (torn === undefined) rmSync(planPath);
    else writeFileSync(planPath, torn, "utf8");

    expect(() => readLocalCachePlan(planPath)).toThrow(/^Invalid local cache lifecycle plan\.$/);
    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash, apply: true },
      now: NOW,
      dependencies
    })).rejects.toThrow(/^Invalid local cache lifecycle plan\.$/);
    expect(readFileSync(join(fleet, "manifest.json"), "utf8").length).toBeGreaterThan(0);

    // Planning again rebuilds a plan that applies.
    const replanned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies
    });
    const applied = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: {
        cacheDir: cache,
        file: String(replanned.planPath),
        planHash: readLocalCachePlan(String(replanned.planPath)).hash,
        apply: true
      },
      now: NOW,
      dependencies
    });
    expect(applied.execution).toMatchObject({ totals: { deleted: 1, failed: 0 } });
  });

  it("stages the plan under a name no other planner of this process id can share, and leaves none behind", async () => {
    const cache = fixtureRoot();
    writeFleet(cache);
    const planPath = join(cache, "lifecycle-plans", "explicit-plan.json");
    mkdirSync(join(cache, "lifecycle-plans"), { recursive: true });
    // The name the plan used to stage under: one per process id.
    const pidOnlyStaging = `${planPath}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another planner's staging bytes", "utf8");

    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache, file: planPath },
      now: NOW,
      dependencies: { isProcessAlive: () => false as const, git: () => "origin/main" }
    });

    expect(String(planned.planPath)).toBe(planPath);
    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another planner's staging bytes");
    expect(readLocalCachePlan(planPath).hash).toMatch(/^[a-f0-9]{64}$/);
    expect(statSync(planPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(cache, "lifecycle-plans")).filter((name) => name.endsWith(".tmp")))
      .toEqual([`explicit-plan.json.${process.pid}.tmp`]);
  });

  it("keeps a stale plan file diagnosable but refuses it before host removal", async () => {
    const cache = fixtureRoot();
    const worktree = join(cache, "worktree");
    mkdirSync(worktree);
    const fleet = writeFleet(cache, { pid: 321, worktreePath: worktree });
    const dependencies = {
      isProcessAlive: vi.fn(() => false as const),
      git: vi.fn(() => "origin/main")
    };
    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies
    });
    const planPath = String(planned.planPath);
    const current = readLocalCachePlan(planPath);
    const {
      hash: _hash,
      policyVersion: _policyVersion,
      policyHash: _policyHash,
      ...rest
    } = current;
    const payload = {
      ...rest,
      policyVersion: "data-lifecycle.v1",
      policyHash: "f".repeat(64)
    };
    const stale = { ...payload, hash: sha256(payload) } as LocalCacheLifecyclePlan;
    writeFileSync(planPath, `${JSON.stringify(stale, null, 2)}\n`);

    expect(readLocalCachePlan(planPath)).toMatchObject({
      id: stale.id,
      policyVersion: "data-lifecycle.v1"
    });
    dependencies.isProcessAlive.mockClear();
    dependencies.git.mockClear();
    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: stale.hash, apply: true },
      now: NOW,
      dependencies
    })).rejects.toThrow(/re-plan required.*policy identity mismatched/i);
    expect(dependencies.isProcessAlive).not.toHaveBeenCalled();
    expect(dependencies.git).not.toHaveBeenCalled();
    expect(readFileSync(join(fleet, "manifest.json"), "utf8")).toContain("completed");
  });

  it("rejects a plan file outside the selected cache root", async () => {
    const cache = fixtureRoot();
    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache, file: join(cache, "..", "escape.json") },
      now: NOW
    })).rejects.toThrow(/^Refusing lifecycle action outside or at cache root\.$/);
  });

  it("refuses a plan file at the cache root itself with the same fixed text", async () => {
    const cache = fixtureRoot();
    const refusal = handleLocalCacheLifecycleCommand({ command: "cache:lifecycle-plan", flags: { cacheDir: cache, file: cache }, now: NOW });
    await expect(refusal).rejects.toThrow(/^Refusing lifecycle action outside or at cache root\.$/);
  });

  it("refuses a cache root that is a file without naming it", async () => {
    const cache = fixtureRoot();
    const file = join(cache, "not-a-directory");
    writeFileSync(file, "x");
    expect(() => inspectLocalCacheLifecycle(file, { now: NOW })).toThrow(/^Local cache root is not a directory\.$/);
    await expect(handleLocalCacheLifecycleCommand({ command: "cache:lifecycle-plan", flags: { cacheDir: file }, now: NOW }))
      .rejects.toThrow(/^Local cache root is not a directory\.$/);
  });

  it("refuses a plan made for another cache root without naming either root, and removes nothing", async () => {
    const planned = fixtureRoot();
    const other = fixtureRoot();
    writeFleet(planned);
    const fleet = writeFleet(other);
    const dependencies = { isProcessAlive: () => false as const, git: () => "origin/main" };
    const made = await handleLocalCacheLifecycleCommand({ command: "cache:lifecycle-plan", flags: { cacheDir: planned }, now: NOW, dependencies });
    const plan = readLocalCachePlan(String(made.planPath));
    const moved = join(other, "moved-plan.json");
    writeFileSync(moved, JSON.stringify(plan));

    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: other, file: moved, planHash: plan.hash, apply: true },
      now: NOW,
      dependencies
    })).rejects.toThrow(/^Local cache plan root mismatch\.$/);
    expect(readFileSync(join(fleet, "manifest.json"), "utf8")).toContain("completed");
  });

  // The removal-time refusals guard the window between the apply-time inspection and the removal.
  // The process probe runs inside that inspection, after the artifact was measured, so swapping
  // the directory from it reproduces the window without a second process.
  it.each([
    ["the target itself became a link", "done", /^Refusing lifecycle deletion of symlink target\.$/],
    ["a parent became a link out of the root", "", /^Refusing lifecycle action through a path outside cache root\.$/]
  ] as const)("reports a removal refused because %s with fixed text and removes nothing", async (_label, swapped, refusal) => {
    const cache = fixtureRoot();
    const fleet = writeFleet(cache, { pid: 321 });
    const outside = join(cache, "..", "..", "moved-out");
    let armed = false;
    const dependencies = {
      isProcessAlive: () => {
        if (armed) {
          armed = false;
          const live = join(cache, "fleets", swapped);
          renameSync(live, outside);
          symlinkSync(outside, live, "junction");
        }
        return false as const;
      },
      git: () => "origin/main"
    };
    const made = await handleLocalCacheLifecycleCommand({ command: "cache:lifecycle-plan", flags: { cacheDir: cache }, now: NOW, dependencies });
    const plan = readLocalCachePlan(String(made.planPath));

    armed = true;
    const applied = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: String(made.planPath), planHash: plan.hash, apply: true },
      now: NOW,
      dependencies
    });

    expect(armed).toBe(false);
    const items = (applied.execution as { items: Array<{ path: string; status: string; reason?: string }> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: fleet, status: "failed" });
    expect(items[0]!.reason).toMatch(refusal);
    expect(readFileSync(join(outside, swapped ? "" : "done", "manifest.json"), "utf8")).toContain("completed");
  });

  it("preflights the deterministic apply receipt before removing a local artifact", async () => {
    const cache = fixtureRoot();
    const fleet = writeFleet(cache);
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const scope = {
      runtimeStore,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    };
    const dependencies = { isProcessAlive: () => false as const, git: () => "origin/main" };
    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies,
      ...scope
    });
    const planPath = String(planned.planPath);
    const plan = readLocalCachePlan(planPath);
    runtimeStore.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "destructive",
      status: "executed",
      idempotencyKey: `local-cache-lifecycle:apply:${plan.id}:${plan.hash}`,
      input: { collision: true }
    }));

    await expect(handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: plan.hash, apply: true },
      now: NOW,
      dependencies,
      ...scope
    })).rejects.toThrow(/local cache.*idempotency|idempotency.*collision/i);
    expect(readFileSync(join(fleet, "manifest.json"), "utf8")).toContain("completed");
  });

  it("emits safe host metrics and receipts without persisting local paths", async () => {
    const cache = fixtureRoot();
    writeFleet(cache);
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const planned = await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-plan",
      flags: { cacheDir: cache },
      now: NOW,
      dependencies: { isProcessAlive: () => false, git: () => "origin/main" },
      runtimeStore,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    const planPath = String(planned.planPath);
    const plan = readLocalCachePlan(planPath);
    await handleLocalCacheLifecycleCommand({
      command: "cache:lifecycle-apply",
      flags: { cacheDir: cache, file: planPath, planHash: plan.hash, apply: true },
      now: NOW,
      dependencies: { isProcessAlive: () => false, git: () => "origin/main" },
      runtimeStore,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    expect(runtimeStore.snapshot().metricSnapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricKey: "lifecycle.host.total_bytes" }),
      expect.objectContaining({ metricKey: "lifecycle.host.budget_bytes" }),
      expect.objectContaining({ metricKey: "lifecycle.host.eligible_bytes" }),
      expect.objectContaining({ metricKey: "lifecycle.host.blocked_bytes" }),
      expect.objectContaining({ metricKey: "lifecycle.host.unresolved_dlq" })
    ]));
    const receipts = runtimeStore.snapshot().receipts.filter((candidate) =>
      ["hub_local_cache_lifecycle_plan", "hub_local_cache_lifecycle_apply"].includes(candidate.toolName)
    );
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) {
      expect(receipt.metadata).toMatchObject({
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH,
        localPathsPersisted: false,
        localCacheLifecycle: {
          policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
          policyHash: DATA_LIFECYCLE_POLICY_HASH
        }
      });
      const safe = receipt.metadata?.localCacheLifecycle as {
        operation: string;
        planId: string;
        planHash: string;
        policyVersion: string;
        policyHash: string;
      };
      expect(receipt.inputHash).toBe(sha256({
        operation: safe.operation,
        planId: safe.planId,
        planHash: safe.planHash,
        policyVersion: safe.policyVersion,
        policyHash: safe.policyHash
      }));
      expect(receipt.outputHash).toBe(sha256(receipt.metadata?.localCacheLifecycle));
      expect(JSON.stringify(receipt)).not.toContain(cache);
    }
  });
});

// The predicate behind both cache-root checks (the plan file and the artifact about to be removed).
// Windows behaviour runs through the path-API seam: `relative()` answers with an absolute path for
// a target on another drive or share, and that answer never starts with `..`.
describe("relativePathLeavesCacheRoot", () => {
  const cacheRoot = "C:\\repo\\.serai\\cache";

  it.each([
    ["another drive", "D:\\repo\\.serai\\cache\\fleet\\run"],
    ["a drive root", "D:\\"],
    ["a share", "\\\\server\\share\\cache\\fleet"],
    ["the parent directory", "C:\\repo\\.serai"],
    ["a sibling directory", "C:\\repo\\.serai\\cache-old\\fleet"]
  ])("reports a target on %s as outside the cache root on Windows", (_label, target) => {
    expect(relativePathLeavesCacheRoot(win32.relative(cacheRoot, target), win32)).toBe(true);
  });

  it.each([
    ["a child", "C:\\repo\\.serai\\cache\\fleet"],
    ["a deep child", "C:\\repo\\.serai\\cache\\fleet\\run\\manifest.json"],
    ["a child whose name starts with two dots", "C:\\repo\\.serai\\cache\\..keep"],
    ["a child spelled with another drive-letter case", "c:\\repo\\.serai\\cache\\fleet"]
  ])("keeps %s inside the cache root on Windows", (_label, target) => {
    expect(relativePathLeavesCacheRoot(win32.relative(cacheRoot, target), win32)).toBe(false);
  });

  it("gives the same answers as before under the POSIX grammar", () => {
    const root = "/repo/.serai/cache";
    expect(relativePathLeavesCacheRoot(posix.relative(root, "/repo/.serai/cache/fleet"), posix)).toBe(false);
    expect(relativePathLeavesCacheRoot(posix.relative(root, "/repo/.serai/cache/..keep"), posix)).toBe(false);
    expect(relativePathLeavesCacheRoot(posix.relative(root, "/repo/.serai/cache/D:"), posix)).toBe(false);
    expect(relativePathLeavesCacheRoot(posix.relative(root, "/repo/.serai"), posix)).toBe(true);
    expect(relativePathLeavesCacheRoot(posix.relative(root, "/elsewhere/x"), posix)).toBe(true);
    // The root itself is an empty answer; the callers refuse it separately.
    expect(relativePathLeavesCacheRoot(posix.relative(root, root), posix)).toBe(false);
  });
});
