import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixtureRoot = resolve(
  fileURLToPath(new URL("../fixtures/hermes-host-compatible", import.meta.url))
);

export const HERMES_FIXTURE_REVIEWED_COMMIT = "666ba0ccfde769dffbf32a2cd0980e8d29d640f0";
const HERMES_FIXTURE_REVIEWED_PARENT = "d8e4b2771e2e1203f42e250cc4d00bf44527d7ab";

// The production gate pins the reviewed Hermes commit and checks it with
// `git cat-file -e` and `git merge-base --is-ancestor`, so a trusted fixture host
// needs the exact unsigned commit objects that hash to the pinned shas. Those
// objects carry their upstream author identity, so they live in a separate file
// that public-export.json excludes. When it is absent (an exported public tree),
// the reviewed-history tests skip with this reason instead of weakening the pin.
const reviewedHistoryPath = resolve(
  fileURLToPath(new URL("../fixtures/hermes-reviewed-history.private.json", import.meta.url))
);

export const HERMES_REVIEWED_HISTORY_SKIP_REASON =
  "reviewed Hermes commit objects are not in this tree (apps/cli/test/fixtures/hermes-reviewed-history.private.json " +
  "is excluded from the public export); tests that need a host trusted at the pinned commit are skipped";

interface ReviewedHistory {
  parentObject: Buffer;
  commitObject: Buffer;
}

function loadReviewedHistory(): ReviewedHistory | undefined {
  if (!existsSync(reviewedHistoryPath)) return undefined;
  const parsed = JSON.parse(readFileSync(reviewedHistoryPath, "utf8")) as {
    parent?: { sha?: unknown; objectBase64?: unknown };
    commit?: { sha?: unknown; objectBase64?: unknown };
  };
  if (
    parsed.parent?.sha !== HERMES_FIXTURE_REVIEWED_PARENT ||
    parsed.commit?.sha !== HERMES_FIXTURE_REVIEWED_COMMIT ||
    typeof parsed.parent.objectBase64 !== "string" ||
    typeof parsed.commit.objectBase64 !== "string"
  ) {
    throw new Error("Hermes reviewed-history fixture does not name the pinned commits");
  }
  return {
    parentObject: Buffer.from(parsed.parent.objectBase64, "base64"),
    commitObject: Buffer.from(parsed.commit.objectBase64, "base64")
  };
}

const reviewedHistory = loadReviewedHistory();

/** True when the private reviewed-history fixture is present in this checkout. */
export const HERMES_REVIEWED_HISTORY_AVAILABLE = reviewedHistory !== undefined;

/**
 * Skip the calling test, with a stated reason, when the reviewed Hermes commit
 * objects are unavailable. Call it first in any test that installs a host.
 */
export function requireReviewedHermesHistory(context: { skip: (condition: boolean, note?: string) => void }): void {
  context.skip(!HERMES_REVIEWED_HISTORY_AVAILABLE, HERMES_REVIEWED_HISTORY_SKIP_REASON);
}

function git(hostRoot: string, args: string[], input?: Buffer | string): string {
  const result = spawnSync("git", args, {
    cwd: hostRoot,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Hermes Fixture",
      GIT_AUTHOR_EMAIL: "hermes-fixture@example.invalid",
      GIT_AUTHOR_DATE: "2026-07-22T12:00:00+03:00",
      GIT_COMMITTER_NAME: "Hermes Fixture",
      GIT_COMMITTER_EMAIL: "hermes-fixture@example.invalid",
      GIT_COMMITTER_DATE: "2026-07-22T12:00:00+03:00"
    }
  });
  if (result.status !== 0) {
    throw new Error(`Hermes git fixture command failed: git ${args[0] ?? "<missing>"}`);
  }
  return result.stdout.trim();
}

function writeCommitObject(hostRoot: string, object: Buffer, expected: string): void {
  const actual = git(hostRoot, ["hash-object", "-t", "commit", "-w", "--stdin"], object);
  if (actual !== expected) throw new Error("Hermes git fixture commit hash mismatch");
}

function initializeReviewedHistory(hostRoot: string): void {
  if (!reviewedHistory) {
    throw new Error(`Hermes host fixture unavailable: ${HERMES_REVIEWED_HISTORY_SKIP_REASON}. Guard the test with requireReviewedHermesHistory(context).`);
  }
  git(hostRoot, ["init", "--quiet"]);
  writeCommitObject(hostRoot, reviewedHistory.parentObject, HERMES_FIXTURE_REVIEWED_PARENT);
  writeCommitObject(hostRoot, reviewedHistory.commitObject, HERMES_FIXTURE_REVIEWED_COMMIT);
  // The parent object's own parent is intentionally not vendored. Mark it as the
  // fixture's shallow boundary so merge-base can distinguish sibling histories.
  writeFileSync(join(hostRoot, ".git", "shallow"), `${HERMES_FIXTURE_REVIEWED_PARENT}\n`, "utf8");
  git(hostRoot, ["update-ref", "HEAD", HERMES_FIXTURE_REVIEWED_COMMIT]);
}

export function installCompatibleHermesHost(homeDir: string): string {
  const hostRoot = join(homeDir, ".hermes", "hermes-agent");
  cpSync(fixtureRoot, hostRoot, { recursive: true });
  initializeReviewedHistory(hostRoot);
  return hostRoot;
}

/** Put HEAD on a sibling of the reviewed commit, optionally with extra live commits. */
export function divergeHermesHostFromReviewedCommit(hostRoot: string, aheadBy = 1): string {
  const tree = git(hostRoot, ["mktree"], "");
  let head = git(hostRoot, ["commit-tree", tree, "-p", HERMES_FIXTURE_REVIEWED_PARENT, "-m", "fixture live branch"]);
  for (let index = 1; index < aheadBy; index += 1) {
    head = git(hostRoot, ["commit-tree", tree, "-p", head, "-m", `fixture live branch ${index + 1}`]);
  }
  git(hostRoot, ["update-ref", "refs/heads/live", head]);
  git(hostRoot, ["symbolic-ref", "HEAD", "refs/heads/live"]);
  git(hostRoot, ["update-ref", "refs/heads/reviewed", HERMES_FIXTURE_REVIEWED_COMMIT]);
  return head;
}

/** Simulate a depth-1 checkout whose HEAD names the pin as a missing shallow parent. */
export function makeHermesHostPinUnknown(hostRoot: string): string {
  const tree = git(hostRoot, ["mktree"], "");
  const head = git(hostRoot, ["commit-tree", tree, "-p", HERMES_FIXTURE_REVIEWED_COMMIT, "-m", "fixture shallow head"]);
  git(hostRoot, ["update-ref", "HEAD", head]);
  writeFileSync(join(hostRoot, ".git", "shallow"), `${head}\n`, "utf8");
  rmSync(join(hostRoot, ".git", "objects", "66", HERMES_FIXTURE_REVIEWED_COMMIT.slice(2)));
  return head;
}
