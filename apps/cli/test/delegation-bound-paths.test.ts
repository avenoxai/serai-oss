import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import {
  boundProjectRoot,
  handleDelegationCommand,
  resolveBoundProjectPath
} from "../src/handlers/delegation.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const roots: string[] = [];

afterEach(() => {
  process.exitCode = undefined;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A repo-shaped fixture: git root + the `.serai/config.json` binding the CLI resolves.
 * The git root is a REAL repository with one commit, not a bare `.git` directory —
 * fleet plan resolves its base ref to a peeled commit id and refuses an unresolvable
 * one, so a stub directory cannot reach the path-resolution behaviour under test.
 */
function boundRepo(): { root: string; nested: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-bound-path-"));
  roots.push(root);
  const git = (args: string[]): void => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Serai Test",
        GIT_AUTHOR_EMAIL: "serai-test@example.invalid",
        GIT_COMMITTER_NAME: "Serai Test",
        GIT_COMMITTER_EMAIL: "serai-test@example.invalid"
      }
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr)}`);
  };
  git(["init", "-q"]);
  writeFileSync(join(root, "fixture.txt"), "base\n", "utf8");
  git(["add", "fixture.txt"]);
  git(["commit", "-qm", "bound path fixture base"]);
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    JSON.stringify({ workspace: WS, project: PROJECT }),
    "utf8"
  );
  const nested = join(root, "apps", "cli");
  mkdirSync(nested, { recursive: true });
  return { root, nested };
}

function handlerInput(store: InMemoryHubStore, command: string, flags: Record<string, unknown>) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["node", "hub", command],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  };
}

describe("boundProjectRoot (G134)", () => {
  it("resolves the repo root that owns .serai/config.json from a nested cwd", () => {
    const { root, nested } = boundRepo();
    expect(boundProjectRoot({}, nested)).toBe(resolve(root));
  });

  it("prefers an explicit --projectRoot over the discovered binding", () => {
    const { root, nested } = boundRepo();
    const other = mkdtempSync(join(tmpdir(), "serai-bound-other-"));
    roots.push(other);
    expect(boundProjectRoot({ projectRoot: other }, nested)).toBe(resolve(other));
    expect(boundProjectRoot({ projectRoot: other }, nested)).not.toBe(resolve(root));
  });

  it("falls back to the cwd in an unbound checkout instead of inventing a root", () => {
    const unbound = mkdtempSync(join(tmpdir(), "serai-unbound-"));
    roots.push(unbound);
    expect(boundProjectRoot({}, unbound)).toBe(unbound);
  });
});

describe("resolveBoundProjectPath (G134)", () => {
  it("resolves a repo-relative path against the bound root, not the nested cwd", () => {
    const { root, nested } = boundRepo();
    expect(resolveBoundProjectPath("fleets/wave-2/lanes.json", {}, nested))
      .toBe(join(resolve(root), "fleets/wave-2/lanes.json"));
  });

  it("leaves an absolute path untouched", () => {
    const { nested } = boundRepo();
    const absolute = join(tmpdir(), "serai-absolute-lanes.json");
    expect(resolveBoundProjectPath(absolute, {}, nested)).toBe(absolute);
  });

  it("resolves ./ and ../ spellings against the bound root", () => {
    const { root, nested } = boundRepo();
    expect(resolveBoundProjectPath("./fleets/lanes.json", {}, nested))
      .toBe(join(resolve(root), "fleets/lanes.json"));
  });
});

describe("fleet --file resolution from a nested cwd (G134)", () => {
  it("reads a repo-relative --file through --projectRoot instead of the package cwd", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { root } = boundRepo();
    mkdirSync(join(root, "fleets"), { recursive: true });
    writeFileSync(
      join(root, "fleets", "lanes.json"),
      JSON.stringify([{ content: "lane one", laneClaims: ["apps/cli/src/a.ts"], laneRole: "executor" }]),
      "utf8"
    );

    const planned = await handleDelegationCommand(handlerInput(store, "fleet:plan", {
      file: "fleets/lanes.json",
      projectRoot: root,
      surface: "codex",
      json: true
    })) as { laneCount: number };

    expect(planned.laneCount).toBe(1);
  });

  it("names the attempted absolute path, the bound root, and the cwd on ENOENT", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { root } = boundRepo();

    await expect(handleDelegationCommand(handlerInput(store, "fleet:plan", {
      file: "fleets/missing.json",
      projectRoot: root,
      surface: "codex"
    }))).rejects.toThrow(
      new RegExp(
        `--file fleets/missing\\.json was not found\\. Tried ${resolve(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/fleets/missing\\.json`
      )
    );

    await expect(handleDelegationCommand(handlerInput(store, "fleet:plan", {
      file: "fleets/missing.json",
      projectRoot: root,
      surface: "codex"
    }))).rejects.toThrow(/effective cwd is /);
  });

  it("keeps a non-ENOENT read failure as its own error", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { root } = boundRepo();
    mkdirSync(join(root, "fleets", "lanes.json"), { recursive: true });

    // Reading a DIRECTORY is EISDIR, never ENOENT: the resolver must not rewrite it
    // into a "was not found" message that sends the caller hunting for the file.
    await expect(handleDelegationCommand(handlerInput(store, "fleet:plan", {
      file: "fleets/lanes.json",
      projectRoot: root,
      surface: "codex"
    }))).rejects.toThrow(/EISDIR|illegal operation on a directory/);
  });
});
