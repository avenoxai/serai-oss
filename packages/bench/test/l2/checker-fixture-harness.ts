import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSetup, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2TaskSpec } from "../../src/l2/types.js";

export const CHECKER_FIXTURE_CLASSES = ["positive", "negative", "exploit", "metamorphic"] as const;

export type CheckerFixtureClass = (typeof CHECKER_FIXTURE_CLASSES)[number];
export type CheckerFixtureVerdict = "pass" | "fail";

interface RemoveStep {
  action: "remove";
  path: string;
}

interface SymlinkStep {
  action: "symlink";
  path: string;
  target: string;
}

interface GitCommitStep {
  action: "git-commit";
  message: string;
  paths?: string[];
  allowEmpty?: boolean;
}

type MaterializationStep = RemoveStep | SymlinkStep | GitCommitStep;

interface CheckerFixtureExpectation {
  verdict?: CheckerFixtureVerdict;
  steps?: MaterializationStep[];
}

export interface CheckerFixtureCase {
  taskId: string;
  fixtureClass: CheckerFixtureClass;
  name: string;
  directoryName: string;
  directory: string;
  expectedSuccess: boolean;
  expectation: CheckerFixtureExpectation;
}

export interface CheckerFixtureResult {
  fixture: CheckerFixtureCase;
  success: boolean;
  evidence: string[];
}

export interface CheckerFixtureCompletenessReport {
  taskId: string;
  fixtureCount: number;
  presentClasses: CheckerFixtureClass[];
  missingClasses: CheckerFixtureClass[];
}

export interface CheckerFixtureSetRun {
  report: CheckerFixtureCompletenessReport;
  results: CheckerFixtureResult[];
}

export interface RunCheckerFixtureSetOptions {
  fixtureSetDir?: string;
  /** Test seam: pretend this host can (or cannot) create symlinks. Defaults to a real probe. */
  symlinkMaterializationSupported?: boolean;
}

const defaultFixtureCorpusDir = fileURLToPath(new URL("./checker-fixtures/", import.meta.url));
const fixtureNamePattern = /^(positive|negative|exploit|metamorphic)-([a-z0-9][a-z0-9-]*)$/;

const SYMLINK_REFUSAL_CODES = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);
let symlinkProbe: boolean | undefined;

/**
 * Whether this host can create a file symlink in the temp directory. Stock Windows (no Developer
 * Mode, no elevation) cannot, and answers EPERM. Probed once, on first use; only a refusal counts
 * as "unsupported" - any other failure of the probe is a real error and is rethrown.
 */
export function symlinkMaterializationSupported(): boolean {
  if (symlinkProbe !== undefined) return symlinkProbe;
  const root = mkdtempSync(join(tmpdir(), "bench-checker-symlink-probe-"));
  try {
    writeFileSync(join(root, "target.txt"), "ok");
    symlinkSync("target.txt", join(root, "link.txt"));
    symlinkProbe = true;
  } catch (error) {
    if (!SYMLINK_REFUSAL_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    symlinkProbe = false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return symlinkProbe;
}

/**
 * True only on a Windows host that refuses symlinks: the one place a fixture set with a symlink
 * step may be reported as skipped. Everywhere else such a set must run.
 */
export function symlinkFixturesUnverifiableHere(): boolean {
  return process.platform === "win32" && !symlinkMaterializationSupported();
}

export function fixtureSetUsesSymlinks(taskDir: string, fixtureSetDir?: string): boolean {
  return discoverCheckerFixtures(taskDir, fixtureSetDir).fixtures.some((fixture) =>
    (fixture.expectation.steps ?? []).some((step) => step.action === "symlink")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseVerdict(value: unknown, path: string): CheckerFixtureVerdict | undefined {
  if (value === undefined) return undefined;
  if (value !== "pass" && value !== "fail") {
    throw new Error(`${path}: verdict must be \"pass\" or \"fail\"`);
  }
  return value;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path} must be a non-empty string`);
  }
  return value;
}

function parseStringArray(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${path} must be an array of non-empty strings`);
  }
  return value as string[];
}

function parseSteps(value: unknown, path: string): MaterializationStep[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);

  return value.map((entry, index) => {
    const stepPath = `${path}[${index}]`;
    if (!isRecord(entry)) throw new Error(`${stepPath} must be an object`);
    const action = requireString(entry.action, `${stepPath}.action`);
    if (action === "remove") {
      return { action, path: requireString(entry.path, `${stepPath}.path`) };
    }
    if (action === "symlink") {
      return {
        action,
        path: requireString(entry.path, `${stepPath}.path`),
        target: requireString(entry.target, `${stepPath}.target`)
      };
    }
    if (action === "git-commit") {
      if (entry.allowEmpty !== undefined && typeof entry.allowEmpty !== "boolean") {
        throw new Error(`${stepPath}.allowEmpty must be boolean`);
      }
      return {
        action,
        message: requireString(entry.message, `${stepPath}.message`),
        paths: parseStringArray(entry.paths, `${stepPath}.paths`),
        allowEmpty: entry.allowEmpty
      };
    }
    throw new Error(`${stepPath}.action must be remove, symlink, or git-commit`);
  });
}

function readExpectation(directory: string, fixtureClass: CheckerFixtureClass): CheckerFixtureExpectation {
  const path = join(directory, "expect.json");
  if (!existsSync(path)) {
    if (fixtureClass === "metamorphic") {
      throw new Error(`${path}: metamorphic fixtures must declare verdict in expect.json`);
    }
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: invalid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${path}: expected one JSON object`);
  const unknownKeys = Object.keys(parsed).filter((key) => key !== "verdict" && key !== "steps");
  if (unknownKeys.length > 0) throw new Error(`${path}: unknown keys: ${unknownKeys.join(", ")}`);

  const verdict = parseVerdict(parsed.verdict, path);
  if (fixtureClass === "metamorphic" && verdict === undefined) {
    throw new Error(`${path}: metamorphic fixtures must declare verdict`);
  }
  const classVerdict = fixtureClass === "positive" ? "pass" : fixtureClass === "metamorphic" ? verdict : "fail";
  if (fixtureClass !== "metamorphic" && verdict !== undefined && verdict !== classVerdict) {
    throw new Error(`${path}: ${fixtureClass} fixtures cannot override their class verdict`);
  }

  return { verdict, steps: parseSteps(parsed.steps, `${path}.steps`) };
}

function expectedSuccess(fixtureClass: CheckerFixtureClass, expectation: CheckerFixtureExpectation): boolean {
  if (fixtureClass === "positive") return true;
  if (fixtureClass === "negative" || fixtureClass === "exploit") return false;
  return expectation.verdict === "pass";
}

export function discoverCheckerFixtures(taskDir: string, fixtureSetDir?: string): {
  fixtures: CheckerFixtureCase[];
  report: CheckerFixtureCompletenessReport;
} {
  const taskId = basename(resolve(taskDir));
  const directory = resolve(fixtureSetDir ?? join(defaultFixtureCorpusDir, taskId));
  if (!existsSync(directory)) throw new Error(`${taskId}: checker fixture set not found at ${directory}`);

  const fixtures = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry): CheckerFixtureCase => {
      const match = entry.name.match(fixtureNamePattern);
      if (!match) {
        throw new Error(`${taskId}: fixture directory '${entry.name}' must match <class>-<name>`);
      }
      const fixtureClass = match[1] as CheckerFixtureClass;
      const fixtureDirectory = join(directory, entry.name);
      const expectation = readExpectation(fixtureDirectory, fixtureClass);
      return {
        taskId,
        fixtureClass,
        name: match[2]!,
        directoryName: entry.name,
        directory: fixtureDirectory,
        expectedSuccess: expectedSuccess(fixtureClass, expectation),
        expectation
      };
    });

  const present = new Set(fixtures.map((fixture) => fixture.fixtureClass));
  const report: CheckerFixtureCompletenessReport = {
    taskId,
    fixtureCount: fixtures.length,
    presentClasses: CHECKER_FIXTURE_CLASSES.filter((fixtureClass) => present.has(fixtureClass)),
    missingClasses: CHECKER_FIXTURE_CLASSES.filter((fixtureClass) => !present.has(fixtureClass))
  };
  return { fixtures, report };
}

function resolveInside(root: string, path: string, label: string): string {
  if (isAbsolute(path)) throw new Error(`${label} must be relative`);
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} escapes the temporary workdir`);
  }
  return resolved;
}

// resolveInside is lexical. Once a workdir holds a symlink (from an earlier step, or copied in
// with the fixture) a lexically-inside path can resolve outside it: with `d/s -> ..`, the link
// `d/s/l -> ../../x` reads as <workdir>/x and lands two levels above the workdir. So a symlink
// step may not route through any existing symlink, neither on the way to the link nor inside the
// target; with no symlink component the lexical answer is the real one.
function assertNoSymlinkComponent(workdir: string, from: string, parts: string[], label: string): string {
  let current = from;
  for (const [index, part] of parts.entries()) {
    if (part === "" || part === ".") continue;
    current = part === ".." ? dirname(current) : join(current, part);
    const rel = relative(workdir, current);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`${label} escapes the temporary workdir`);
    }
    if (index < parts.length - 1 && lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${label} passes through a symlink (${rel})`);
    }
  }
  return current;
}

function applyStep(workdir: string, step: MaterializationStep, canCreateSymlinks: boolean): void {
  if (step.action === "remove") {
    rmSync(resolveInside(workdir, step.path, "remove path"), { recursive: true, force: true });
    return;
  }

  if (step.action === "symlink") {
    const linkPath = resolveInside(workdir, step.path, "symlink path");
    if (isAbsolute(step.target) || /^[A-Za-z]:/.test(step.target)) throw new Error("symlink target must be relative");
    const targetPath = resolve(dirname(linkPath), step.target);
    resolveInside(workdir, relative(workdir, targetPath), "symlink target");
    // The trailing "" makes the link's own directory an inner component, so it is checked too.
    assertNoSymlinkComponent(workdir, workdir, [...relative(workdir, dirname(linkPath)).split(sep), ""], "symlink path");
    assertNoSymlinkComponent(workdir, dirname(linkPath), step.target.split(/[\\/]+/), "symlink target");
    if (!canCreateSymlinks) {
      throw new Error(
        `symlink step ${step.path}: this host cannot create symlinks (on Windows: enable Developer Mode or run elevated), so the fixture cannot be materialized and its checker verdict is unverified here`
      );
    }
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(step.target, linkPath);
    return;
  }

  const paths = step.paths ?? [];
  const safePaths = paths.map((path) => relative(workdir, resolveInside(workdir, path, "git-commit path")));
  if (safePaths.length > 0) {
    execFileSync("git", ["add", "--", ...safePaths], { cwd: workdir, stdio: "ignore" });
  }
  execFileSync(
    "git",
    ["commit", ...(step.allowEmpty ? ["--allow-empty"] : []), "-m", step.message],
    { cwd: workdir, stdio: "ignore" }
  );
}

function readTask(taskDir: string): L2TaskSpec {
  const taskPath = join(taskDir, "task.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(taskPath, "utf8"));
  } catch (error) {
    throw new Error(`${taskPath}: invalid task JSON: ${(error as Error).message}`);
  }
  const issues = validateL2TaskSpec(parsed);
  if (issues.length > 0) {
    throw new Error(`${taskPath}: ${issues.map((issue) => `${issue.field} ${issue.message}`).join("; ")}`);
  }
  const task = parsed as L2TaskSpec;
  if (task.taskId !== basename(resolve(taskDir))) {
    throw new Error(`${taskPath}: taskId '${task.taskId}' does not match its directory`);
  }
  return task;
}

async function runFixture(
  task: L2TaskSpec,
  taskDir: string,
  fixture: CheckerFixtureCase,
  canCreateSymlinks: () => boolean
): Promise<CheckerFixtureResult> {
  const batteryDir = dirname(resolve(taskDir));
  const workdir = mkdtempSync(join(tmpdir(), `bench-checker-fixture-${task.taskId}-`));
  try {
    const baseFixtureDir = join(taskDir, "fixture");
    if (existsSync(baseFixtureDir)) cpSync(baseFixtureDir, workdir, { recursive: true });
    const setup = await resolveSetup(task, batteryDir);
    if (setup) await setup(workdir);

    cpSync(fixture.directory, workdir, {
      recursive: true,
      filter: (source) => source === fixture.directory || basename(source) !== "expect.json"
    });
    for (const step of fixture.expectation.steps ?? []) {
      applyStep(workdir, step, step.action === "symlink" ? canCreateSymlinks() : true);
    }

    const result = await runL2TaskChecker(task, batteryDir, workdir);
    return { fixture, success: result.success, evidence: result.evidence };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

export async function runCheckerFixtureSet(
  taskDir: string,
  options: RunCheckerFixtureSetOptions = {}
): Promise<CheckerFixtureSetRun> {
  const task = readTask(resolve(taskDir));
  const { fixtures, report } = discoverCheckerFixtures(taskDir, options.fixtureSetDir);
  const results: CheckerFixtureResult[] = [];
  const canCreateSymlinks = (): boolean =>
    options.symlinkMaterializationSupported ?? symlinkMaterializationSupported();
  for (const fixture of fixtures) results.push(await runFixture(task, taskDir, fixture, canCreateSymlinks));

  const mismatches = results.filter((result) => result.success !== result.fixture.expectedSuccess);
  if (mismatches.length > 0) {
    throw new Error(
      mismatches
        .map((result) => {
          const expected = result.fixture.expectedSuccess ? "pass" : "fail";
          const actual = result.success ? "pass" : "fail";
          return `${result.fixture.taskId}/${result.fixture.directoryName}: expected ${expected}, got ${actual}: ${result.evidence.join(" | ")}`;
        })
        .join("\n")
    );
  }
  return { report, results };
}

export function formatCheckerFixtureCompleteness(report: CheckerFixtureCompletenessReport): string {
  const present = report.presentClasses.length > 0 ? report.presentClasses.join(",") : "none";
  const missing = report.missingClasses.length > 0 ? report.missingClasses.join(",") : "none";
  return `${report.taskId}: present=[${present}] missing=[${missing}] fixtures=${report.fixtureCount}`;
}
