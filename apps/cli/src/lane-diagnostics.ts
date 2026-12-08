import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  planLaneDiagnostics,
  renderLaneDiagnosticsEntries,
  type LaneDiagnosticsPlan
} from "@serai/core";

/**
 * G167 — `hub lane diagnostics`.
 *
 * The completion contract requires a `diagnostics` array whose passed entries each carry a
 * `command`, a `scope` that path-covers every entry in `touchedFiles`, and an `evidenceRef`
 * (packages/core/src/fleet-lanes.ts `missingTouchedFileDiagnostics`). Assembling that by hand
 * is the friction this verb removes: it reads the lane's own git diff, groups the touched
 * files by owning pnpm workspace, runs each workspace's scoped test command, and prints the
 * exact array `validateFleetCompletionResult` accepts.
 */

export interface LaneDiagnosticsCommandResult {
  exitCode: number;
  output: string;
}

export type LaneDiagnosticsRunner = (input: {
  command: string;
  executable: string;
  args: string[];
  cwd: string;
}) => LaneDiagnosticsCommandResult;

export const laneDiagnosticsRunner: LaneDiagnosticsRunner = ({ executable, args, cwd }) => {
  const result = spawnSync(executable, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return {
    exitCode: result.status ?? 1,
    output: `${String(result.stdout ?? "")}${String(result.stderr ?? "")}`
  };
};

export const LANE_DIAGNOSTICS_EVIDENCE_DIR = join(".serai", "cache", "lane-diagnostics");

/** Resolve the checkout root that owns the current lane. Never trust a caller-supplied root. */
export function resolveTrustedLaneWorktreeRoot(cwd = process.cwd()): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1024 * 1024
  });
  const root = String(result.stdout ?? "").trim();
  if (result.status !== 0 || !root) {
    throw new Error("lane diagnostics --run requires the current working directory to be inside a trusted git worktree.");
  }
  return realpathSync(root);
}

function pathWithinOrEqual(parent: string, child: string): boolean {
  const relativePath = relative(parent, child);
  return relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath));
}

/** Realpath the nearest existing ancestor, then reattach the not-yet-created suffix. */
function canonicalCandidate(path: string): string {
  const suffix: string[] = [];
  let cursor = resolve(path);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  const canonicalParent = realpathSync(cursor);
  return resolve(canonicalParent, ...suffix);
}

function assertRunContainment(input: { repoRoot: string; trustedWorktreeRoot: string; logDir?: unknown }): string {
  const repoRoot = realpathSync(input.repoRoot);
  const trustedWorktreeRoot = realpathSync(input.trustedWorktreeRoot);
  if (repoRoot !== trustedWorktreeRoot) {
    throw new Error(
      `lane diagnostics --run requires projectRoot ${repoRoot} to equal the current trusted lane worktree ${trustedWorktreeRoot}.`
    );
  }
  const evidenceRoot = canonicalCandidate(resolve(repoRoot, LANE_DIAGNOSTICS_EVIDENCE_DIR));
  const logDir = input.logDir ? canonicalCandidate(resolve(repoRoot, String(input.logDir))) : evidenceRoot;
  if (!pathWithinOrEqual(evidenceRoot, logDir)) {
    throw new Error(
      `lane diagnostics --run requires logDir to stay beneath ${evidenceRoot}; got ${logDir}.`
    );
  }
  return logDir;
}

function runGit(repoRoot: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    throw new Error(`lane diagnostics could not read the git diff (git ${args.join(" ")})${detail ? `: ${detail}` : ""}.`);
  }
  return String(result.stdout ?? "");
}

function parseCsvFlag(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

/**
 * Conservative glob match for `--paths`: `**` spans separators, `*` and `?` do not. Anchored at
 * both ends so a filter cannot silently match a longer path.
 */
export function lanePathFilterMatches(pattern: string, path: string): boolean {
  const source = pattern
    .split("**")
    .map((segment) => segment.split(/([*?])/).map((piece) => {
      if (piece === "*") return "[^/]*";
      if (piece === "?") return "[^/]";
      return piece.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }).join(""))
    .join(".*");
  return new RegExp(`^${source}$`).test(path);
}

/**
 * Touched files for this lane: everything the working tree changed relative to `--baseCommit`
 * (committed AND uncommitted), so a lane that has not committed yet still gets a real answer.
 */
export function collectLaneTouchedFiles(input: {
  repoRoot: string;
  baseCommit?: string;
  git?: (args: string[]) => string;
}): string[] {
  const git = input.git ?? ((args: string[]) => runGit(input.repoRoot, args));
  const files = new Set<string>();
  if (input.baseCommit) {
    for (const line of git(["diff", "--name-only", `${input.baseCommit}...HEAD`]).split("\n")) {
      if (line.trim()) files.add(line.trim());
    }
  }
  // Uncommitted work (staged + unstaged + untracked) counts as touched.
  for (const line of git(["status", "--porcelain", "--untracked-files=all"]).split("\n")) {
    const trimmed = line.slice(3).trim();
    if (!trimmed) continue;
    // Renames render as "old -> new"; the NEW path is what was touched.
    const renamed = trimmed.split(" -> ");
    files.add((renamed[renamed.length - 1] ?? trimmed).replace(/^"|"$/g, ""));
  }
  return [...files].filter(Boolean).sort();
}

function writeEvidence(input: { logDir: string; packageName: string; output: string; repoRoot: string }): string {
  mkdirSync(input.logDir, { recursive: true });
  const fileName = `${input.packageName.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}.log`;
  const logPath = join(input.logDir, fileName);
  writeFileSync(logPath, input.output, "utf8");
  const relativeLog = relative(input.repoRoot, logPath);
  return relativeLog;
}

export interface LaneDiagnosticsResult {
  touchedFiles: string[];
  diagnostics: Array<Record<string, unknown>>;
  /** True only when every group ran AND passed — i.e. the array is contract-ready. */
  ready: boolean;
  /** Touched files under no known workspace; they need their own diagnostic entry. */
  unmapped: string[];
  ran: boolean;
  failures: string[];
  resultExample: string;
}

export function runLaneDiagnostics(input: {
  flags: Record<string, unknown>;
  repoRoot: string;
  trustedWorktreeRoot: string;
  runCommand: LaneDiagnosticsRunner;
  git?: (args: string[]) => string;
}): LaneDiagnosticsResult {
  const repoRoot = realpathSync(resolve(input.repoRoot));
  const shouldRun = input.flags.run === true;
  const logDir = shouldRun
    ? assertRunContainment({ repoRoot, trustedWorktreeRoot: input.trustedWorktreeRoot, logDir: input.flags.logDir })
    : resolve(repoRoot, LANE_DIAGNOSTICS_EVIDENCE_DIR);
  const filters = parseCsvFlag(input.flags.paths);
  const touched = collectLaneTouchedFiles({
    repoRoot,
    baseCommit: input.flags.baseCommit ? String(input.flags.baseCommit) : undefined,
    git: input.git
  }).filter((file) => filters.length === 0 || filters.some((pattern) => lanePathFilterMatches(pattern, file)));

  const plan: LaneDiagnosticsPlan = planLaneDiagnostics({ touchedFiles: touched });

  const outcomes: Record<string, { status: string; evidenceRef: string }> = {};
  const failures: string[] = [];
  if (shouldRun) {
    for (const group of plan.groups) {
      const { exitCode, output } = input.runCommand({
        command: group.command,
        executable: "pnpm",
        args: ["--filter", group.packageName, "test"],
        cwd: repoRoot
      });
      const evidenceRef = writeEvidence({ logDir, packageName: group.packageName, output, repoRoot });
      outcomes[group.packageName] = { status: exitCode === 0 ? "passed" : "failed", evidenceRef };
      if (exitCode !== 0) failures.push(`${group.command} exited ${exitCode} (${evidenceRef})`);
    }
  }

  const diagnostics = renderLaneDiagnosticsEntries(plan, outcomes);
  const ready = shouldRun && plan.groups.length > 0 && failures.length === 0 && plan.unmapped.length === 0;
  return {
    touchedFiles: plan.touchedFiles,
    diagnostics,
    ready,
    unmapped: plan.unmapped,
    ran: shouldRun,
    failures,
    resultExample: `--input '${JSON.stringify({ summary: "...", touchedFiles: plan.touchedFiles, diagnostics })}'`
  };
}
