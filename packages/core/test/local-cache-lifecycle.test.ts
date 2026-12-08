import { win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  applyLocalCacheLifecyclePlan,
  buildLocalCacheLifecyclePlan,
  localCacheArtifactKinds,
  type LocalCacheArtifact,
  type LocalCacheArtifactKind,
  type LocalCacheLifecyclePlan,
  type LocalCacheSnapshot
} from "../src/data-lifecycle/local-cache.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "../src/data-lifecycle/policy.js";
import { sha256 } from "../src/receipt.js";

const NOW = "2026-07-24T12:00:00.000Z";
const OLD = "2026-07-20T12:00:00.000Z";
const ROOT = "/tmp/serai-cache-fixture";

function safeGuards(): LocalCacheArtifact["guards"] {
  return {
    terminal: true,
    processAbsent: true,
    noLiveLease: true,
    noRecentHeartbeat: true,
    worktreeClean: true,
    commitsDurable: true,
    deliveryAcknowledged: true,
    dlqTerminal: true,
    rebuildable: true,
    notCurrentGeneration: true,
    noHold: true
  };
}

function artifact(overrides: Partial<LocalCacheArtifact> = {}): LocalCacheArtifact {
  return {
    id: "fleet:done",
    kind: "fleet",
    path: `${ROOT}/fleets/done`,
    bytes: 4096,
    modifiedAt: OLD,
    hotWindowHours: 24,
    guards: safeGuards(),
    ...overrides
  };
}

function snapshot(artifacts: LocalCacheArtifact[]): LocalCacheSnapshot {
  const bytesByKind = Object.fromEntries(localCacheArtifactKinds.map((kind) => [kind, 0])) as Record<
    LocalCacheArtifactKind,
    number
  >;
  for (const item of artifacts) bytesByKind[item.kind] += item.bytes;
  return {
    cacheRoot: ROOT,
    inspectedAt: NOW,
    totalBytes: artifacts.reduce((sum, item) => sum + item.bytes, 0),
    bytesByKind,
    artifacts
  };
}

function rebindPlanIdentity(
  plan: LocalCacheLifecyclePlan,
  identity: { policyVersion?: string; policyHash?: string }
): LocalCacheLifecyclePlan {
  const {
    hash: _hash,
    policyVersion: _policyVersion,
    policyHash: _policyHash,
    ...rest
  } = plan;
  const payload = { ...rest, ...identity };
  return { ...payload, hash: sha256(payload) } as LocalCacheLifecyclePlan;
}

describe("local cache lifecycle guard matrix", () => {
  it.each([
    ["active process", { processAbsent: false }, /process/],
    ["live lease", { noLiveLease: false }, /lease/],
    ["recent heartbeat", { noRecentHeartbeat: false }, /heartbeat/],
    ["dirty worktree", { worktreeClean: false }, /cleanliness/],
    ["unpushed commit", { commitsDurable: false }, /unpushed/],
    ["unacknowledged outbox", { deliveryAcknowledged: false }, /delivery/],
    ["unresolved DLQ", { dlqTerminal: false }, /DLQ/],
    ["operator hold", { noHold: false }, /hold/]
  ])("blocks %s with an explicit reason", (_label, guardOverride, reason) => {
    const item = artifact({ guards: { ...safeGuards(), ...guardOverride } });
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_guard", createdAt: NOW });
    expect(plan.totals).toMatchObject({ eligible: 0, blocked: 1, blockedBytes: item.bytes });
    expect(plan.items[0]?.blockedReasons.join(" ")).toMatch(reason);
  });

  it("treats missing guard evidence as ambiguity and never as permission", () => {
    const item = artifact({ guards: { noHold: true } });
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_ambiguous", createdAt: NOW });
    expect(plan.items[0]?.eligible).toBe(false);
    expect(plan.items[0]?.blockedReasons).toContain(
      "ambiguous: fleet, task, or run is not proven terminal"
    );
  });

  it("holds safe but young artifacts until the hot window passes", () => {
    const item = artifact({ modifiedAt: "2026-07-24T11:00:00.000Z" });
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_young", createdAt: NOW });
    expect(plan.totals).toMatchObject({ eligible: 0, blocked: 0, held: 1 });
  });
});

describe("local cache frozen plan apply", () => {
  it("mints only the current policy identity and refuses partial or stale overrides", () => {
    expect(buildLocalCacheLifecyclePlan(snapshot([artifact()]), {
      planId: "plan_identity",
      createdAt: NOW
    })).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(() => buildLocalCacheLifecyclePlan(snapshot([artifact()]), {
      planId: "plan_partial_identity",
      createdAt: NOW,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION
    })).toThrow(/re-plan required.*policy identity missing/i);
    expect(() => buildLocalCacheLifecyclePlan(snapshot([artifact()]), {
      planId: "plan_stale_identity",
      createdAt: NOW,
      policyVersion: "data-lifecycle.v1",
      policyHash: "f".repeat(64)
    })).toThrow(/re-plan required.*policy identity mismatched/i);
  });

  it("deletes only the exact unchanged candidate and accounts for reusable bytes", async () => {
    const item = artifact();
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_apply", createdAt: NOW });
    const removed: string[] = [];
    const result = await applyLocalCacheLifecyclePlan({
      inspect: () => item,
      remove: (path) => {
        removed.push(path);
      }
    }, plan, { planHash: plan.hash, now: NOW });

    expect(removed).toEqual([item.path]);
    expect(result.totals).toEqual({
      deleted: 1,
      deletedBytes: item.bytes,
      skipped: 0,
      blocked: 0,
      failed: 0
    });
    expect(result).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
  });

  it.each([
    ["missing", {}],
    ["mismatched", { policyVersion: "data-lifecycle.v1", policyHash: "f".repeat(64) }]
  ])("refuses a %s persisted identity before inspection or removal", async (_label, identity) => {
    const item = artifact();
    const current = buildLocalCacheLifecyclePlan(snapshot([item]), {
      planId: `plan_${_label}_identity`,
      createdAt: NOW
    });
    const plan = rebindPlanIdentity(current, identity);
    const adapter = {
      inspect: vi.fn(() => item),
      remove: vi.fn(() => undefined)
    };

    await expect(applyLocalCacheLifecyclePlan(adapter, plan, {
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(new RegExp(`re-plan required.*policy identity ${_label}`, "i"));
    expect(adapter.inspect).not.toHaveBeenCalled();
    expect(adapter.remove).not.toHaveBeenCalled();
  });

  it("rejects a coherently rehashed invalid expiry before inspection or removal", async () => {
    const item = artifact();
    const current = buildLocalCacheLifecyclePlan(snapshot([item]), {
      planId: "plan_invalid_persisted_expiry",
      createdAt: NOW
    });
    const { hash: _hash, ...withoutHash } = current;
    const payload = { ...withoutHash, expiresAt: "not-a-date" };
    const invalid = { ...payload, hash: sha256(payload) } as LocalCacheLifecyclePlan;
    const adapter = {
      inspect: vi.fn(() => item),
      remove: vi.fn(() => undefined)
    };

    await expect(applyLocalCacheLifecyclePlan(adapter, invalid, {
      planHash: invalid.hash,
      now: NOW
    })).rejects.toThrow(/expiresAt.*ISO|timestamp/i);
    expect(adapter.inspect).not.toHaveBeenCalled();
    expect(adapter.remove).not.toHaveBeenCalled();
  });

  it("blocks a race that changes artifact bytes or guard evidence after planning", async () => {
    const item = artifact();
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_race", createdAt: NOW });
    const result = await applyLocalCacheLifecyclePlan({
      inspect: () => artifact({ bytes: item.bytes + 1, guards: { ...safeGuards(), processAbsent: false } }),
      remove: () => {
        throw new Error("must not remove");
      }
    }, plan, { planHash: plan.hash, now: NOW });
    expect(result.totals).toMatchObject({ deleted: 0, blocked: 1 });
    expect(result.items[0]?.reason).toMatch(/changed after plan/);
  });

  it("is idempotent when an already-applied candidate is absent", async () => {
    const item = artifact();
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), { planId: "plan_replay", createdAt: NOW });
    const result = await applyLocalCacheLifecyclePlan({
      inspect: () => undefined,
      remove: () => {
        throw new Error("must not remove");
      }
    }, plan, { planHash: plan.hash, now: NOW });
    expect(result.totals).toMatchObject({ deleted: 0, skipped: 1 });
  });

  it("rejects tampered, mismatched, and expired plans", async () => {
    const item = artifact();
    const plan = buildLocalCacheLifecyclePlan(snapshot([item]), {
      planId: "plan_invalid",
      createdAt: NOW,
      expiresAt: "2026-07-24T12:05:00.000Z"
    });
    const adapter = { inspect: () => item, remove: () => undefined };
    await expect(applyLocalCacheLifecyclePlan(adapter, plan, { planHash: "wrong", now: NOW }))
      .rejects.toThrow(/hash mismatch/);
    await expect(applyLocalCacheLifecyclePlan(adapter, { ...plan, totalBytes: 1 }, {
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/hash mismatch/);
    await expect(applyLocalCacheLifecyclePlan(adapter, plan, {
      planHash: plan.hash,
      now: "2026-07-24T12:05:00.000Z"
    })).rejects.toThrow(/expired/);
  });
});

// The lifecycle deletes what a plan names. These rows build plans for a Windows host through the
// `platform` seam (the suite does not run on Windows) and use `path.win32` as the independent
// check that every accepted artifact really sits inside the accepted root.
describe("local cache lifecycle Windows roots", () => {
  const WIN_ROOT = "C:\\Users\\dev\\repo\\.serai\\cache";

  function windowsSnapshot(cacheRoot: string, paths: string[]): LocalCacheSnapshot {
    const input = snapshot(paths.map((path, index) => artifact({ id: `fleet:done-${index}`, path })));
    input.cacheRoot = cacheRoot;
    return input;
  }

  const build = (cacheRoot: string, paths: string[], platform: NodeJS.Platform = "win32") =>
    buildLocalCacheLifecyclePlan(windowsSnapshot(cacheRoot, paths), { planId: "plan_windows", createdAt: NOW, platform });

  it.each([
    ["a drive root", WIN_ROOT, `${WIN_ROOT}\\fleets\\done`],
    ["a drive root with a trailing separator", `${WIN_ROOT}\\`, `${WIN_ROOT}\\fleets\\done`],
    ["a drive root spelled with forward slashes", "C:/Users/dev/repo/.serai/cache", "C:/Users/dev/repo/.serai/cache/fleets/done"],
    ["mixed separators", WIN_ROOT, "C:/Users/dev/repo/.serai/cache\\outbox.archive\\batch-1"],
    ["a lower-case drive letter on the artifact", WIN_ROOT, "c:\\Users\\dev\\repo\\.serai\\cache\\fleets\\done"],
    ["a UNC share", "\\\\fileserver\\builds\\cache", "\\\\fileserver\\builds\\cache\\fleets\\done"]
  ])("accepts %s and keeps the artifact inside it", (_label, cacheRoot, path) => {
    const plan = build(cacheRoot, [path]);
    expect(plan.cacheRoot).toBe(cacheRoot);
    expect(plan.items[0]).toMatchObject({ artifact: { path }, eligible: true });
    const relativeToRoot = win32.relative(cacheRoot, path);
    expect(relativeToRoot).not.toBe("");
    expect(relativeToRoot.startsWith("..") || win32.isAbsolute(relativeToRoot)).toBe(false);
  });

  it.each([
    ["a relative root", "serai-cache"],
    ["a drive-relative root", "C:serai-cache"],
    ["a bare drive", "C:"],
    ["a drive-less rooted backslash path", "\\Users\\dev\\cache"],
    ["an extended-length device path", "\\\\?\\C:\\Users\\dev\\cache"],
    ["a DOS device path", "\\\\.\\C:\\Users\\dev\\cache"],
    ["a UNC server without a share", "\\\\fileserver"],
    ["a root with a parent step", "C:\\Users\\dev\\cache\\..\\other"],
    ["a root with a current-directory step", "C:\\Users\\dev\\.\\cache"],
    ["a root ending in a dot", "C:\\Users\\dev\\cache."],
    ["a root ending in a space", "C:\\Users\\dev\\cache "],
    ["a root with an empty segment", "C:\\Users\\\\dev\\cache"],
    ["a root naming a data stream", "C:\\Users\\dev\\cache:stream"],
    ["an empty root", ""]
  ])("refuses %s", (_label, cacheRoot) => {
    expect(() => build(cacheRoot, [`${WIN_ROOT}\\fleets\\done`])).toThrow(/^Local cache root must be absolute\.$/);
  });

  it.each([
    ["the cache root itself", WIN_ROOT],
    ["the cache root with a trailing separator", `${WIN_ROOT}\\`],
    ["the parent of the cache root", "C:\\Users\\dev\\repo\\.serai"],
    ["a sibling sharing the root's name prefix", `${WIN_ROOT}-evil\\fleets\\done`],
    ["the same path on another drive", "D:\\Users\\dev\\repo\\.serai\\cache\\fleets\\done"],
    ["the root spelled with different letter case", "C:\\Users\\Dev\\repo\\.serai\\cache\\fleets\\done"],
    ["an unrelated directory", "C:\\Windows\\System32"],
    ["a UNC share", "\\\\fileserver\\builds\\cache\\fleets\\done"],
    ["the administrative share of the same drive", "\\\\localhost\\C$\\Users\\dev\\repo\\.serai\\cache\\fleets\\done"]
  ])("refuses an artifact outside the root: %s", (_label, path) => {
    expect(() => build(WIN_ROOT, [path])).toThrow(/^Local cache artifact fleet:done-0 path must be inside the cache root\.$/);
  });

  it.each([
    ["a parent step out of the root", `${WIN_ROOT}\\..\\..\\secrets`],
    ["a parent step that stays inside", `${WIN_ROOT}\\fleets\\..\\fleets\\done`],
    ["a parent step hidden behind a trailing space", `${WIN_ROOT}\\fleets\\.. \\..\\..\\secrets`],
    ["a parent step hidden behind trailing dots", `${WIN_ROOT}\\fleets\\...\\secrets`],
    ["a name ending in a dot", `${WIN_ROOT}\\fleets\\done.`],
    ["a name ending in a space", `${WIN_ROOT}\\fleets\\done `],
    ["an alternate data stream", `${WIN_ROOT}\\fleets\\done::$DATA`],
    ["an empty segment", `${WIN_ROOT}\\\\fleets\\done`],
    ["a drive-relative path", "C:fleets\\done"],
    ["a drive-less rooted path", "\\Users\\dev\\repo\\.serai\\cache\\fleets\\done"],
    ["a POSIX path", `${ROOT}/fleets/done`],
    ["a relative path", "fleets\\done"],
    ["an extended-length device path", `\\\\?\\${WIN_ROOT}\\fleets\\done`],
    ["an embedded NUL", `${WIN_ROOT}\\fleets\\done\0`]
  ])("refuses an artifact whose spelling does not pin one location: %s", (_label, path) => {
    expect(() => build(WIN_ROOT, [path])).toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
  });

  it("refuses the whole plan when one artifact among valid ones is outside the root", () => {
    expect(() => build(WIN_ROOT, [`${WIN_ROOT}\\fleets\\done`, "C:\\Users\\dev\\Documents"]))
      .toThrow(/^Local cache artifact fleet:done-1 path must be inside the cache root\.$/);
  });

  it("matches a UNC root exactly", () => {
    const uncRoot = "\\\\fileserver\\builds\\cache";
    for (const path of [
      "\\\\fileserver\\other\\cache\\fleets\\done",
      "\\\\otherserver\\builds\\cache\\fleets\\done",
      "\\\\FILESERVER\\builds\\cache\\fleets\\done",
      "C:\\builds\\cache\\fleets\\done"
    ]) {
      expect(() => build(uncRoot, [path])).toThrow(/path must be inside the cache root\.$/);
    }
  });

  it("applies a Windows plan to exactly the planned paths", async () => {
    const path = `${WIN_ROOT}\\fleets\\done`;
    const input = windowsSnapshot(WIN_ROOT, [path]);
    const plan = buildLocalCacheLifecyclePlan(input, { planId: "plan_windows_apply", createdAt: NOW, platform: "win32" });
    const remove = vi.fn();
    const execution = await applyLocalCacheLifecyclePlan(
      { inspect: (candidate) => input.artifacts.find((item) => item.path === candidate), remove },
      plan,
      { planHash: plan.hash, now: "2026-07-24T12:05:00.000Z" }
    );
    expect(remove.mock.calls).toEqual([[path]]);
    expect(execution.totals).toMatchObject({ deleted: 1, failed: 0, blocked: 0 });
  });

  it.each(["linux", "darwin"] as const)("leaves the %s rule exactly as it was", (platform) => {
    // A Windows-shaped root is still not absolute on a POSIX host.
    expect(() => build(WIN_ROOT, [`${WIN_ROOT}\\fleets\\done`], platform)).toThrow(/^Local cache root must be absolute\.$/);
    expect(() => build("\\\\fileserver\\builds\\cache", ["\\\\fileserver\\builds\\cache\\x"], platform))
      .toThrow(/^Local cache root must be absolute\.$/);
    expect(() => build(ROOT, [`${WIN_ROOT}\\fleets\\done`], platform))
      .toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
    expect(() => build(ROOT, ["fleets/done"], platform))
      .toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
    const posixPlan = build(ROOT, [`${ROOT}/fleets/done`], platform);
    expect(posixPlan.items[0]).toMatchObject({ artifact: { path: `${ROOT}/fleets/done` }, eligible: true });
    // Same plan with no platform given on this host: the seam changes nothing off Windows.
    if (process.platform !== "win32") {
      const implicit = buildLocalCacheLifecyclePlan(windowsSnapshot(ROOT, [`${ROOT}/fleets/done`]), {
        planId: "plan_windows",
        createdAt: NOW
      });
      expect(implicit.hash).toBe(posixPlan.hash);
    }
  });

  // A UNC root written with forward slashes starts with `/`, but on Windows it is the same share
  // as its backslash spelling and gets the same containment rule.
  const UNC_SLASH_ROOT = "//fileserver/builds/cache";

  it.each([
    ["forward slashes throughout", UNC_SLASH_ROOT, `${UNC_SLASH_ROOT}/fleets/done`],
    ["a trailing separator on the root", `${UNC_SLASH_ROOT}/`, `${UNC_SLASH_ROOT}/fleets/done`],
    ["a backslash artifact under a forward-slash root", UNC_SLASH_ROOT, "\\\\fileserver\\builds\\cache\\fleets\\done"],
    ["a forward-slash artifact under a backslash root", "\\\\fileserver\\builds\\cache", `${UNC_SLASH_ROOT}/fleets/done`],
    ["a root whose two leading separators differ", "/\\fileserver\\builds\\cache", `${UNC_SLASH_ROOT}/fleets/done`],
    ["a share root with no directory below it", "//fileserver/builds", "//fileserver/builds/fleets"]
  ])("accepts a UNC root spelled with %s and keeps the artifact inside it", (_label, cacheRoot, path) => {
    const plan = build(cacheRoot, [path]);
    expect(plan.cacheRoot).toBe(cacheRoot);
    expect(plan.items[0]).toMatchObject({ artifact: { path }, eligible: true });
    const relativeToRoot = win32.relative(cacheRoot, path);
    expect(relativeToRoot).not.toBe("");
    expect(relativeToRoot.startsWith("..") || win32.isAbsolute(relativeToRoot)).toBe(false);
  });

  it.each([
    ["the cache root itself", UNC_SLASH_ROOT],
    ["the parent of the cache root", "//fileserver/builds"],
    ["a sibling sharing the root's name prefix", `${UNC_SLASH_ROOT}-evil/fleets/done`],
    ["another share on the same server", "//fileserver/other/cache/fleets/done"],
    ["the same share on another server", "//otherserver/builds/cache/fleets/done"],
    ["the server in different letter case", "//FILESERVER/builds/cache/fleets/done"],
    ["a drive path", "C:\\builds\\cache\\fleets\\done"],
    ["a drive path spelled with forward slashes", "C:/builds/cache/fleets/done"],
    ["an unrelated share in backslashes", "\\\\fileserver\\secrets\\keys"]
  ])("refuses an artifact outside a forward-slash UNC root: %s", (_label, path) => {
    expect(() => build(UNC_SLASH_ROOT, [path])).toThrow(/^Local cache artifact fleet:done-0 path must be inside the cache root\.$/);
  });

  it.each([
    ["a slash-rooted path that only shares the text after the share", "/builds/cache/fleets/done"],
    ["a parent step out of the root", `${UNC_SLASH_ROOT}/../../secrets`],
    ["a parent step that stays inside", `${UNC_SLASH_ROOT}/fleets/../fleets/done`],
    ["a name ending in a dot", `${UNC_SLASH_ROOT}/fleets/done.`],
    ["an alternate data stream", `${UNC_SLASH_ROOT}/fleets/done:stream`],
    ["an empty segment", `${UNC_SLASH_ROOT}//fleets/done`],
    ["a relative path", "fleets/done"],
    ["an extended-length device path", "//?/UNC/fileserver/builds/cache/fleets/done"]
  ])("refuses an artifact under a forward-slash UNC root whose spelling does not pin one location: %s", (_label, path) => {
    expect(() => build(UNC_SLASH_ROOT, [path])).toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
  });

  it.each([
    ["a server without a share", "//fileserver"],
    ["a server with a trailing separator and no share", "//fileserver/"],
    ["an extended-length device path", "//?/C:/Users/dev/cache"],
    ["an extended-length UNC device path", "//?/UNC/fileserver/builds/cache"],
    ["a DOS device path", "//./C:/Users/dev/cache"],
    ["three leading separators", "///fileserver/builds/cache"],
    ["two separators and nothing else", "//"],
    ["a share naming a data stream", "//fileserver/builds:stream/cache"],
    ["a root with a parent step", "//fileserver/builds/cache/../other"],
    ["a root ending in a dot", "//fileserver/builds/cache."],
    ["a root with an empty segment", "//fileserver/builds//cache"]
  ])("refuses a forward-slash UNC root that is not a fully qualified share: %s", (_label, cacheRoot) => {
    expect(() => build(cacheRoot, [`${cacheRoot}/fleets/done`])).toThrow(/^Local cache root must be absolute\.$/);
  });

  it("refuses the whole plan when one artifact among valid ones is outside a forward-slash UNC root", () => {
    expect(() => build(UNC_SLASH_ROOT, [`${UNC_SLASH_ROOT}/fleets/done`, "//fileserver/secrets/keys"]))
      .toThrow(/^Local cache artifact fleet:done-1 path must be inside the cache root\.$/);
  });

  it.each(["linux", "darwin"] as const)("leaves a double-slash root under the %s slash rule exactly as it was", (platform) => {
    // POSIX collapses the leading slashes into one root; the historical rule only asks for `/`.
    const plan = build(UNC_SLASH_ROOT, [`${ROOT}/fleets/done`], platform);
    expect(plan.cacheRoot).toBe(UNC_SLASH_ROOT);
    expect(plan.items[0]).toMatchObject({ artifact: { path: `${ROOT}/fleets/done` }, eligible: true });
    expect(() => build(UNC_SLASH_ROOT, ["fleets/done"], platform))
      .toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
    expect(() => build(UNC_SLASH_ROOT, ["\\\\fileserver\\builds\\cache\\fleets\\done"], platform))
      .toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
  });

  it("keeps the historical rule for a slash-rooted root on a Windows host", () => {
    // Slash-rooted roots were already accepted on every host and keep their existing rule.
    const plan = build(ROOT, [`${ROOT}/fleets/done`]);
    expect(plan.items[0]?.eligible).toBe(true);
    expect(() => build(ROOT, [`${WIN_ROOT}\\fleets\\done`]))
      .toThrow(/^Local cache artifact fleet:done-0 path must be absolute\.$/);
  });
});
