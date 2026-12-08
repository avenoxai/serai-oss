import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";

import { handleDelegationCommand } from "../src/handlers/delegation.js";
import {
  assertFleetLaunchNotNested,
  classifyNestedFleetLaunch,
  nestedFleetLaunchError
} from "../src/fleet-lanes.js";

/**
 * DB31-9. An integrator lane once launched a child fleet from inside its own worktree
 * (review-7d-0829-final-gap-fixes): the child's manifest, lane worktrees and logs were written
 * into `<parent lane>/.serai/cache/fleets/…`, so the parent's teardown deleted the whole child
 * fleet, and the parent's doctor census never saw the child's lanes because it only scans the
 * primary checkout's cache.
 *
 * The signature the guard keys on is the manifest path passing through `/.serai/cache/fleets/`
 * more than once — that is exactly "a fleet inside a fleet's lane", and it does not fire on a
 * normal launch (one segment) or on a launch whose state is deliberately pointed elsewhere.
 */

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-nested-fleet-"));
  roots.push(root);
  return root;
}

const FLEET_MANIFEST = {
  schemaVersion: 1,
  kind: "serai-fleet-manifest",
  lanes: [{ laneId: "lane-a", status: "delegated" }]
} as const;

/** `<root>/.serai/cache/fleets/<parent>/worktrees/<lane>/.serai/cache/fleets/<child>/manifest.json` */
function nestedManifestPath(root: string, parent = "parent-fleet", lane = "L1", child = "child-fleet"): string {
  return join(
    root, ".serai", "cache", "fleets", parent, "worktrees", lane,
    ".serai", "cache", "fleets", child, "manifest.json"
  );
}

/** `<root>/.serai/cache/fleets/<group>/manifest.json` — the ordinary, correct shape. */
function primaryManifestPath(root: string, group = "solo-fleet"): string {
  return join(root, ".serai", "cache", "fleets", group, "manifest.json");
}

function writeManifest(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(FLEET_MANIFEST), "utf8");
  return path;
}

function launchOnly(manifestPath: string, extraFlags: Record<string, unknown> = {}) {
  return handleDelegationCommand({
    command: "fleet:launch",
    flags: { manifest: manifestPath, only: "lane-a", surface: "codex", ...extraFlags },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    argv: ["node", "hub", "fleet", "launch"],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  });
}

describe("classifyNestedFleetLaunch", () => {
  it("passes an ordinary fleet manifest in the primary checkout", () => {
    expect(classifyNestedFleetLaunch("/Users/dev/repo/.serai/cache/fleets/wave-1/manifest.json")).toBeUndefined();
  });

  it("passes a manifest that lives nowhere near a fleet cache", () => {
    expect(classifyNestedFleetLaunch("/tmp/scratch/manifest.json")).toBeUndefined();
  });

  it("names the parent group, the child group and the checkout to re-run from", () => {
    const nested = classifyNestedFleetLaunch(
      "/Users/dev/repo/.serai/cache/fleets/parent-fleet/worktrees/L1/.serai/cache/fleets/child-fleet/manifest.json"
    );

    expect(nested).toEqual({
      parentGroupId: "parent-fleet",
      childGroupId: "child-fleet",
      primaryRoot: "/Users/dev/repo",
      groupChain: ["parent-fleet", "child-fleet"]
    });
  });

  it("reports the OUTERMOST fleet as the parent when lanes nest more than twice", () => {
    const nested = classifyNestedFleetLaunch(
      "/repo/.serai/cache/fleets/a/worktrees/L1/.serai/cache/fleets/b/worktrees/L2/.serai/cache/fleets/c/manifest.json"
    );

    // The outermost fleet is the one whose teardown deletes everything below it.
    expect(nested?.parentGroupId).toBe("a");
    expect(nested?.childGroupId).toBe("c");
    expect(nested?.groupChain).toEqual(["a", "b", "c"]);
  });

  it("resolves a relative path before classifying it", () => {
    const relative = classifyNestedFleetLaunch(
      ".serai/cache/fleets/p/worktrees/L1/.serai/cache/fleets/c/manifest.json"
    );

    // Asserted on the tail, not the head: the process cwd may itself sit inside a fleet cache
    // (this suite runs from a lane worktree), and that only adds OUTER groups to the chain.
    expect(relative?.groupChain.slice(-2)).toEqual(["p", "c"]);
    expect(relative?.childGroupId).toBe("c");
  });
});

describe("nestedFleetLaunchError", () => {
  it("names both groups, the checkout to re-run from, and the override", () => {
    const nested = classifyNestedFleetLaunch(
      "/Users/dev/repo/.serai/cache/fleets/parent-fleet/worktrees/L1/.serai/cache/fleets/child-fleet/manifest.json"
    );
    const message = nestedFleetLaunchError(nested!);

    expect(message).toContain("parent-fleet");
    expect(message).toContain("child-fleet");
    expect(message).toContain("/Users/dev/repo");
    expect(message).toContain("--yes");
  });
});

describe("hub fleet launch nested-fleet refusal", () => {
  it("refuses --only against a manifest nested inside a parent lane worktree", async () => {
    const root = makeRoot();
    const manifestPath = writeManifest(nestedManifestPath(root));

    await expect(launchOnly(manifestPath)).rejects.toThrow(/parent-fleet/);
  });

  it("names the child fleet and the checkout to re-run from in the refusal", async () => {
    const root = makeRoot();
    const manifestPath = writeManifest(nestedManifestPath(root));

    const error = await launchOnly(manifestPath).then(
      () => undefined,
      (caught: Error) => caught
    );

    expect(error?.message).toContain("child-fleet");
    expect(error?.message).toContain(root);
  });

  it("launches anyway when the operator passes the existing --yes confirmation", async () => {
    const root = makeRoot();
    const manifestPath = writeManifest(nestedManifestPath(root));

    const result = await launchOnly(manifestPath, { yes: true });

    expect(result).toMatchObject({ manifestPath, laneId: "lane-a", spawned: false, provisioned: false });
  });

  it("leaves an ordinary primary-checkout manifest alone", async () => {
    const root = makeRoot();
    const manifestPath = writeManifest(primaryManifestPath(root));

    const result = await launchOnly(manifestPath);

    expect(result).toMatchObject({ manifestPath, laneId: "lane-a" });
  });

  it("refuses the full --file launch before it writes anything into the parent lane", async () => {
    const root = makeRoot();
    const manifestPath = nestedManifestPath(root);
    mkdirSync(dirname(manifestPath), { recursive: true });
    const lanesPath = join(root, "lanes.json");
    writeFileSync(lanesPath, JSON.stringify([
      { instructions: "implement lane alpha", laneClaims: [], laneRole: "executor", metadata: { laneId: "alpha" } }
    ]), "utf8");

    await expect(handleDelegationCommand({
      command: "fleet:launch",
      flags: { file: lanesPath, manifest: manifestPath, surface: "codex" },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "fleet", "launch"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    })).rejects.toThrow(/parent-fleet/);
  });

  it("stops refusing the full --file launch once --yes is given", async () => {
    const root = makeRoot();
    const manifestPath = nestedManifestPath(root);
    mkdirSync(dirname(manifestPath), { recursive: true });
    const lanesPath = join(root, "lanes.json");
    writeFileSync(lanesPath, JSON.stringify([
      { instructions: "implement lane alpha", laneClaims: [], laneRole: "executor", metadata: { laneId: "alpha" } }
    ]), "utf8");

    // The launch may still fail for its own reasons in this fixture; what it must NOT do is fail
    // on the nesting refusal after the operator explicitly confirmed it.
    const error = await handleDelegationCommand({
      command: "fleet:launch",
      flags: { file: lanesPath, manifest: manifestPath, surface: "codex", yes: true },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "fleet", "launch"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    }).then(() => undefined, (caught: Error) => caught);

    expect(error?.message ?? "").not.toMatch(/child-fleet/);
  });
});

/**
 * ROUND 2 (review MAJOR 1). Two corrections to the guard's premise.
 *
 * (1) `--fleetDir` — not the manifest path — is what actually decides where the child's LANE
 *     WORKTREES land (`handlers/delegation.ts` passes `boundProjectFlagPath(flags, "fleetDir")`
 *     straight into `buildFleetLocalPlan`). The manifest path only decides them when `--fleetDir`
 *     is absent. So a launch whose manifest sits in the primary cache but whose `--fleetDir`
 *     points into a parent lane writes the whole child fleet inside that lane while the
 *     manifest-only guard passes.
 *
 * (2) The default manifest path is NOT the lane worktree's cache. `resolveSeraiCacheDir`
 *     converges a linked worktree that carries the same workspace+project binding as the primary
 *     checkout onto the PRIMARY checkout's cache, so a default-flag `hub fleet launch --file`
 *     from inside a lane resolves to `<primary>/.serai/cache/fleets/<child>/manifest.json` — one
 *     segment, correctly not refused, because nothing nests. Measured in
 *     `logs/L3-r2-probe.log`. The guard covers an explicitly redirected path, not the cwd.
 */
describe("hub fleet launch nested --fleetDir refusal", () => {
  function launchFile(root: string, flags: Record<string, unknown>) {
    const lanesPath = join(root, "lanes.json");
    writeFileSync(lanesPath, JSON.stringify([
      { instructions: "implement lane alpha", laneClaims: [], laneRole: "executor", metadata: { laneId: "alpha" } }
    ]), "utf8");
    return handleDelegationCommand({
      command: "fleet:launch",
      flags: { file: lanesPath, surface: "codex", ...flags },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "fleet", "launch"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    });
  }

  /** `<root>/.serai/cache/fleets/<parent>/worktrees/<lane>/.serai/cache/fleets/<child>/worktrees` */
  function nestedFleetDir(root: string): string {
    return join(dirname(nestedManifestPath(root)), "worktrees");
  }

  it("refuses a --fleetDir inside a parent lane even when the manifest is in the primary cache", async () => {
    const root = makeRoot();
    const manifestPath = primaryManifestPath(root);
    mkdirSync(dirname(manifestPath), { recursive: true });

    const error = await launchFile(root, { manifest: manifestPath, fleetDir: nestedFleetDir(root) })
      .then(() => undefined, (caught: Error) => caught);

    // The manifest alone is innocent; the worktrees are what would die with the parent lane.
    expect(classifyNestedFleetLaunch(manifestPath)).toBeUndefined();
    expect(error?.message).toContain("parent-fleet");
    expect(error?.message).toContain("child-fleet");
    expect(error?.message).toContain("--fleetDir");
  });

  it("leaves an ordinary --fleetDir in the primary cache alone", async () => {
    const root = makeRoot();
    const manifestPath = primaryManifestPath(root);
    mkdirSync(dirname(manifestPath), { recursive: true });

    const error = await launchFile(root, {
      manifest: manifestPath,
      fleetDir: join(root, ".serai", "cache", "fleets", "solo-fleet", "worktrees")
    }).then(() => undefined, (caught: Error) => caught);

    // May still fail for its own fixture reasons; it must not fail on the nesting refusal.
    expect(error?.message ?? "").not.toMatch(/would write fleet/);
  });

  it("still takes --yes as the override for a nested --fleetDir", async () => {
    const root = makeRoot();
    const manifestPath = primaryManifestPath(root);
    mkdirSync(dirname(manifestPath), { recursive: true });

    const error = await launchFile(root, {
      manifest: manifestPath,
      fleetDir: nestedFleetDir(root),
      yes: true
    }).then(() => undefined, (caught: Error) => caught);

    expect(error?.message ?? "").not.toMatch(/would write fleet/);
  });
});

describe("assertFleetLaunchNotNested flag attribution", () => {
  const NESTED = "/repo/.serai/cache/fleets/parent-fleet/worktrees/L1/.serai/cache/fleets/child-fleet/manifest.json";
  const NESTED_DIR = "/repo/.serai/cache/fleets/parent-fleet/worktrees/L1/.serai/cache/fleets/child-fleet/worktrees";

  it("names --manifest when the manifest is the nested path", () => {
    const error = (() => {
      try {
        assertFleetLaunchNotNested({ manifestPath: NESTED });
        return undefined;
      } catch (caught) {
        return caught as Error;
      }
    })();

    expect(error?.message).toContain("--manifest");
    expect(error?.message).not.toContain("--fleetDir");
  });

  it("names --fleetDir when only the fleet dir is nested", () => {
    const error = (() => {
      try {
        assertFleetLaunchNotNested({
          manifestPath: "/repo/.serai/cache/fleets/child-fleet/manifest.json",
          fleetDir: NESTED_DIR
        });
        return undefined;
      } catch (caught) {
        return caught as Error;
      }
    })();

    expect(error?.message).toContain("--fleetDir");
  });

  it("returns quietly when neither path nests", () => {
    expect(() => assertFleetLaunchNotNested({
      manifestPath: "/repo/.serai/cache/fleets/child-fleet/manifest.json",
      fleetDir: "/repo/.serai/cache/fleets/child-fleet/worktrees"
    })).not.toThrow();
  });
});
