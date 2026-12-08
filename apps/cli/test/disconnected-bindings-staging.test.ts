import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Records every path the writer opens, so the staging name it actually used is observable. The
// real implementations run; nothing about the write is replaced.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: actual, openSync: vi.fn(actual.openSync) };
});

import { purgeAgentConfigStaging } from "../src/agent-config.js";
import { privateStagingFilePattern } from "../src/private-config-file.js";
import { disconnectedBindingsPath, readDisconnectedBinding, retireRepoBinding } from "../src/repo-binding-init.js";

const NOW = Date.parse("2026-10-04T00:00:00.000Z");
const now = () => NOW;
const roots: string[] = [];

afterEach(() => {
  vi.mocked(fs.openSync).mockClear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function boundRepo(): { home: string; repo: string; bindingPath: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-disconnected-staging-"));
  roots.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".serai"), { recursive: true });
  const bindingPath = join(repo, ".serai", "config.json");
  writeFileSync(bindingPath, JSON.stringify({ workspace: "ws_local", project: "proj_repo", schemaVersion: 1 }));
  return { home, repo, bindingPath };
}

describe("disconnected-bindings record staging", () => {
  it("stages the record under its own family, which the age-blind agent purge never matches", () => {
    const { home, repo, bindingPath } = boundRepo();

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: false, now })).toBe(true);

    const recordDir = dirname(disconnectedBindingsPath(home));
    const staged = vi.mocked(fs.openSync).mock.calls
      .map(([path]) => String(path))
      .filter((path) => dirname(path) === recordDir && path.endsWith(".tmp"))
      .map((path) => basename(path));
    // Exactly one staging file was opened for the one record write.
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatch(privateStagingFilePattern(["disconnected.json"]));
    // `purgeAgentConfigStaging` reaps this family regardless of age; the record's staging file
    // must not belong to it, or a purge running beside a disconnect unlinks the file mid-write.
    expect(staged[0]).not.toMatch(privateStagingFilePattern(["agent.json"]));

    // The write completed normally: the record is readable and no staging file is left.
    expect(readDisconnectedBinding(home, repo, now)).toMatchObject({ workspace: "ws_local", project: "proj_repo" });
    expect(readdirSync(recordDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(purgeAgentConfigStaging(home)).toEqual([]);
  });
});
