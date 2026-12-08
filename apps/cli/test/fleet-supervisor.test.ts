import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CODEX_FLEET_REASONING_EFFORTS,
  computeFleetResourceBudget,
  createDemoDataset,
  DEFAULT_CODEX_FLEET_MODEL,
  FLEET_LANE_CATEGORIES,
  FLEET_LANE_ROLES,
  DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES,
  InMemoryHubStore,
  parseConductorPolicy,
  reevaluateFleetRuntimeCapacity,
  SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK
} from "@serai/core";
import { Errors } from "@oclif/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyFleetOperatorAttestation,
  availableMemoryBytesFromMemoryPressure,
  availableMemoryBytesFromMeminfo,
  availableMemoryBytesFromVmStat,
  buildFleetHostInspectionEnv,
  buildFleetHostUtilityEnv,
  buildFleetLaneSpawnEnv,
  buildFleetLocalPlan,
  buildFleetManifest,
  buildFleetPlan,
  buildLaneEnv,
  buildOpsStatusRowInputs,
  classifyFleetLaneLiveness,
  combinedFleetLaneLogBytes,
  codexProcessSnapshotFromPs,
  createRepoPathExists,
  DEFAULT_FLEET_SPAWN_TEMPLATE,
  FLEET_LANE_CWD_READ_ATTEMPTS,
  FLEET_LANE_CWD_RETRY_DELAY_MS,
  detectHostSessionId,
  ensureFleetNodeShim,
  fleetNodeShimDir,
  fleetSessionBindingWarnings,
  FLEET_CONDUCTOR_DEAD_AFTER_MS,
  FLEET_LANE_SCRUBBED_ENV_VARS,
  FLEET_LANE_WITHHELD_ENV_VARS,
  FleetOperatorAttestationRequiredError,
  fleetLaneForceAddPaths,
  fleetRepoOwnsPath,
  fleetLaneWorktreeIsDirty,
  resolveFleetHostEnvFile,
  resolveFleetProviderBinary,
  fleetLaneProcessSnapshotFromPs,
  fleetLaneProcessGroupOrPidIsAlive,
  fleetProcessGroupLivenessFromPs,
  fleetLaneProcessGroupHasRunningMembers,
  inspectFleetConductor,
  isCodexExecCommand,
  isDangerousFleetSpawnCommand,
  mergeFleetSystemResources,
  provisionFleetLane,
  readFleetLanePidRecord,
  readFleetManifest,
  resetRecoverableWorktreeLanes,
  resolveFleetLaneSpawnTarget,
  spawnFleetLane as spawnFleetLaneAtBoundary,
  spawnFleetLanes,
  fleetMainCheckoutRoot,
  spawnFleetLanesInManifest,
  summarizeFleetSpawn,
  wrapFleetSpawnCommand,
  writeFleetManifest,
  type FleetManifest
} from "../src/fleet-supervisor.js";
import { inspectFleetLaneProcess } from "../src/fleet-conductor.js";
import { appendConductorJournalEntry, conductorPathsForManifest } from "../src/fleet-conductor-contract.js";
import {
  CLAUDE_LANE_PROVIDER_ADAPTER,
  CODEX_LANE_PROVIDER_ADAPTER,
  compatibilityFleetLaneEnvironmentManifest,
  DEFAULT_CLAUDE_SPAWN_TEMPLATE,
  FLEET_PERMISSION_SKIPPED_ENV_DENYLIST
} from "../src/fleet-provider-adapters.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import * as fleetSupervisor from "../src/fleet-supervisor.js";
import { SPAWN_SUITE_TIMEOUT_MS } from "./spawn-suite-timeouts.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;
const manifestSpawnWorker = resolve(cliRoot, "test/fixtures/fleet-manifest-spawn-worker.ts");

/**
 * A provider stub that answers the adapter's version probe with `version` and otherwise records
 * the path it was executed as, so a test can compare the recorded binary with the one that ran.
 */
function writeProviderStub(dir: string, name: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nprintf '%s\\n' "$0" > provider-ran.txt\nsleep 5\n`
  );
  chmodSync(path, 0o755);
  return path;
}

/** A login-shell profile that puts `dir` first, the way a user profile or path_helper reorders PATH. */
function writeLoginProfile(home: string, dir: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".profile"), `PATH=${shellQuoteForTest(dir)}:"$PATH"\nexport PATH\n`);
}

function shellQuoteForTest(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// 5ecebbc2: the record must name the binary the lane actually runs, not whatever `which` finds on
// some other PATH. Since B-SEC-LANE-LOGIN-SHELL a lane runs `/bin/sh -c <command>` (non-login: its
// HOME is lane-writable) with a PATH the operator's login shell already resolved, so the lookup is
// a non-login `command -v` in exactly the env the lane gets, and a HOME profile plays no part.
describe("resolveFleetProviderBinary", () => {
  const STUB = "serai-fixture-provider";
  const stubAdapter = {
    ...CODEX_LANE_PROVIDER_ADAPTER,
    readiness: { executable: STUB, versionArgs: ["--version"] }
  };

  it("resolves through the lane's non-login shell, which a HOME profile cannot reorder", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-binary-"));
    try {
      const envDir = join(root, "env-bin");
      const loginDir = join(root, "login-bin");
      const envBinary = writeProviderStub(envDir, STUB, "env-version");
      writeProviderStub(loginDir, STUB, "login-version");
      const home = join(root, "home");
      writeLoginProfile(home, loginDir);
      const env = { HOME: home, PATH: `${envDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };

      // The skew is real in this fixture: a login shell under this HOME would pick the other binary...
      expect(spawnSync("sh", ["-lc", `${STUB} --version`], { env, encoding: "utf8" }).stdout.trim()).toBe("login-version");
      // ...while the lane's own non-login shell runs the one its PATH names.
      expect(spawnSync("/bin/sh", ["-c", `${STUB} --version`], { env, encoding: "utf8" }).stdout.trim()).toBe("env-version");

      expect(resolveFleetProviderBinary(stubAdapter, env, `${STUB} exec prompt`, root)).toEqual({
        path: envBinary,
        realPath: realpathSync(envBinary),
        version: "env-version"
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an absolute spawn-command binary even when the login PATH prefers another", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-absolute-"));
    try {
      const pinned = writeProviderStub(join(root, "pinned"), STUB, "pinned-version");
      const loginDir = join(root, "login-bin");
      writeProviderStub(loginDir, STUB, "login-version");
      const home = join(root, "home");
      writeLoginProfile(home, loginDir);
      expect(resolveFleetProviderBinary(stubAdapter, { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" }, `${pinned} exec prompt`, root))
        .toMatchObject({ path: pinned, version: "pinned-version" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["the executable is absent from the lane PATH", "#!/bin/sh\nexit 0\n", false],
    ["the version probe fails", "#!/bin/sh\nexit 3\n", true]
  ])("degrades without throwing when %s", (_case, script, present) => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-degrade-"));
    try {
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const binDir = join(root, "bin");
      mkdirSync(binDir, { recursive: true });
      if (present) {
        writeFileSync(join(binDir, STUB), script);
        chmodSync(join(binDir, STUB), 0o755);
      }
      const resolved = resolveFleetProviderBinary(stubAdapter, { HOME: home, PATH: `${binDir}:/usr/bin:/bin` }, undefined, root);
      if (present) {
        expect(resolved).toEqual({ path: join(binDir, STUB), realPath: realpathSync(join(binDir, STUB)), version: "unavailable" });
      } else {
        expect(resolved).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Since B-SEC-LANE-LOGIN-SHELL the lookup runs `/bin/sh` by absolute path, so a TERM-ignoring
  // `sh` on the lane PATH (whose first entry, the node shim dir, is lane-writable) never runs at
  // all; the bound still holds and the planted shell must leave no trace.
  it.runIf(process.platform !== "win32")("SIGKILLs a provider lookup shell that ignores the probe timeout's TERM signal", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-timeout-"));
    try {
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const bin = join(root, "bin");
      mkdirSync(bin);
      const plantedRan = join(root, "planted-sh-ran");
      writeFileSync(join(bin, "sh"), `#!/bin/sh\n: > ${shellQuoteForTest(plantedRan)}\ntrap '' TERM\nwhile :; do :; done\n`);
      chmodSync(join(bin, "sh"), 0o755);
      const startedAt = Date.now();

      expect(resolveFleetProviderBinary(stubAdapter, {
        HOME: home,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`
      }, undefined, root)).toBeUndefined();
      expect(Date.now() - startedAt).toBeLessThan(3_500);
      expect(existsSync(plantedRan)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #143 as reported: the real `sh` sourced the lane HOME's .profile, which the lane can write and
  // which ignores TERM. Since B-SEC-LANE-LOGIN-SHELL the lookup shell is non-login, so the profile
  // must not run at all, and the bound still holds. A sleeping loop, so an orphaned child of a
  // killed shell would exit on its own.
  it.runIf(process.platform !== "win32")("SIGKILLs a login shell whose lane .profile traps the timeout's TERM", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-profile-timeout-"));
    try {
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const profileRan = join(root, "profile-ran");
      writeFileSync(join(home, ".profile"), `: > ${shellQuoteForTest(profileRan)}\ntrap '' TERM\nwhile :; do sleep 1; done\n`);
      const startedAt = Date.now();

      expect(resolveFleetProviderBinary(stubAdapter, { HOME: home, PATH: "/usr/bin:/bin" }, undefined, root)).toBeUndefined();
      expect(Date.now() - startedAt).toBeLessThan(3_500);
      expect(existsSync(profileRan)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The lane PATH also chooses WHICH binary the version probe runs, and its first entry (the node
  // shim dir) is lane-writable, so the second spawn is as lane-controlled as the first and needs the
  // same kill signal.
  it.runIf(process.platform !== "win32")("SIGKILLs a PATH-selected provider binary whose version probe traps TERM", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-version-timeout-"));
    try {
      const binDir = join(root, "bin");
      writeTestExecutable(join(binDir, STUB), "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 1; done\n");
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const startedAt = Date.now();

      expect(resolveFleetProviderBinary(stubAdapter, { HOME: home, PATH: `${binDir}:/usr/bin:/bin` }, undefined, root))
        .toEqual({ path: join(binDir, STUB), realPath: realpathSync(join(binDir, STUB)), version: "unavailable" });
      expect(Date.now() - startedAt).toBeLessThan(3_500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("spawnFleetLane provider binary record", () => {
  it("records the binary the lane actually ran and persists it", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-spawn-"));
    let pid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(root);
      const laneDir = join(root, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      // The spawn env PATH offers one `codex`; the OPERATOR's login profile puts another first, the
      // way the operator's own shell resolves it (5ecebbc2). The lane runs the operator-selected one.
      writeProviderStub(join(root, "env-bin"), "codex", "env-version");
      const loginBinary = writeProviderStub(join(root, "login-bin"), "codex", "login-version");
      const operatorHome = join(root, "operator-home");
      writeLoginProfile(operatorHome, join(root, "login-bin"));
      // The lane HOME (codex lanes run with HOME at <worktree>/.serai/lane-home) is lane-writable,
      // so a third `codex` it tries to put first must not win (B-SEC-LANE-LOGIN-SHELL). The conductor
      // refuses a lane home with group/other access, so plant it the way it creates one.
      writeProviderStub(join(root, "lane-bin"), "codex", "lane-version");
      mkdirSync(join(laneDir, ".serai", "lane-home"), { recursive: true, mode: 0o700 });
      writeLoginProfile(join(laneDir, ".serai", "lane-home"), join(root, "lane-bin"));
      const lane = laneFixture({
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: "codex exec",
        env: { PATH: `${join(root, "env-bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        status: "delegated",
        // A previous spawn's record must not survive into this one.
        providerBinary: { path: "/stale/codex", realPath: "/stale/codex", version: "stale" }
      });
      const spawned = withProcessEnv({ HOME: operatorHome }, () => spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 }));
      pid = spawned.pid;
      expect(spawned.status).toBe("spawned");
      const ranMarker = join(laneDir, "provider-ran.txt");
      for (let attempt = 0; attempt < 100 && !existsSync(ranMarker); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const ran = readFileSync(ranMarker, "utf8").trim();
      expect(ran).toBe(loginBinary);
      expect(spawned.providerBinary).toEqual({ path: ran, realPath: realpathSync(ran), version: "login-version" });
      const manifestPath = join(root, "manifest.json");
      writeFleetManifest(manifestPath, manifestFixture([spawned]));
      expect(readFleetManifest(manifestPath).lanes[0]?.providerBinary).toEqual(spawned.providerBinary);
    } finally {
      if (pid) process.kill(-pid, "SIGTERM");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears a previous record when this spawn does not run a provider executable", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-provider-clear-"));
    let pid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(root);
      const laneDir = join(root, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const spawned = spawnAttestedFleetLane(laneFixture({
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: "sleep 5",
        status: "delegated",
        providerBinary: { path: "/stale/codex", realPath: "/stale/codex", version: "stale" }
      }), { darwin: false, readinessMs: 500 });
      pid = spawned.pid;
      expect(spawned.status).toBe("spawned");
      expect(spawned.providerBinary).toBeUndefined();
    } finally {
      if (pid) process.kill(-pid, "SIGTERM");
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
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
  return String(result.stdout).trim();
}

function createGitFixture(tempDir: string): { repoDir: string; baseCommit: string } {
  const repoDir = join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-q"]);
  writeFileSync(join(repoDir, "fixture.txt"), "base\n");
  runGit(repoDir, ["add", "fixture.txt"]);
  runGit(repoDir, ["commit", "-qm", "test fixture base"]);
  return { repoDir, baseCommit: runGit(repoDir, ["rev-parse", "HEAD"]) };
}

function addRegisteredWorktree(repoDir: string, worktreePath: string, commit: string): void {
  runGit(repoDir, ["worktree", "add", "--detach", worktreePath, commit]);
}

function testProcessGroupIsAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function withoutAmbientFleetSession<T>(operation: () => Promise<T>): Promise<T> {
  const sessionId = process.env.SERAI_SESSION_ID;
  delete process.env.SERAI_SESSION_ID;
  try {
    return await operation();
  } finally {
    if (sessionId === undefined) delete process.env.SERAI_SESSION_ID;
    else process.env.SERAI_SESSION_ID = sessionId;
  }
}

async function waitForTestProcessGroupExit(pid: number): Promise<boolean> {
  for (let iteration = 0; iteration < 100; iteration += 1) {
    if (!fleetLaneProcessGroupOrPidIsAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !fleetLaneProcessGroupOrPidIsAlive(pid);
}

async function waitForTestFiles(paths: string[]): Promise<boolean> {
  for (let iteration = 0; iteration < 500; iteration += 1) {
    if (paths.every((path) => existsSync(path))) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  return paths.every((path) => existsSync(path));
}

/** Run a synchronous operation with process env overrides, restoring the previous values after. */
function withProcessEnv<T>(overrides: Record<string, string>, operation: () => T): T {
  const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  Object.assign(process.env, overrides);
  try {
    return operation();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function writeTestExecutable(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o755 });
}

/**
 * Provision under a throwaway operator HOME whose `.profile` prints a banner and puts `binDir`
 * first on PATH, so the `node` on the operator-login PATH (the one provisioning runs with) is the
 * one the test chose rather than whatever the host's own profile resolves (the exact mismatch the
 * runtime pin exists for).
 */
function withLoginShellBin<T>(tempDir: string, binDir: string, operation: () => T): T {
  const loginHome = join(tempDir, "login-home");
  mkdirSync(loginHome, { recursive: true });
  writeFileSync(
    join(loginHome, ".profile"),
    `echo 'login profile banner, not a runtime payload'\nPATH='${binDir}':"$PATH"; export PATH\n`
  );
  return withProcessEnv({ HOME: loginHome }, operation);
}

/** A bin dir whose `node` is the Node running this suite, for a login shell that must run real JS. */
function suiteNodeBinDir(tempDir: string): string {
  const binDir = join(tempDir, "suite-node-bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(process.execPath, join(binDir, "node"));
  return binDir;
}

/** Commit a minimal `packages/core` so provisioning runs the native module preflight. */
function commitCorePackage(repoDir: string): string {
  mkdirSync(join(repoDir, "packages/core"), { recursive: true });
  writeFileSync(join(repoDir, "packages/core/package.json"), '{"name":"@serai/core"}\n');
  runGit(repoDir, ["add", "packages/core/package.json"]);
  runGit(repoDir, ["commit", "-qm", "add core package"]);
  return runGit(repoDir, ["rev-parse", "HEAD"]);
}

/** A loadable stand-in for better-sqlite3 under `<parent>/node_modules`; returns that node_modules dir. */
function stageFakeBetterSqlite3(parent: string): string {
  const moduleDir = join(parent, "node_modules", "better-sqlite3");
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(join(moduleDir, "package.json"), JSON.stringify({ name: "better-sqlite3", main: "index.js" }));
  writeFileSync(join(moduleDir, "index.js"), "module.exports = class Database { constructor(file) { this.file = file; } close() {} };\n");
  return join(parent, "node_modules");
}

const TEST_FLEET_OPERATOR_ATTESTATION = {
  by: "fleet-test@example.invalid",
  reason: "reviewed test-only custom spawn command"
};

/** Keep lifecycle tests focused on their own contracts while explicitly authorizing their custom shell stubs. */
function spawnAttestedFleetLane(
  lane: Parameters<typeof spawnFleetLaneAtBoundary>[0],
  input: Parameters<typeof spawnFleetLaneAtBoundary>[1] = {}
): ReturnType<typeof spawnFleetLaneAtBoundary> {
  return spawnFleetLaneAtBoundary(lane, {
    operatorAttestation: TEST_FLEET_OPERATOR_ATTESTATION,
    ...input
  });
}

interface ManifestSpawnWorkerResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface ManifestSpawnWorker {
  readyPath: string;
  /** True once the child has closed, whatever its status. */
  exited: () => boolean;
  /** SIGKILL a worker that is still parked on the barrier; a no-op once it has closed. */
  kill: () => void;
  completed: Promise<ManifestSpawnWorkerResult>;
}

function startManifestSpawnWorker(input: {
  manifestPath: string;
  laneId: string;
  readyPath: string;
  barrierPath: string;
  /** Extra `node` arguments placed before the tsx loader (a slow-start preload in the seam test). */
  nodeArgs?: string[];
  /** Worker entry; defaults to the manifest spawn worker fixture. */
  entry?: string;
}): ManifestSpawnWorker {
  const child = spawn(process.execPath, [
    ...(input.nodeArgs ?? []),
    "--import",
    tsxLoader,
    input.entry ?? manifestSpawnWorker,
    input.manifestPath,
    input.laneId,
    input.readyPath,
    input.barrierPath
  ], {
    cwd: cliRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  let exited = false;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return {
    readyPath: input.readyPath,
    exited: () => exited,
    kill: () => {
      if (!exited) child.kill("SIGKILL");
    },
    completed: new Promise((resolveChild) => {
      child.once("error", (error) => {
        exited = true;
        resolveChild({ status: null, stdout, stderr: `${stderr}${String(error)}` });
      });
      child.once("close", (status) => {
        exited = true;
        resolveChild({ status, stdout, stderr });
      });
    })
  };
}

/**
 * Wait until every worker has written its ready file.
 *
 * A worker is a `node --import tsx` child that has to transpile the supervisor before it can
 * announce itself, so how long that takes is a property of the host's load, not of the code under
 * test. The wait is therefore tied to the workers themselves instead of a fixed poll budget: it
 * ends `ready` when every ready file exists, and ends `worker-exited` the moment a worker closes
 * without having announced itself (which is a real failure and reports that worker's stderr).
 * The only wall-clock bound is the test's own timeout.
 */
async function waitForManifestSpawnWorkersReady(
  workers: ManifestSpawnWorker[]
): Promise<{ state: "ready" } | { state: "worker-exited"; detail: string }> {
  for (;;) {
    if (workers.every((worker) => existsSync(worker.readyPath))) return { state: "ready" };
    const dead = workers.find((worker) => worker.exited() && !existsSync(worker.readyPath));
    if (dead) {
      const result = await dead.completed;
      return {
        state: "worker-exited",
        detail: `worker for ${dead.readyPath} exited with status ${String(result.status)} before it was ready\n${result.stderr}`
      };
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe("Codex fleet process collection", () => {
  it("recognizes Codex exec wrappers but ignores mcp-server and shell grep noise", () => {
    expect(isCodexExecCommand("node /opt/homebrew/bin/codex exec -C /tmp/lane -m gpt-5.5 prompt")).toBe(true);
    expect(isCodexExecCommand("/opt/homebrew/lib/node_modules/@openai/codex/bin/codex exec -C /tmp/lane prompt")).toBe(true);
    expect(isCodexExecCommand("node /opt/homebrew/bin/codex mcp-server")).toBe(false);
    expect(isCodexExecCommand('/bin/zsh -lc ps -axo pid=,command= | rg "codex exec"')).toBe(false);
  });

  it("dedupes active wrapper/native pairs by lane and ignores stale low-RSS leaks", () => {
    const snapshot = codexProcessSnapshotFromPs(`
1100     1 SN     1000 02:00:00 node /opt/homebrew/bin/codex mcp-server
21000     1 SNs      16 15-00:00:00 node /opt/homebrew/bin/codex exec --skip-git-repo-check -C /tmp/dead-lane -m gpt-5.5 stale prompt
21001 21000 SN     4000 15-00:00:00 /opt/homebrew/lib/node_modules/@openai/codex/bin/codex exec --skip-git-repo-check -C /tmp/dead-lane -m gpt-5.5 stale prompt
41001     1 SN    32768 00:00:30 node /opt/homebrew/bin/codex exec --skip-git-repo-check -C /tmp/live-lane -m gpt-5.5 live prompt
41002 41001 SN    98304 00:00:30 /opt/homebrew/lib/node_modules/@openai/codex/bin/codex exec --skip-git-repo-check -C /tmp/live-lane -m gpt-5.5 live prompt
`);

    expect(snapshot.observed).toBe(4);
    expect(snapshot.stale).toBe(2);
    expect(snapshot.ignored).toBe(2);
    expect(snapshot.activeLanes).toBe(1);
  });

  it("counts separate shared-worktree wrappers as separate active lanes", () => {
    const snapshot = codexProcessSnapshotFromPs(`
41001     1 SN    32768 00:00:30 node /opt/homebrew/bin/codex exec -C /repo -m gpt-5.5 prompt
41002 41001 SN    98304 00:00:30 /opt/homebrew/bin/codex exec -C /repo -m gpt-5.5 prompt
42001     1 SN    32768 00:00:30 node /opt/homebrew/bin/codex exec -C /repo -m gpt-5.5 prompt
42002 42001 SN    98304 00:00:30 /opt/homebrew/bin/codex exec -C /repo -m gpt-5.5 prompt
`);

    expect(snapshot.activeLanes).toBe(2);
  });

  it("ignores defunct Codex exec rows even when RSS parsing succeeds", () => {
    const snapshot = codexProcessSnapshotFromPs(`
50001     1 Z         0 00:05:00 /opt/homebrew/bin/codex exec -C /tmp/zombie <defunct>
`);

    expect(snapshot.observed).toBe(1);
    expect(snapshot.zombie).toBe(1);
    expect(snapshot.activeLanes).toBe(0);
  });
});

describe("agent-neutral fleet process collection", () => {
  it("matches headless Claude wrappers without counting interactive Claude or shell noise", () => {
    const snapshot = fleetLaneProcessSnapshotFromPs(`
61001     1 SN    65536 00:00:30 claude -p prompt --model sonnet
61002 61001 SN   131072 00:00:30 /opt/homebrew/bin/claude --print prompt
62001     1 SN    65536 00:00:30 claude
62002     1 SN     4096 00:00:30 /bin/zsh -lc ps -axo pid=,command= | rg "claude -p"
62003     1 SN    65536 00:00:30 node /opt/claude/claude -p prompt
`);

    expect(snapshot.observed).toBe(3);
    expect(snapshot.activeLanes).toBe(2);
    expect(snapshot.fleetLaneProcessesByProvider).toEqual({ claude: 2 });
  });

  it("uses provider thresholds and keeps high-RSS suspected Claude hangs active", () => {
    const snapshot = fleetLaneProcessSnapshotFromPs(`
71001     1 SN    16384 02:00:00 claude -p stale-low-rss
72001     1 SN    65536 03:00:00 claude --print suspected-hang
73001     1 Z         0 00:05:00 claude -p zombie <defunct>
74001     1 SN    32768 00:00:30 codex exec -C /tmp/lane prompt
`);

    expect(snapshot).toMatchObject({
      observed: 4,
      activeLanes: 2,
      ignored: 2,
      stale: 1,
      zombie: 1,
      fleetLaneProcessesByProvider: { codex: 1, claude: 1 }
    });
  });

  it("merges generic process overrides only when supplied", () => {
    const base = {
      cpuCount: 8,
      existingCodexProcesses: 1
    };
    expect(mergeFleetSystemResources(base, {})).toEqual(base);
    expect(mergeFleetSystemResources(base, {
      existingFleetLaneProcesses: 3,
      fleetLaneProcessesByProvider: { codex: 1, claude: 2, bad: -1 }
    })).toMatchObject({
      existingCodexProcesses: 1,
      existingFleetLaneProcesses: 3,
      fleetLaneProcessesByProvider: { codex: 1, claude: 2 }
    });
    const simulated = mergeFleetSystemResources({ ...base, swapTotalBytes: 9 * 1024 ** 3, swapUsedBytes: 8.3 * 1024 ** 3 },
      { cpuCount: 8, freeMemoryBytes: 32 * 1024 ** 3 });
    expect(simulated.swapUsedBytes).toBeUndefined();
    expect(simulated.swapTotalBytes).toBeUndefined();
    expect(mergeFleetSystemResources({ ...base, swapTotalBytes: 9, swapUsedBytes: 8 }, {}).swapUsedBytes).toBe(8);
  });
});

describe("fleet memory availability collection", () => {
  it("expands only after two calm samples and never crosses immutable ceilings", () => {
    const baseline = computeFleetResourceBudget({
      profile: "workstation",
      requestedLanes: 6,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 20 * 1024 ** 3,
        loadAverage1m: 8,
        existingCodexProcesses: 0,
        providerMaxConcurrent: 4
      },
      maxConcurrentOverride: 3
    });
    expect(baseline.recommendedMaxConcurrent).toBe(1);

    const recovered = { cpuCount: 8, freeMemoryBytes: 20 * 1024 ** 3, loadAverage1m: 0, existingCodexProcesses: 1 };
    const first = reevaluateFleetRuntimeCapacity({
      baseline,
      resources: recovered,
      activeLocalLanes: 1,
      policyMaxConcurrent: 2,
      state: { currentLimit: 1, calmSamples: 0 }
    });
    expect(first).toMatchObject({ limit: 1, sampledLimit: 2, state: { calmSamples: 1, expansionTarget: 2 } });

    const second = reevaluateFleetRuntimeCapacity({
      baseline,
      resources: recovered,
      activeLocalLanes: 1,
      policyMaxConcurrent: 2,
      state: first.state
    });
    expect(second).toMatchObject({ limit: 2, sampledLimit: 2, state: { currentLimit: 2, calmSamples: 0 } });
  });

  it("uses Linux MemAvailable when present", () => {
    expect(availableMemoryBytesFromMeminfo("MemTotal: 100 kB\nMemAvailable: 42 kB\n")).toBe(42 * 1024);
  });

  it("uses macOS reclaimable pages instead of raw free pages", () => {
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                10.",
      "Pages active:                             100.",
      "Pages inactive:                           20.",
      "Pages speculative:                         5.",
      "Pages purgeable:                           7."
    ].join("\n");

    expect(availableMemoryBytesFromVmStat(vmStat, 1024 ** 3)).toBe((10 + 20 + 7) * 16_384);
  });

  it("parses macOS memory_pressure -Q available percentage", () => {
    const output = [
      "The system has 17179869184 (1048576 pages with a page size of 16384).",
      "System-wide memory free percentage: 25%"
    ].join("\n");

    expect(availableMemoryBytesFromMemoryPressure(output, 1)).toBe(4_294_967_296);
    expect(availableMemoryBytesFromMemoryPressure("System-wide memory free percentage: nope", 17_179_869_184)).toBeUndefined();
  });

  it("keeps explicit freeMemoryBytes overrides ahead of host probes", () => {
    const base = {
      cpuCount: 8,
      totalMemoryBytes: 32 * 1024 ** 3,
      freeMemoryBytes: 4 * 1024 ** 3
    };

    expect(mergeFleetSystemResources(base, { freeMemoryBytes: 9 * 1024 ** 3 }).freeMemoryBytes).toBe(9 * 1024 ** 3);
  });
});

describe("fleet conductor liveness signals", () => {
  it.each([
    [FLEET_CONDUCTOR_DEAD_AFTER_MS, false, undefined],
    [FLEET_CONDUCTOR_DEAD_AFTER_MS + 1, true, "heartbeat-stale"]
  ] as const)("uses a strict greater-than-two-minutes stale boundary at %sms", (heartbeatAgeMs, dead, reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T10:05:00.000Z"));
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-conductor-live-"));
    try {
      const manifestPath = join(tempDir, "manifest.json");
      const paths = conductorPathsForManifest(manifestPath);
      writeFileSync(paths.journalPath, "", "utf8");
      writeFileSync(paths.pidPath, JSON.stringify({
        pid: process.pid,
        startedAt: "2026-07-16T09:00:00.000Z",
        heartbeatAt: new Date(Date.now() - heartbeatAgeMs).toISOString()
      }), "utf8");

      expect(inspectFleetConductor({ manifestPath })).toMatchObject({
        pid: process.pid,
        pidAlive: true,
        heartbeatAgeMs,
        staleAfterMs: FLEET_CONDUCTOR_DEAD_AFTER_MS,
        stale: dead,
        dead,
        ...(reason ? { reason } : {})
      });
    } finally {
      vi.useRealTimers();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("assembles sync and fleets rows with the exact shared OpsStatusRow fields", () => {
    const now = new Date("2026-07-16T10:05:00.000Z");
    const [sync, fleets] = buildOpsStatusRowInputs({
      now,
      sync: {
        verdict: "crit",
        topReasons: ["outbox stalled"],
        computedAt: "2026-07-16T10:04:30.000Z"
      },
      fleets: [{
        manifestPath: "/tmp/fleet/manifest.json",
        pidPath: "/tmp/fleet/conductor.pid",
        journalPath: "/tmp/fleet/conductor.journal.jsonl",
        pidAlive: true,
        heartbeatAt: "2026-07-16T10:02:59.999Z",
        heartbeatAgeMs: FLEET_CONDUCTOR_DEAD_AFTER_MS + 1,
        signalAgeMs: FLEET_CONDUCTOR_DEAD_AFTER_MS + 1,
        staleAfterMs: FLEET_CONDUCTOR_DEAD_AFTER_MS,
        stale: true,
        dead: true,
        reason: "heartbeat-stale"
      }]
    });

    expect(sync).toEqual({
      key: "sync",
      status: "red",
      lastGoodAt: null,
      signalAgeMs: 30_000,
      reason: "outbox stalled",
      drilldown: { label: "Inspect sync", command: "hub sync-status --json" }
    });
    expect(fleets).toEqual({
      key: "fleets",
      status: "red",
      lastGoodAt: null,
      signalAgeMs: FLEET_CONDUCTOR_DEAD_AFTER_MS + 1,
      reason: "1 conductor dead (heartbeat-stale)",
      drilldown: { label: "Inspect fleets", command: "hub fleet status --json --manifest /tmp/fleet/manifest.json" }
    });
  });

  it("keeps missing sync and fleet signals unknown instead of red", () => {
    const [sync, fleets] = buildOpsStatusRowInputs({ fleets: [], now: new Date("2026-07-16T10:05:00.000Z") });
    expect(sync).toMatchObject({ key: "sync", status: "unknown", signalAgeMs: null });
    expect(fleets).toMatchObject({ key: "fleets", status: "unknown", signalAgeMs: null });
  });
});

describe("fleet local manifest planning", () => {
  it("includes conductor heartbeat age in fleet status lane liveness", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T10:05:00.000Z"));
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-status-conductor-"));
    const manifestPath = join(tempDir, "manifest.json");
    const paths = conductorPathsForManifest(manifestPath);
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      createdAt: "2026-07-16T10:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_machine_enrollment",
      surface: "codex",
      sessionId: "sess_fleet_status_owner",
      profile: "laptop_safe",
      resourceBudget: {},
      plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-16T10:00:00.000Z", laneCount: 1, waves: [], warnings: [] },
      lanes: [{
        index: 0,
        laneId: "lane-a",
        taskId: "task-a",
        baseCommit: "abc123",
        worktreePath: tempDir,
        setupCommands: [],
        spawnCommand: "FULL SPAWN COMMAND MUST STAY VERBOSE",
        prompt: "FULL PROMPT MUST STAY VERBOSE",
        model: "gpt-5.6-sol",
        tier: "high",
        staggerOffsetMs: 0,
        title: "lane-a",
        laneClaims: [],
        env: { SERAI_FLEET_MANIFEST: manifestPath },
        status: "spawned",
        respawnCount: 0
      }]
    }), "utf8");
    writeFileSync(paths.pidPath, JSON.stringify({
      pid: process.pid,
      startedAt: "2026-07-16T09:00:00.000Z",
      heartbeatAt: "2026-07-16T10:04:30.000Z"
    }), "utf8");
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: "2026-07-16T10:00:00.000Z",
      group: {
        fanOutGroupId: "fog-status",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex"
      },
      policy: parseConductorPolicy({ gates: { "lane-a": { command: "pnpm test" } } }),
      manifestPath
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-16T10:00:01.000Z",
      event: {
        kind: "lanes-registered",
        at: "2026-07-16T10:00:01.000Z",
        lanes: [{ laneId: "lane-a", taskId: "task-a" }]
      }
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-16T10:00:02.000Z",
      event: {
        kind: "completion",
        at: "2026-07-16T10:00:02.000Z",
        taskId: "task-a",
        runStatus: "succeeded"
      }
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-16T10:00:03.000Z",
      event: {
        kind: "gate-finished",
        at: "2026-07-16T10:00:03.000Z",
        laneId: "lane-a",
        exitCode: 7,
        outputTail: { text: "FAIL fleet gate", truncated: false }
      }
    });
    for (let index = 0; index < 105; index += 1) {
      appendConductorJournalEntry(paths.journalPath, {
        v: 1,
        kind: "event",
        at: "2026-07-16T10:00:04.000Z",
        event: {
          kind: "attention-raised",
          at: "2026-07-16T10:00:04.000Z",
          attentionKind: "lane-liveness-suspect",
          subject: `extra-${index}`,
          laneId: "lane-a",
          taskId: "task-a",
          summary: `extra attention ${index}`
        }
      });
    }
    appendFileSync(paths.journalPath, `${"not-json\n".repeat(55)}`, "utf8");

    try {
      const dataset = createDemoDataset();
      dataset.workflowTasks.push({
        id: "task-a",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        kind: "delegation",
        status: "succeeded",
        title: "FULL TASK TITLE MUST STAY VERBOSE",
        description: "FULL TASK DESCRIPTION MUST STAY VERBOSE",
        actorId: "agent_codex",
        safeInput: { content: "FULL SAFE INPUT MUST STAY VERBOSE" },
        safeResult: {
          summary: "done",
          diagnostics: [{ status: "passed" }],
          body: "RAW SMALL RESULT BODY MUST NOT LEAK"
        },
        sourceReceiptIds: [],
        resultReceiptId: "receipt-task-a",
        createdAt: "2026-07-16T10:00:00.000Z",
        updatedAt: "2026-07-16T10:00:03.000Z"
      });
      const runtimeStore = new InMemoryHubStore(dataset);
      const compact = await handleDelegationCommand({
        command: "fleet:status",
        flags: { manifest: manifestPath, surface: "codex" },
        runtimeStore,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "status"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      }) as {
        manifest?: unknown;
        sessionOwner: { sessionId: string; surface: string } | null;
        enrollmentActorId: string | null;
        phase?: string;
        laneSummary: Record<string, number>;
        statusSummary: { total: number; task: Record<string, number>; liveness: Record<string, number> };
        lanes: Array<{
          laneId: string;
          taskId?: string;
          laneStatus: string;
          taskStatus?: string;
          resultReceiptId?: string;
          safeResult?: Record<string, unknown>;
          liveness: { conductor?: { heartbeatAgeMs?: number; dead: boolean } };
        }>;
        openAttention: unknown[];
        openAttentionOmitted: number;
        conductor: {
          openAttention: unknown[];
          openAttentionOmitted: number;
          warnings: string[];
          warningsOmitted: number;
        };
      };

      expect(compact.manifest).toBeUndefined();
      expect(compact.sessionOwner).toEqual({
        sessionId: "sess_fleet_status_owner",
        surface: "codex"
      });
      expect(compact.enrollmentActorId).toBe("agent_machine_enrollment");
      expect(compact.statusSummary).toMatchObject({ total: 1, task: { succeeded: 1 } });
      expect(Object.values(compact.laneSummary).reduce((total, count) => total + count, 0)).toBe(1);
      expect(compact.openAttention).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "gate-failed", laneId: "lane-a" }),
        expect.objectContaining({ kind: "completed" })
      ]));
      expect(compact.openAttention).toHaveLength(100);
      expect(compact.openAttentionOmitted).toBe(7);
      expect(compact.conductor.openAttention).toHaveLength(100);
      expect(compact.conductor.openAttentionOmitted).toBe(7);
      expect(compact.conductor.warnings).toHaveLength(50);
      expect(compact.conductor.warningsOmitted).toBe(5);
      expect(compact.lanes[0]).toMatchObject({
        laneId: "lane-a",
        taskId: "task-a",
        laneStatus: "spawned",
        taskStatus: "succeeded",
        resultReceiptId: "receipt-task-a",
        safeResult: { summary: "done", diagnostics: [{ status: "passed" }] },
        liveness: { conductor: { heartbeatAgeMs: 30_000, dead: false } }
      });
      const compactJson = JSON.stringify(compact);
      expect(compactJson).not.toContain("FULL PROMPT");
      expect(compactJson).not.toContain("FULL SPAWN COMMAND");
      expect(compactJson).not.toContain("FULL TASK TITLE");
      expect(compactJson).not.toContain("FULL TASK DESCRIPTION");
      expect(compactJson).not.toContain("FULL SAFE INPUT");
      expect(compactJson).not.toContain("RAW SMALL RESULT BODY MUST NOT LEAK");

      runtimeStore.appendWorkflowTask({
        ...dataset.workflowTasks.at(-1)!,
        safeResult: {
          summary: `OVERSIZED_RESULT_${"x".repeat(900_000)}`,
          body: "RAW RESULT BODY MUST NOT LEAK"
        }
      });
      const oversized = await handleDelegationCommand({
        command: "fleet:status",
        flags: { manifest: manifestPath, surface: "codex" },
        runtimeStore,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "status"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      }) as { lanes: Array<{ safeResult?: Record<string, unknown> }> };
      const oversizedSafeResult = oversized.lanes[0]?.safeResult;
      expect(oversizedSafeResult).toMatchObject({ truncated: true });
      expect(new TextEncoder().encode(JSON.stringify(oversizedSafeResult)).byteLength)
        .toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
      expect(JSON.stringify(oversized)).not.toContain("RAW RESULT BODY MUST NOT LEAK");

      const verbose = await handleDelegationCommand({
        command: "fleet:status",
        flags: { manifest: manifestPath, surface: "codex", verbose: true },
        runtimeStore,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "status"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      }) as {
        manifest: { lanes: Array<{ liveness: { conductor: { heartbeatAgeMs: number; dead: boolean } } }> };
        conductor: { gates: Array<{ laneId: string; exitCode: number; outputTail: { text: string; truncated: boolean } }> };
      };

      expect(verbose.manifest.lanes[0]?.liveness.conductor).toMatchObject({
        heartbeatAgeMs: 30_000,
        dead: false
      });
      expect(JSON.stringify(verbose.manifest)).toContain("FULL PROMPT");
      expect(verbose.conductor.gates).toContainEqual(expect.objectContaining({
        laneId: "lane-a",
        exitCode: 7,
        outputTail: { text: "FAIL fleet gate", truncated: false }
      }));

      rmSync(paths.journalPath, { force: true });
      rmSync(paths.pidPath, { force: true });
      const withoutConductor = await handleDelegationCommand({
        command: "fleet:status",
        flags: { manifest: manifestPath, surface: "codex" },
        runtimeStore,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "status"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      });
      expect(withoutConductor).toMatchObject({
        phase: null,
        laneSummary: null,
        conductor: null,
        statusSummary: { total: 1, manifest: { spawned: 1 }, task: { succeeded: 1 } }
      });
    } finally {
      vi.useRealTimers();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses manual --only --spawn while a live conductor owns the manifest", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-"));
    const manifestPath = join(tempDir, "manifest.json");
    const pidPath = conductorPathsForManifest(manifestPath).pidPath;
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      lanes: [{ laneId: "lane-a", status: "delegated" }]
    }), "utf8");
    writeFileSync(pidPath, JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString()
    }), "utf8");

    try {
      await expect(handleDelegationCommand({
        command: "fleet:launch",
        flags: { manifest: manifestPath, only: "lane-a", spawn: true, surface: "codex" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      })).rejects.toThrow(/conductor \d+ owns spawning.*hub fleet halt \+ resume/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses --only --spawnTemplate instead of silently spawning the recorded command", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-rearm-template-"));
    const manifestPath = join(tempDir, "manifest.json");
    // A lane whose recorded command is a harmless no-op: if the guard regresses and the
    // re-arm path runs anyway, this test must not launch a real agent.
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      lanes: [{
        laneId: "lane-a",
        status: "delegated",
        spawnCommand: "true",
        spawnTemplateProvenance: "custom",
        worktreePath: join(tempDir, "worktrees", "lane-a")
      }]
    }), "utf8");

    try {
      for (const flags of [
        { manifest: manifestPath, only: "lane-a", spawn: true, spawnTemplate: "my-agent {laneDir} {prompt}", surface: "codex" },
        { manifest: manifestPath, only: "lane-a", spawnTemplate: "my-agent {laneDir} {prompt}", surface: "codex" }
      ]) {
        await expect(handleDelegationCommand({
          command: "fleet:launch",
          flags,
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "launch"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })).rejects.toThrow(/--only lane-a cannot apply --spawnTemplate.*rendered at plan time/s);
      }

      // The refusal must leave the recorded command and its provenance untouched.
      const persisted = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        lanes: Array<{ spawnCommand?: string; spawnTemplateProvenance?: string }>;
      };
      expect(persisted.lanes[0]?.spawnCommand).toBe("true");
      expect(persisted.lanes[0]?.spawnTemplateProvenance).toBe("custom");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // B-FLEET-LANEHOME-HARDEN (#142): `--only --provision` used to write back the whole manifest it
  // read before provisioning, unlocked. The lane's follow-up setup command stands in for a conductor
  // that updates the manifest WHILE provisioning runs; like the conductor it honours the mutation lock
  // (mkdir exclusivity), so it also fails if provisioning were to hold that lock for its duration.
  describe("--only --provision against a concurrent manifest writer", () => {
    function provisionWithConcurrentWrite(
      tempDir: string,
      concurrentLanes: (laneA: FleetManifest["lanes"][number], laneB: FleetManifest["lanes"][number]) => FleetManifest["lanes"]
    ): { manifestPath: string; launch: () => Promise<unknown> } {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane-a");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const manifestPath = join(tempDir, "manifest.json");
      const concurrentPath = join(tempDir, "concurrent-manifest.json");
      const lockPath = `${manifestPath}.mutation.lock`;
      const laneA = {
        ...laneFixture({ laneId: "lane-a", baseCommit, worktreePath: laneDir, status: "planned" }),
        setupCommands: [
          "true",
          `mkdir ${shellQuoteForTest(lockPath)} && cp ${shellQuoteForTest(concurrentPath)} ${shellQuoteForTest(manifestPath)} && rmdir ${shellQuoteForTest(lockPath)}`
        ]
      };
      const laneB = laneFixture({ index: 1, laneId: "lane-b", baseCommit, worktreePath: join(tempDir, "lane-b"), status: "planned" });
      const manifest = manifestFixture([laneA, laneB]);
      writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
      writeFileSync(concurrentPath, JSON.stringify({ ...manifest, lanes: concurrentLanes(laneA, laneB) }), "utf8");
      // The recorded runtime comes from the operator-login PATH; give it this suite's Node.
      const loginHome = join(tempDir, "login-home");
      mkdirSync(loginHome, { recursive: true });
      writeFileSync(join(loginHome, ".profile"), `PATH=${shellQuoteForTest(suiteNodeBinDir(tempDir))}:"$PATH"\nexport PATH\n`);
      process.env.HOME = loginHome;
      const launch = () => handleDelegationCommand({
        command: "fleet:launch",
        flags: { manifest: manifestPath, only: "lane-a", provision: true, surface: "codex" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      });
      return { manifestPath, launch };
    }

    it("keeps a conductor update made during provisioning and patches in only the lane's runtime", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-only-provision-"));
      const previousHome = process.env.HOME;
      try {
        const { manifestPath, launch } = provisionWithConcurrentWrite(
          tempDir,
          (laneA, laneB) => [laneA, { ...laneB, status: "spawned", pid: 424242, spawnedAt: "2026-07-18T00:01:00.000Z" }]
        );
        const result = await launch() as { provisioned: boolean; lane?: FleetManifest["lanes"][number] };

        const persisted = readFleetManifest(manifestPath);
        expect(persisted.lanes.find((lane) => lane.laneId === "lane-b")).toMatchObject({
          status: "spawned",
          pid: 424242,
          spawnedAt: "2026-07-18T00:01:00.000Z"
        });
        const provisioned = persisted.lanes.find((lane) => lane.laneId === "lane-a");
        expect(provisioned?.nodeRuntime?.modules).toBe(process.versions.modules);
        expect(provisioned?.status).toBe("planned");
        expect(result).toMatchObject({ provisioned: true, lane: { laneId: "lane-a", nodeRuntime: provisioned?.nodeRuntime } });
        expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
      } finally {
        process.env.HOME = previousHome;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("refuses to resurrect a lane a concurrent writer removed during provisioning", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-only-provision-removed-"));
      const previousHome = process.env.HOME;
      try {
        const { manifestPath, launch } = provisionWithConcurrentWrite(tempDir, (_laneA, laneB) => [laneB]);

        await expect(launch()).rejects.toThrow(/fleet manifest has no lane lane-a\./);
        expect(readFleetManifest(manifestPath).lanes.map((lane) => lane.laneId)).toEqual(["lane-b"]);
        expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
      } finally {
        process.env.HOME = previousHome;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  // B-SEC-LANE-LOGIN-SHELL sub-item: `--only --spawn --policy` used to write the policy attestation
  // back from the copy it read at the start, outside the manifest mutation lock, before the locked
  // spawn even tried the lock. A held lock must leave the manifest byte-for-byte untouched.
  it("records an --only --spawn policy attestation only under the manifest mutation lock", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-only-spawn-lock-"));
    try {
      const manifestPath = join(tempDir, "manifest.json");
      const policyPath = join(tempDir, "policy.json");
      writeFileSync(manifestPath, JSON.stringify(manifestFixture([
        laneFixture({ laneId: "lane-a", worktreePath: join(tempDir, "lane-a"), spawnCommand: "true", status: "delegated" })
      ])), "utf8");
      writeFileSync(policyPath, JSON.stringify({ operatorAttestation: TEST_FLEET_OPERATOR_ATTESTATION }), "utf8");
      // A lock whose owner is a reaped process: the mutation lock refuses to reclaim it at once.
      const reaped = spawnSync(process.execPath, ["-e", ""]).pid;
      const lockPath = `${manifestPath}.mutation.lock`;
      mkdirSync(lockPath, { mode: 0o700 });
      writeFileSync(join(lockPath, "owner"), JSON.stringify({
        v: 1,
        state: "reserved",
        ownerPid: reaped,
        token: "a".repeat(64)
      }), { mode: 0o600 });
      const before = readFileSync(manifestPath, "utf8");

      await expect(handleDelegationCommand({
        command: "fleet:launch",
        flags: { manifest: manifestPath, only: "lane-a", spawn: true, policy: policyPath, surface: "codex" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      })).rejects.toThrow(/^fleet manifest mutation refused: manifest mutation lock ownership is stale or unknown/);
      expect(readFileSync(manifestPath, "utf8")).toBe(before);
      expect(readFleetManifest(manifestPath).operatorAttestation).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const lanes = [
    { instructions: "implement lane alpha", laneClaims: ["apps/cli/src/a.ts"], laneRole: "executor", metadata: { laneId: "alpha" } },
    { instructions: "review lane beta", laneClaims: ["apps/cli/src/b.ts"], laneRole: "qa", metadata: { laneId: "beta" } },
    { instructions: "document lane gamma", laneClaims: ["apps/cli/src/c.ts"], laneRole: "executor", metadata: { laneId: "gamma" } }
  ];

  it("keeps the Codex plan, local plan, and manifest fixture byte-identical", () => {
    const fixtureLanes = [{
      instructions: "review current behavior",
      laneClaims: [],
      laneRole: "qa",
      metadata: { laneId: "codex-fixture" }
    }];
    const resources = {
      cpuCount: 8,
      totalMemoryBytes: 17_179_869_184,
      freeMemoryBytes: 8_589_934_592,
      loadAverage1m: 0.5,
      existingCodexProcesses: 0,
      providerMaxConcurrent: 8
    };
    const plan = buildFleetPlan({
      lanes: fixtureLanes,
      profile: "manual",
      resources,
      manifestPath: "/tmp/serai/compat/manifest.json",
      now: "2026-07-27T00:00:00.000Z"
    });
    const localPlan = buildFleetLocalPlan({
      lanes: fixtureLanes,
      manifestPath: "/tmp/serai/compat/manifest.json",
      fleetDir: "/tmp/serai/compat/worktrees",
      baseCommit: "abc123",
      staggerMs: 3_000,
      styleContractMode: "off",
      consumer: "@serai/cli",
      repoRoot: "/tmp/serai/compat"
    });
    const manifest = buildFleetManifest({
      workspaceId: "ws_fixture",
      projectId: "proj_fixture",
      actorId: "agent_fixture",
      surface: "codex",
      plan,
      lanes: fixtureLanes,
      manifestPath: "/tmp/serai/compat/manifest.json",
      localPlan,
      repoRoot: "/tmp/serai/compat",
      now: "2026-07-27T00:00:00.000Z"
    });

    const expected = {
      plan: {
        kind: "fleet-supervisor-plan.v1",
        generatedAt: "2026-07-27T00:00:00.000Z",
        profile: "manual",
        laneCount: 1,
        resourceBudget: {
          profile: "manual",
          requestedLanes: 1,
          recommendedMaxConcurrent: 1,
          blocked: false,
          launchStaggerMs: 2_000,
          checkinTimeoutMinutes: 5,
          assumptions: {
            reserveMemoryBytes: 1_073_741_824,
            estimatedLaneMemoryBytes: 1_073_741_824,
            profileMaxConcurrent: 50
          },
          limits: {
            requested: 1,
            profile: 50,
            cpu: 16,
            memory: 7,
            existingProcesses: 50,
            provider: 8
          },
          resources,
          warnings: [
            "manual profile selected without --maxConcurrent; profile cap is permissive but resource guards still apply."
          ]
        },
        lanes: [{
          index: 0,
          title: "review current behavior",
          laneRole: "qa",
          laneClaims: [],
          readOnlyLikely: true,
          warnings: []
        }],
        waves: [{ index: 0, laneIndices: [0] }],
        manifestPath: "/tmp/serai/compat/manifest.json",
        warnings: [
          "manual profile selected without --maxConcurrent; profile cap is permissive but resource guards still apply."
        ]
      },
      localPlan: {
        kind: "fleet-local-plan.v1",
        manifestPath: "/tmp/serai/compat/manifest.json",
        fleetDir: "/tmp/serai/compat/worktrees",
        baseCommit: "abc123",
        spawnTemplate: DEFAULT_FLEET_SPAWN_TEMPLATE,
        staggerMs: 3_000,
        lanes: [{
          index: 0,
          laneId: "codex-fixture",
          baseCommit: "abc123",
          worktreePath: "/tmp/serai/compat/worktrees/codex-fixture",
          setupCommands: [
            "git worktree add --detach /tmp/serai/compat/worktrees/codex-fixture abc123",
            "if [ -f /tmp/serai/compat/CLAUDE.md ]; then cp /tmp/serai/compat/CLAUDE.md /tmp/serai/compat/worktrees/codex-fixture/CLAUDE.md; fi",
            "pnpm install --prefer-offline",
            "pnpm --filter '@serai/cli^...' build"
          ],
          spawnCommand: `codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C /tmp/serai/compat/worktrees/codex-fixture -m ${DEFAULT_CODEX_FLEET_MODEL} -c model_reasoning_effort="medium" -c mcp_servers={} 'review current behavior'`,
          spawnTemplateProvenance: "registered-adapter",
          prompt: "review current behavior",
          providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/medium`,
          model: DEFAULT_CODEX_FLEET_MODEL,
          tier: "medium",
          staggerOffsetMs: 0
        }]
      },
      manifest: {
        schemaVersion: 1,
        kind: "serai-fleet-manifest",
        createdAt: "2026-07-27T00:00:00.000Z",
        updatedAt: "2026-07-27T00:00:00.000Z",
        workspaceId: "ws_fixture",
        projectId: "proj_fixture",
        actorId: "agent_fixture",
        surface: "codex",
        closeoutMode: "sessionless",
        profile: "manual",
        resourceBudget: undefined as unknown,
        plan: undefined as unknown,
        lanes: undefined as unknown
      }
    };
    expected.manifest.resourceBudget = expected.plan.resourceBudget;
    expected.manifest.plan = {
      kind: expected.plan.kind,
      generatedAt: expected.plan.generatedAt,
      laneCount: expected.plan.laneCount,
      waves: expected.plan.waves,
      warnings: expected.plan.warnings
    };
    expected.manifest.lanes = [{
      index: 0,
      laneId: "codex-fixture",
      baseCommit: "abc123",
      worktreePath: "/tmp/serai/compat/worktrees/codex-fixture",
      setupCommands: [
        "git worktree add --detach /tmp/serai/compat/worktrees/codex-fixture abc123",
        "if [ -f /tmp/serai/compat/CLAUDE.md ]; then cp /tmp/serai/compat/CLAUDE.md /tmp/serai/compat/worktrees/codex-fixture/CLAUDE.md; fi",
        "pnpm install --prefer-offline",
        "pnpm --filter '@serai/cli^...' build"
      ],
      spawnCommand: `codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C /tmp/serai/compat/worktrees/codex-fixture -m ${DEFAULT_CODEX_FLEET_MODEL} -c model_reasoning_effort="medium" -c mcp_servers={} 'review current behavior\n\n## Fleet closeout contract\n\nThis lane has no session scope, so skill outcomes are unavailable — a plumbing condition, not a "no reusable skill" verdict. Record it by code: \`hub hook-stop --skillCloseoutUnavailable no_session_scope --json\`. ${SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK}'`,
      spawnTemplateProvenance: "registered-adapter",
      prompt: `review current behavior\n\n## Fleet closeout contract\n\nThis lane has no session scope, so skill outcomes are unavailable — a plumbing condition, not a "no reusable skill" verdict. Record it by code: \`hub hook-stop --skillCloseoutUnavailable no_session_scope --json\`. ${SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK}`,
      model: DEFAULT_CODEX_FLEET_MODEL,
      tier: "medium",
      staggerOffsetMs: 0,
      title: "review current behavior",
      laneRole: "qa",
      providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/medium`,
      closeoutMode: "sessionless",
      laneClaims: [],
      env: {
        SERAI_WORKSPACE_ID: "ws_fixture",
        SERAI_PROJECT_ID: "proj_fixture",
        SERAI_LANE_ROLE: "qa",
        SERAI_FLEET_MANIFEST: "/tmp/serai/compat/manifest.json"
      },
      environmentManifest: CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      status: "planned",
      respawnCount: 0
    }];

    expect(JSON.stringify({ plan, localPlan, manifest })).toBe(JSON.stringify(expected));
  });

  it("renders deterministic lane setup and spawn commands", () => {
    const plan = buildFleetLocalPlan({
      lanes,
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --cwd {laneDir} --model {model} --tier {tier} --prompt {prompt}",
      staggerMs: 2500,
      styleContractMode: "off",
      model: "gpt-5.5",
      tier: "high",
      consumer: "@serai/cli",
      repoRoot: "/tmp/serai"
    });

    expect(plan).toMatchObject({
      kind: "fleet-local-plan.v1",
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      staggerMs: 2500
    });
    expect(plan.lanes.map((lane) => ({
      laneId: lane.laneId,
      taskId: lane.taskId,
      worktreePath: lane.worktreePath,
      setupCommands: lane.setupCommands,
      spawnCommand: lane.spawnCommand,
      staggerOffsetMs: lane.staggerOffsetMs
    }))).toEqual([
      {
        laneId: "alpha",
        taskId: undefined,
        worktreePath: "/tmp/serai/worktrees/alpha",
        setupCommands: [
          "git worktree add --detach /tmp/serai/worktrees/alpha abc123",
          "if [ -f /tmp/serai/CLAUDE.md ]; then cp /tmp/serai/CLAUDE.md /tmp/serai/worktrees/alpha/CLAUDE.md; fi",
          "pnpm install --prefer-offline",
          "pnpm --filter '@serai/cli^...' build"
        ],
        spawnCommand: "runner --cwd /tmp/serai/worktrees/alpha --model gpt-5.5 --tier high --prompt 'implement lane alpha'",
        staggerOffsetMs: 0
      },
      {
        laneId: "beta",
        taskId: undefined,
        worktreePath: "/tmp/serai/worktrees/beta",
        setupCommands: [
          "git worktree add --detach /tmp/serai/worktrees/beta abc123",
          "if [ -f /tmp/serai/CLAUDE.md ]; then cp /tmp/serai/CLAUDE.md /tmp/serai/worktrees/beta/CLAUDE.md; fi",
          "pnpm install --prefer-offline",
          "pnpm --filter '@serai/cli^...' build"
        ],
        spawnCommand: "runner --cwd /tmp/serai/worktrees/beta --model gpt-5.5 --tier high --prompt 'review lane beta'",
        staggerOffsetMs: 2500
      },
      {
        laneId: "gamma",
        taskId: undefined,
        worktreePath: "/tmp/serai/worktrees/gamma",
        setupCommands: [
          "git worktree add --detach /tmp/serai/worktrees/gamma abc123",
          "if [ -f /tmp/serai/CLAUDE.md ]; then cp /tmp/serai/CLAUDE.md /tmp/serai/worktrees/gamma/CLAUDE.md; fi",
          "pnpm install --prefer-offline",
          "pnpm --filter '@serai/cli^...' build"
        ],
        spawnCommand: "runner --cwd /tmp/serai/worktrees/gamma --model gpt-5.5 --tier high --prompt 'document lane gamma'",
        staggerOffsetMs: 5000
      }
    ]);
  });

  it("guards and shell-quotes the CLAUDE.md copy between worktree creation and install", () => {
    const plan = buildFleetLocalPlan({
      lanes: [lanes[0]!],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/lane worktrees",
      repoRoot: "/tmp/serai/main checkout",
      baseCommit: "abc123"
    });

    expect(plan.lanes[0]?.setupCommands).toEqual([
      "git worktree add --detach '/tmp/serai/lane worktrees/alpha' abc123",
      "if [ -f '/tmp/serai/main checkout/CLAUDE.md' ]; then cp '/tmp/serai/main checkout/CLAUDE.md' '/tmp/serai/lane worktrees/alpha/CLAUDE.md'; fi",
      "pnpm install --prefer-offline",
      "pnpm --filter '@serai/cli^...' build"
    ]);
  });

  describe("fleet launch envelope size (G136)", () => {
    beforeEach(() => {
      // Envelope assertions must hold even on a host with exhausted swap and low RAM.
      vi.spyOn(fleetSupervisor, "collectFleetSystemResources").mockReturnValue({
        cpuCount: 8,
        totalMemoryBytes: 16 * 1024 ** 3,
        freeMemoryBytes: 0.5 * 1024 ** 3,
        swapPressurePlatform: "linux",
        swapTotalBytes: 2 * 1024 ** 3,
        swapUsedBytes: 2 * 1024 ** 3
      });
    });
    afterEach(() => vi.restoreAllMocks());

    async function launch(extraFlags: Record<string, unknown>): Promise<{ result: unknown; cleanup: () => void }> {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-launch-envelope-"));
      const lanesPath = join(tempDir, "lanes.json");
      writeFileSync(lanesPath, JSON.stringify(lanes), "utf8");
      // A real repo + commit: fleet plan resolves the base ref to a peeled commit id and
      // refuses an unresolvable one, so a fabricated sha cannot reach the envelope shape
      // these cases are actually about.
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
        command: "fleet:launch",
        flags: {
          file: lanesPath,
          projectRoot: repoDir,
          manifest: join(tempDir, "manifest.json"),
          fleetDir: join(tempDir, "worktrees"),
          baseCommit,
          spawnTemplate: "runner --prompt {prompt}",
          profile: "manual",
          maxConcurrent: 1,
          styleContract: "off",
          surface: "codex",
          json: true,
          input: JSON.stringify({ resources: {
            cpuCount: 8,
            totalMemoryBytes: 16 * 1024 ** 3,
            freeMemoryBytes: 12 * 1024 ** 3,
            swapTotalBytes: 0,
            swapUsedBytes: 0,
            loadAverage1m: 0,
            existingCodexProcesses: 0,
            existingFleetLaneProcesses: 0
          } }),
          ...extraFlags
        },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      }));
      return { result, cleanup: () => rmSync(tempDir, { recursive: true, force: true }) };
    }

    it("returns a compact, decision-shaped envelope by default", async () => {
      const { result, cleanup } = await launch({});
      try {
        const launched = result as {
          manifestPath: string;
          laneCount: number;
          spawnedCount: number;
          provisioned: boolean;
          spawned: boolean;
          lanes: Array<{ laneId: string; taskId?: string; status: string }>;
          nextAction: string;
          manifest?: unknown;
          delegation?: unknown;
          plan?: unknown;
          localPlan?: unknown;
        };

        expect(launched.laneCount).toBe(3);
        expect(launched.spawnedCount).toBe(0);
        expect(launched.provisioned).toBe(false);
        expect(launched.spawned).toBe(false);
        expect(launched.lanes.map((lane) => lane.laneId)).toEqual(["alpha", "beta", "gamma"]);
        expect(launched.lanes.every((lane) => Boolean(lane.taskId))).toBe(true);
        expect(launched.nextAction).toContain("hub fleet run --manifest");
        expect(launched.nextAction).toContain(launched.manifestPath);
        // The prompts and spawn commands live in the manifest file, not the envelope.
        expect(launched.manifest).toBeUndefined();
        expect(launched.delegation).toBeUndefined();
        expect(launched.plan).toBeUndefined();
        expect(launched.localPlan).toBeUndefined();
        expect(JSON.stringify(launched)).not.toContain("Serai fleet lane protocol");
      } finally {
        cleanup();
      }
    });

    it("restores the whole plan/manifest/delegation payload behind --full", async () => {
      const { result, cleanup } = await launch({ full: true });
      try {
        const launched = result as {
          manifestPath: string;
          manifest: { lanes: Array<{ prompt: string; spawnCommand: string }> };
          delegation: { items: unknown[] };
          plan: { laneCount: number; resourceBudget: { blocked: boolean; resources: unknown } };
          localPlan: { lanes: unknown[] };
          lanes?: unknown;
        };

        expect(launched.manifest.lanes).toHaveLength(3);
        expect(launched.manifest.lanes[0]?.prompt).toContain("Serai fleet lane protocol");
        expect(launched.delegation.items).toHaveLength(3);
        expect(launched.plan.laneCount).toBe(3);
        expect(launched.plan.resourceBudget).toMatchObject({ blocked: false, resources: {
          totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 12 * 1024 ** 3,
          swapTotalBytes: 0, swapUsedBytes: 0
        } });
        expect(launched.localPlan.lanes).toHaveLength(3);
        // The compact-only keys are not mixed into the full payload.
        expect(launched.lanes).toBeUndefined();
      } finally {
        cleanup();
      }
    });

    it("treats --verbose as the same explicit opt-in as --full", async () => {
      const { result, cleanup } = await launch({ verbose: true });
      try {
        expect((result as { manifest?: unknown }).manifest).toBeDefined();
      } finally {
        cleanup();
      }
    });
  });

  it("threads fleet plan --projectRoot into the guarded CLAUDE.md source", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-project-root-"));
    const projectRoot = join(tempDir, "main checkout");
    const lanesPath = join(tempDir, "lanes.json");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, ["init", "-q"]);
    writeFileSync(join(projectRoot, "fixture.txt"), "base\n", "utf8");
    runGit(projectRoot, ["add", "fixture.txt"]);
    runGit(projectRoot, ["commit", "-qm", "test fixture base"]);
    const baseCommit = runGit(projectRoot, ["rev-parse", "HEAD"]);
    writeFileSync(lanesPath, JSON.stringify([lanes[0]]), "utf8");
    try {
      const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
        command: "fleet:plan",
        flags: {
          file: lanesPath,
          manifest: join(tempDir, "manifest.json"),
          fleetDir: join(tempDir, "lane worktrees"),
          projectRoot,
          baseCommit,
          surface: "codex"
        },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "plan"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      })) as { localPlan: { lanes: Array<{ setupCommands: string[] }> } };

      expect(result.localPlan.lanes[0]?.setupCommands[1]).toBe(
        `if [ -f '${projectRoot}/CLAUDE.md' ]; then cp '${projectRoot}/CLAUDE.md' '${join(tempDir, "lane worktrees", "alpha")}/CLAUDE.md'; fi`
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["fleet:plan", "fleet:launch"])(
    "%s fails closed when an explicitly requested base cannot be resolved",
    async (command) => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-explicit-base-"));
      const { repoDir } = createGitFixture(tempDir);
      const lanesPath = join(repoDir, "lanes.json");
      writeFileSync(lanesPath, JSON.stringify([lanes[0]]), "utf8");
      try {
        await expect(withoutAmbientFleetSession(() => handleDelegationCommand({
          command,
          flags: {
            file: lanesPath,
            manifest: join(repoDir, "manifest.json"),
            fleetDir: join(repoDir, "worktrees"),
            projectRoot: repoDir,
            baseCommit: "missing-explicit-base",
            profile: "manual",
            styleContract: "off",
            surface: "codex"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", command === "fleet:plan" ? "plan" : "launch"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        }))).rejects.toThrow(/could not resolve base commit missing-explicit-base/);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  );


  // G138: closeoutMode was derived from the presence of a sessionId in total silence, so a
  // forgotten --session produced a fleet whose lanes can never close out session-scoped.
  describe("sessionless closeout warning (G138)", () => {
    it("stays silent when the plan IS bound to a session", () => {
      expect(fleetSessionBindingWarnings({ sessionId: "sess_bound", env: {} })).toEqual([]);
      expect(fleetSessionBindingWarnings({
        sessionId: "sess_bound",
        env: { CLAUDE_CODE_SESSION_ID: "sess_host" }
      })).toEqual([]);
    });

    it("treats a blank sessionId as unbound", () => {
      expect(fleetSessionBindingWarnings({ sessionId: "   ", env: {} })).toHaveLength(1);
      expect(fleetSessionBindingWarnings({ sessionId: undefined, env: {} })).toHaveLength(1);
    });

    it("names the sessionless closeout consequence when no session exists anywhere", () => {
      const [warning, ...rest] = fleetSessionBindingWarnings({ env: {} });
      expect(rest).toEqual([]);
      expect(warning).toContain("closeoutMode=sessionless");
      // G086 forces every lane sessionless regardless, so the warning must not
      // blame lane closeout on the missing binding or imply --session changes it.
      expect(warning).toContain("lanes always close out sessionless");
      expect(warning).not.toContain("pass --session");
    });

    it.each([
      ["CLAUDE_CODE_SESSION_ID", "sess_claude"],
      ["CODEX_THREAD_ID", "sess_codex_thread"],
      ["CODEX_SESSION_ID", "sess_codex"]
    ])("points at the live host session in %s", (envVar, sessionId) => {
      const [warning] = fleetSessionBindingWarnings({ env: { [envVar]: sessionId } });
      expect(warning).toContain(`Session ${sessionId} is active but this plan is not bound to it`);
      expect(warning).toContain(`--session ${sessionId}`);
      // Naming the binding is fine; selling it as the lane-closeout fix is not, and the
      // repo-root constraint it imposes must travel with the suggestion.
      expect(warning).toContain("manifest attribution only");
      expect(warning).toContain("inside the manifest repo root");
    });

    it("prefers CLAUDE_CODE_SESSION_ID over the codex vars, matching session-start", () => {
      expect(detectHostSessionId({
        CLAUDE_CODE_SESSION_ID: "sess_claude",
        CODEX_THREAD_ID: "sess_thread",
        CODEX_SESSION_ID: "sess_codex"
      })).toBe("sess_claude");
      expect(detectHostSessionId({ CODEX_THREAD_ID: "sess_thread", CODEX_SESSION_ID: "sess_codex" })).toBe("sess_thread");
      expect(detectHostSessionId({})).toBeUndefined();
    });

    it("surfaces the warning in fleet plan output AND in the manifest's plan warnings", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-session-warning-"));
      const lanesPath = join(tempDir, "lanes.json");
      writeFileSync(lanesPath, JSON.stringify([lanes[0]]), "utf8");
      try {
        const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
          command: "fleet:plan",
          flags: {
            file: lanesPath,
            manifest: join(tempDir, "manifest.json"),
            fleetDir: join(tempDir, "worktrees"),
            baseCommit: "HEAD",
            surface: "codex"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "plan"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })) as { warnings: string[]; manifest: { closeoutMode: string; plan: { warnings: string[] } } };

        expect(result.manifest.closeoutMode).toBe("sessionless");
        expect(result.warnings.some((warning) => warning.includes("closeoutMode=sessionless"))).toBe(true);
        expect(result.manifest.plan.warnings.some((warning) => warning.includes("closeoutMode=sessionless"))).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("emits no such warning when fleet plan IS bound via --session", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-session-bound-"));
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const lanesPath = join(repoDir, "lanes.json");
      writeFileSync(lanesPath, JSON.stringify([lanes[0]]), "utf8");
      try {
        const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
          command: "fleet:plan",
          flags: {
            file: lanesPath,
            manifest: join(repoDir, "manifest.json"),
            fleetDir: join(repoDir, "worktrees"),
            // A sessionful manifest requires lane worktrees inside the manifest repo root.
            projectRoot: repoDir,
            baseCommit,
            surface: "codex",
            session: "sess_bound"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "plan"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })) as { warnings: string[]; manifest: { closeoutMode: string } };

        expect(result.manifest.closeoutMode).toBe("sessionful");
        expect(result.warnings.some((warning) => warning.includes("closeoutMode=sessionless"))).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  // G200: fleet plan now preflights the repo-relative paths a lane brief names against the
  // tree the lane worktrees are cut from, so a brief cannot dispatch a lane at a missing file.
  describe("lane brief path preflight (G200)", () => {
    it("recognizes only files physically owned by the bound repository", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-repo-path-"));
      const nestedRepo = join(tempDir, "nested-repo");
      const nestedConfig = join(nestedRepo, "config", "runtime.config");
      const outerConfig = join(tempDir, "runtime.config");
      try {
        mkdirSync(dirname(nestedConfig), { recursive: true });
        writeFileSync(nestedConfig, "nested\n", "utf8");
        writeFileSync(outerConfig, "outer\n", "utf8");

        expect(fleetRepoOwnsPath(nestedRepo, nestedConfig)).toBe(true);
        expect(fleetRepoOwnsPath(nestedRepo, outerConfig)).toBe(false);
        expect(fleetRepoOwnsPath(nestedRepo, join(nestedRepo, "missing.config"))).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("reports a path outside the repo root as missing rather than probing it", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-preflight-root-"));
      try {
        mkdirSync(join(tempDir, "packages", "core", "src"), { recursive: true });
        writeFileSync(join(tempDir, "packages", "core", "src", "here.ts"), "export {};\n", "utf8");
        const exists = createRepoPathExists(tempDir);

        expect(exists("packages/core/src/here.ts")).toBe(true);
        expect(exists("packages/core/src")).toBe(true);
        expect(exists("packages/core/src/gone.ts")).toBe(false);
        // Absolute and escaping paths never reach the filesystem probe.
        expect(exists("/etc/passwd")).toBe(false);
        expect(exists("../../etc/passwd")).toBe(false);
        expect(exists("")).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("warns in fleet plan output when a lane brief names a file that is not in the tree", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-preflight-plan-"));
      const { repoDir } = createGitFixture(tempDir);
      const lanesPath = join(repoDir, "lanes.json");
      mkdirSync(join(repoDir, "packages", "core", "src"), { recursive: true });
      writeFileSync(join(repoDir, "packages", "core", "src", "host-integration.ts"), "export {};\n", "utf8");
      runGit(repoDir, ["add", "packages/core/src/host-integration.ts"]);
      runGit(repoDir, ["commit", "-qm", "add host integration"]);
      const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);
      writeFileSync(lanesPath, JSON.stringify([{
        content: "Rework the hint-feedback logic in packages/core/src/skill-hint-feedback.ts alongside packages/core/src/host-integration.ts.",
        laneRole: "executor",
        laneClaims: ["packages/core/src/host-integration.ts"],
        metadata: { laneId: "alpha" }
      }]), "utf8");
      try {
        const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
          command: "fleet:plan",
          flags: {
            file: lanesPath,
            manifest: join(tempDir, "manifest.json"),
            fleetDir: join(tempDir, "worktrees"),
            projectRoot: repoDir,
            baseCommit,
            surface: "codex"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "plan"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })) as { warnings: string[]; lanes: Array<{ warnings: string[] }> };

        const joined = result.warnings.join(" ");
        expect(joined).toContain("packages/core/src/skill-hint-feedback.ts, which does not exist in the base tree");
        expect(joined).toContain("nearest existing path: packages/core/src");
        // The path that DOES exist must not be reported.
        expect(joined).not.toContain("packages/core/src/host-integration.ts, which does not exist");
        expect(result.lanes[0]!.warnings.some((warning) => warning.includes("skill-hint-feedback.ts"))).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("stays silent when every path a lane brief names exists", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-preflight-clean-"));
      const { repoDir } = createGitFixture(tempDir);
      const lanesPath = join(repoDir, "lanes.json");
      mkdirSync(join(repoDir, "packages", "core", "src"), { recursive: true });
      writeFileSync(join(repoDir, "packages", "core", "src", "host-integration.ts"), "export {};\n", "utf8");
      runGit(repoDir, ["add", "packages/core/src/host-integration.ts"]);
      runGit(repoDir, ["commit", "-qm", "add host integration"]);
      const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);
      writeFileSync(lanesPath, JSON.stringify([{
        content: "Rework packages/core/src/host-integration.ts.",
        laneRole: "executor",
        laneClaims: ["packages/core/src/**"],
        metadata: { laneId: "alpha" }
      }]), "utf8");
      try {
        const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
          command: "fleet:plan",
          flags: {
            file: lanesPath,
            manifest: join(tempDir, "manifest.json"),
            fleetDir: join(tempDir, "worktrees"),
            projectRoot: repoDir,
            baseCommit,
            surface: "codex"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "plan"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })) as { warnings: string[] };

        expect(result.warnings.join(" ")).not.toContain("does not exist in the base tree");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("warns when a path exists at HEAD but not at the requested base commit", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-preflight-base-"));
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const lanesPath = join(repoDir, "lanes.json");
      mkdirSync(join(repoDir, "packages", "core", "src"), { recursive: true });
      writeFileSync(join(repoDir, "packages", "core", "src", "head-only.ts"), "export {};\n", "utf8");
      runGit(repoDir, ["add", "packages/core/src/head-only.ts"]);
      runGit(repoDir, ["commit", "-qm", "add head-only path"]);
      writeFileSync(lanesPath, JSON.stringify([{
        content: "Revise packages/core/src/head-only.ts.",
        laneRole: "executor",
        laneClaims: ["packages/core/src/**"],
        metadata: { laneId: "alpha" }
      }]), "utf8");
      try {
        const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
          command: "fleet:plan",
          flags: {
            file: lanesPath,
            manifest: join(tempDir, "manifest.json"),
            fleetDir: join(tempDir, "worktrees"),
            projectRoot: repoDir,
            baseCommit: "HEAD~1",
            surface: "codex"
          },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          argv: ["node", "hub", "fleet", "plan"],
          flushRuntimeStore: async () => {},
          refreshRuntimeStoreForPoll: async () => {}
        })) as { warnings: string[]; localPlan: { baseCommit: string } };

        expect(result.localPlan.baseCommit).toBe(baseCommit);
        expect(result.warnings.join(" ")).toContain(
          "packages/core/src/head-only.ts, which does not exist in the base tree"
        );
        expect(result.warnings.join(" ")).toContain("confirm the lane is meant to create it");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  it.each(["../../escape", "/tmp/absolute-lane", "lane/child", ".."])(
    "rejects unsafe lane ids before deriving worktree paths (%s)",
    (laneId) => {
      expect(() => buildFleetLocalPlan({
        lanes: [{ ...lanes[0]!, metadata: { laneId } }],
        manifestPath: "/tmp/serai/manifest.json",
        fleetDir: "/tmp/serai/worktrees",
        baseCommit: "abc123"
      })).toThrow(/unsafe fleet lane id/);
    }
  );

  it("injects a task-bound, surface-complete closeout contract into delegated lane prompts", () => {
    const plan = buildFleetLocalPlan({
      lanes: [{
        instructions: "implement lane alpha",
        assignedSurface: "codex",
        laneClaims: ["apps/cli/src/fleet-*.ts"],
        laneRole: "executor",
        metadata: { laneId: "alpha" }
      }],
      delegatedTasks: [{ task: { id: "task_alpha", assignedSurface: "codex" } }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --prompt {prompt}"
    });

    const prompt = plan.lanes[0]!.prompt;
    expect(prompt).toContain("FIRST ACTION: `hub task note --taskId task_alpha --surface codex --content \"checked in\" --json`");
    expect(prompt).toContain("`hub task-claim --taskId task_alpha --surface codex --json`");
    expect(prompt).toContain("read the returned token from `.value.task.claimToken`");
    expect(prompt).toContain("`hub task-complete --taskId task_alpha --surface codex --claimToken <claimToken>");
    expect(prompt).toContain('"touchedFiles":["apps/cli/src/example.ts"]');
    expect(prompt).toContain('"scope":"apps/cli/src/example.ts"');
    expect(prompt).toContain("## Lane mission\n\nimplement lane alpha");
    expect(prompt).toContain("## Lane claim (enforced)");
    expect(prompt).toContain("Only the task creator can widen these claims");
    expect(prompt).toContain("You own: apps/cli/src/fleet-*.ts. Stay inside this lane");
    expect(plan.lanes[0]!.spawnCommand).toContain("FIRST ACTION");
    // A source-only claim is committable with a plain `git add`; no force-add noise.
    expect(prompt).not.toContain("git add -f");
    // G064: the conductor can reap the lane the moment the task turns terminal, so the
    // protocol must state the ordering — report first, task-complete last.
    expect(prompt).toContain("ORDERING: print your final report BEFORE task-complete");
    expect(prompt).toContain("hub hook-stop");
    expect(prompt.indexOf("ORDERING:")).toBeGreaterThan(prompt.indexOf("hub task-complete --taskId task_alpha"));
  });

  it("renders the delegated task's stored claims when they differ from the lane draft", () => {
    const plan = buildFleetLocalPlan({
      lanes: [{ instructions: "Edit apps/cli/src/index.ts", laneClaims: ["apps/cli/src/old.ts"], metadata: { laneId: "alpha" } }],
      delegatedTasks: [{ task: { id: "task_alpha", laneClaims: ["apps/cli/src/index.ts"] } }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --prompt {prompt}"
    });
    expect(plan.lanes[0]!.prompt).toContain("You own: apps/cli/src/index.ts.");
    expect(plan.lanes[0]!.prompt).not.toContain("You own: apps/cli/src/old.ts.");
  });

  describe("host env-file threading (G070)", () => {
    it("prefers an explicitly declared SERAI_HOST_ENV_FILE over the checkout default", () => {
      expect(resolveFleetHostEnvFile("/opt/serai", { SERAI_HOST_ENV_FILE: "/etc/serai/host.env" }))
        .toBe("/etc/serai/host.env");
    });

    it("falls back to the main checkout's .env only when it exists", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-host-env-"));
      try {
        expect(resolveFleetHostEnvFile(tempDir, {})).toBeUndefined();
        writeFileSync(join(tempDir, ".env"), "SUPABASE_PROJECT_REF=fake\n", "utf8");
        expect(resolveFleetHostEnvFile(tempDir, {})).toBe(join(tempDir, ".env"));
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("never invents a path without a repo root", () => {
      expect(resolveFleetHostEnvFile(undefined, {})).toBeUndefined();
      expect(resolveFleetHostEnvFile(undefined, { SERAI_HOST_ENV_FILE: "   " })).toBeUndefined();
    });

    // INJ-2 (2026-08-07 security audit): lanes run permission-skipped, and SEC-06 already keeps
    // SUPABASE_ACCESS_TOKEN and friends out of their env. Naming the main checkout's `.env` in the
    // prompt and exporting it as SERAI_HOST_ENV_FILE handed those same credentials straight back.
    // The lane now learns only the hub-held route; the path never leaves the supervisor.
    it("never names or exports the host env file; points read-only DB checks at the hub-held route", () => {
      // No shell-special characters, so a raw path in the prompt would show up verbatim.
      const tempDir = mkdtempSync(join(tmpdir(), "serai-host-env-plan-"));
      try {
        writeFileSync(join(tempDir, ".env"), "SUPABASE_PROJECT_REF=fake\n", "utf8");
        const envFile = join(tempDir, ".env");
        const plan = buildFleetLocalPlan({
          styleContractMode: "off",
          lanes: [{
            instructions: "check the live schema",
            assignedSurface: "codex",
            laneClaims: ["docs/DB_PLAN.md"],
            laneRole: "executor",
            metadata: { laneId: "alpha" }
          }],
          delegatedTasks: [{ task: { id: "task_alpha", assignedSurface: "codex" } }],
          manifestPath: join(tempDir, "manifest.json"),
          fleetDir: join(tempDir, "worktrees"),
          baseCommit: "abc123",
          repoRoot: tempDir,
          spawnTemplate: "runner --prompt {prompt}"
        });
        const prompt = plan.lanes[0]!.prompt;

        expect(prompt).not.toContain(tempDir);
        expect(prompt).not.toContain("--env-file=");
        expect(prompt).not.toContain("SERAI_HOST_ENV_FILE");
        expect(prompt).not.toContain("scripts/db-q.mjs");
        const route = prompt.match(/`(hub invoke-host-command --input '[^']+' --json)`/)?.[1];
        expect(route).toBeDefined();
        const request = JSON.parse(route!.match(/--input '([^']+)'/)![1]!) as {
          version: number;
          command: string;
          argv: string[];
          credentialRefs: Record<string, { kind: string; name?: string }>;
        };
        // Refs name host env VARIABLES the hub resolves in its own process, never values or files.
        expect(request).toMatchObject({ version: 0, command: "db-q", argv: ["select 1"] });
        expect(Object.values(request.credentialRefs).map((ref) => ref.kind)).toEqual(["host-env", "host-env"]);
        // Review F7: the route is off on most hosts and approval-gated; the brief must say so and
        // name the fallback, or lanes retry a dead route and write attempt receipts.
        expect(prompt).toMatch(/off on most hosts/);
        expect(prompt).toMatch(/host_command_runtime_unavailable or waits on approval, put the query you need in your final report instead of retrying/);

        const manifest = buildFleetManifest({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          plan: buildFleetPlan({
            lanes: [{ instructions: "check the live schema", laneClaims: ["docs/DB_PLAN.md"] }],
            profile: "manual"
          }),
          lanes: [{ instructions: "check the live schema", laneClaims: ["docs/DB_PLAN.md"], metadata: { laneId: "alpha" } }],
          manifestPath: join(tempDir, "manifest.json"),
          repoRoot: tempDir,
          localPlan: plan
        });

        expect(manifest.lanes[0]?.env).not.toHaveProperty("SERAI_HOST_ENV_FILE");
        expect(Object.values(manifest.lanes[0]?.env ?? {})).not.toContain(envFile);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("keeps SERAI_HOST_ENV_FILE out of a lane's spawn env on every path", () => {
      const inherited = buildFleetLaneSpawnEnv(
        {},
        { PATH: "/usr/bin:/bin", SERAI_HOST_ENV_FILE: "/opt/serai/.env" },
        compatibilityFleetLaneEnvironmentManifest("custom-provider"),
        "/tmp/serai/worktrees/lane-a"
      );
      expect(inherited).not.toHaveProperty("SERAI_HOST_ENV_FILE");
      expect(inherited.PATH).toBe("/usr/bin:/bin");

      const allowlisted = buildFleetLaneSpawnEnv(
        {},
        { PATH: "/usr/bin:/bin", SERAI_HOST_ENV_FILE: "/opt/serai/.env" },
        CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
        "/tmp/serai/worktrees/lane-a"
      );
      expect(allowlisted).not.toHaveProperty("SERAI_HOST_ENV_FILE");

      // A manifest written before INJ-2 still carries the pointer in its lane env. It is withheld
      // at spawn, and the rest of that lane env still arrives, so old fleets stay respawnable.
      const stale = buildFleetLaneSpawnEnv(
        { SERAI_WORKSPACE_ID: "ws_demo", SERAI_HOST_ENV_FILE: "/opt/serai/.env" },
        { PATH: "/usr/bin:/bin" },
        CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
        "/tmp/serai/worktrees/lane-a"
      );
      expect(stale).not.toHaveProperty("SERAI_HOST_ENV_FILE");
      expect(stale.SERAI_WORKSPACE_ID).toBe("ws_demo");
      expect(FLEET_LANE_WITHHELD_ENV_VARS).toContain("SERAI_HOST_ENV_FILE");
    });

    it("omits the env-file line entirely when no env file can be resolved", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-host-env-absent-"));
      try {
        const plan = buildFleetLocalPlan({
          styleContractMode: "off",
          lanes: [{
            instructions: "no env available",
            assignedSurface: "codex",
            laneClaims: ["docs/DB_PLAN.md"],
            laneRole: "executor",
            metadata: { laneId: "alpha" }
          }],
          delegatedTasks: [{ task: { id: "task_alpha", assignedSurface: "codex" } }],
          manifestPath: join(tempDir, "manifest.json"),
          fleetDir: join(tempDir, "worktrees"),
          baseCommit: "abc123",
          repoRoot: tempDir,
          spawnTemplate: "runner --prompt {prompt}"
        });

        expect(plan.lanes[0]!.prompt).not.toContain("SERAI_HOST_ENV_FILE");
        expect(plan.lanes[0]!.prompt).not.toContain("--env-file=");
        // No DB credentials on this host, so no hub-held DB route to advertise either.
        expect(plan.lanes[0]!.prompt).not.toContain("hub invoke-host-command");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("gitignored lane-claim force-add guidance (G055)", () => {
    it.each([
      ["reports/lane-a/REPORT.md", "reports/lane-a/REPORT.md"],
      ["./reports/lane-a/REPORT.md", "reports/lane-a/REPORT.md"],
      ["fleets/wave-2/notes/lane-a.md", "fleets/wave-2/notes/lane-a.md"]
    ])("accepts the literal deliverable %s", (claim, normalized) => {
      expect(fleetLaneForceAddPaths([claim])).toEqual([normalized]);
    });

    it.each([
      "reports/**",
      "reports/",
      "fleets/**",
      "reports/../.env",
      "reports/.env",
      "reports/.serai/cache/receipts.jsonl",
      "reports/operator-token.txt",
      "/fleets/wave-2/notes/lane-a.md",
      "apps/cli/src/fleet-supervisor.ts",
      "docs/ARCHITECTURE.md",
      "packages/core/test/reports-index.test.ts",
      "   "
    ])("never emits force-add guidance for %s", (claim) => {
      expect(fleetLaneForceAddPaths([claim])).toEqual([]);
    });

    it("names every distinct literal deliverable and tolerates an absent claim list", () => {
      expect(fleetLaneForceAddPaths([
        "reports/a.md",
        "fleets/wave/notes/b.md",
        "./reports/a.md",
        "reports/**"
      ])).toEqual(["reports/a.md", "fleets/wave/notes/b.md"]);
      expect(fleetLaneForceAddPaths(undefined)).toEqual([]);
      expect(fleetLaneForceAddPaths([])).toEqual([]);
    });

    it("names a separately quoted `git add -f` command for every ignored deliverable", () => {
      const plan = buildFleetLocalPlan({
        lanes: [{
          instructions: "write the lane deliverable",
          assignedSurface: "codex",
          laneClaims: [
            "reports/fix wave/review's lane.md",
            "fleets/fix wave/lane two.md",
            "apps/cli/src/handlers/delegation.ts"
          ],
          laneRole: "executor",
          metadata: { laneId: "alpha" }
        }],
        delegatedTasks: [{ task: { id: "task_alpha", assignedSurface: "codex" } }],
        manifestPath: "/tmp/serai/manifest.json",
        fleetDir: "/tmp/serai/worktrees",
        baseCommit: "abc123",
        spawnTemplate: "runner --prompt {prompt}"
      });

      const prompt = plan.lanes[0]!.prompt;
      expect(prompt).toContain("git add -f -- 'reports/fix wave/review'\"'\"'s lane.md'");
      expect(prompt).toContain("git add -f -- 'fleets/fix wave/lane two.md'");
      expect(prompt.match(/git add -f --/g)).toHaveLength(2);
      expect(prompt).not.toMatch(/git add -f --[^\n]*apps\/cli\/src\/handlers\/delegation\.ts/);
      // The guidance never displaces the closeout contract it precedes.
      expect(prompt.indexOf("git add -f")).toBeLessThan(prompt.indexOf("## Lane mission"));
    });
  });

  it("derives codex spawn settings from fleet presets and carries max and ultra", () => {
    const plan = buildFleetLocalPlan({
      styleContractMode: "off",
      lanes: [
        { instructions: "implement", laneClaims: ["src/a.ts"], laneRole: "executor" },
        { instructions: "plan", laneClaims: [], laneRole: "planner" },
        {
          instructions: "coordinate nested work",
          laneClaims: ["src/b.ts"],
          laneRole: "executor",
          // Deliberately NOT the default model: this lane proves an explicit per-lane
          // model survives preset resolution instead of being replaced by the default.
          providerAdapter: "codex/gpt-test-passthrough/ultra"
        }
      ],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --model {model} --tier {tier} --prompt {prompt}"
    });

    expect(plan.lanes.map(({ providerAdapter, model, tier, spawnCommand }) => ({
      providerAdapter,
      model,
      tier,
      spawnCommand
    }))).toEqual([
      {
        providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`,
        model: DEFAULT_CODEX_FLEET_MODEL,
        tier: "high",
        spawnCommand: `runner --model ${DEFAULT_CODEX_FLEET_MODEL} --tier high --prompt implement`
      },
      {
        providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`,
        model: DEFAULT_CODEX_FLEET_MODEL,
        tier: "max",
        spawnCommand: `runner --model ${DEFAULT_CODEX_FLEET_MODEL} --tier max --prompt plan`
      },
      {
        providerAdapter: "codex/gpt-test-passthrough/ultra",
        model: "gpt-test-passthrough",
        tier: "ultra",
        spawnCommand: "runner --model gpt-test-passthrough --tier ultra --prompt 'coordinate nested work'"
      }
    ]);
  });

  // The resolved tier is what the default template renders as `model_reasoning_effort`, so it is
  // checked wherever it came from. Before the arm was reachable all of these resolved silently.
  describe("resolved lane tier validation", () => {
    const codexLane = (overrides: Record<string, unknown> = {}) => ({
      instructions: "tier under test",
      laneClaims: [],
      laneRole: "executor" as const,
      metadata: { laneId: "tier-lane" },
      ...overrides
    });
    const invalidCodexTier =
      /^Codex fleet lane tier-lane tier "bogus" is invalid; accepted values: low, medium, high, xhigh, max, ultra\.$/;

    it.each([
      ["a lane tier", { tier: "bogus" }, {}],
      ["a lane provider adapter", { providerAdapter: "codex/gpt-test/bogus" }, {}],
      ["a run-level tier that was not validated as an option", {}, { tier: "bogus" }],
      // A lane's own tier outranks the run-level option, so a validated option proves nothing
      // about the tier that is actually rendered.
      ["a lane tier beside a validated run-level tier", { tier: "bogus" }, { tier: "high", validateRunTier: true }]
    ])("rejects a Codex tier outside the enum that came from %s", (_label, lane, defaults) => {
      expect(() => resolveFleetLaneSpawnTarget(codexLane(lane), defaults)).toThrow(invalidCodexTier);
    });

    it("still rejects an invalid run-level option through the run-tier branch", () => {
      expect(() => resolveFleetLaneSpawnTarget(codexLane(), { tier: "bogus", validateRunTier: true }))
        .toThrow(invalidCodexTier);
    });

    it.each([...CODEX_FLEET_REASONING_EFFORTS])("accepts the Codex tier %s from every source", (effort) => {
      expect(resolveFleetLaneSpawnTarget(codexLane({ tier: effort })).tier).toBe(effort);
      expect(resolveFleetLaneSpawnTarget(codexLane({ tier: `  ${effort}  ` })).tier).toBe(effort);
      expect(resolveFleetLaneSpawnTarget(codexLane(), { tier: effort }).tier).toBe(effort);
      expect(resolveFleetLaneSpawnTarget(codexLane(), { tier: effort, validateRunTier: true }).tier).toBe(effort);
      expect(resolveFleetLaneSpawnTarget(codexLane({ providerAdapter: `codex/gpt-test/${effort}` })).tier).toBe(effort);
    });

    // The arm is reachable now, so it must not refuse what the hub itself hands out: every role
    // and category preset has to resolve to a tier the adapter accepts.
    it("accepts the tier of every role and category preset", () => {
      for (const laneRole of FLEET_LANE_ROLES) {
        for (const fleetCategory of [undefined, ...FLEET_LANE_CATEGORIES]) {
          const target = resolveFleetLaneSpawnTarget({
            instructions: "preset tier",
            laneClaims: [],
            laneRole,
            fleetCategory,
            metadata: { laneId: "preset-lane" }
          });
          expect(CODEX_FLEET_REASONING_EFFORTS, `${laneRole}/${fleetCategory ?? "no category"}`).toContain(target.tier);
        }
      }
    });

    it("falls back past a blank lane tier instead of rejecting it", () => {
      expect(resolveFleetLaneSpawnTarget(codexLane({ tier: "   " }), { tier: "low" }).tier).toBe("low");
    });

    it("lets an operator spawn template own the Codex tier vocabulary", () => {
      expect(resolveFleetLaneSpawnTarget(codexLane({ tier: "vendor-specific" }), { customSpawnTemplate: true }))
        .toMatchObject({ providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/vendor-specific`, tier: "vendor-specific" });
      expect(resolveFleetLaneSpawnTarget(codexLane(), { tier: "vendor-specific", customSpawnTemplate: true }).tier)
        .toBe("vendor-specific");
    });

    it("keeps checking a Claude lane tier even under an operator spawn template", () => {
      expect(() => resolveFleetLaneSpawnTarget(
        codexLane({ providerAdapter: "claude/sonnet/default", tier: "high" }),
        { customSpawnTemplate: true }
      )).toThrow(/^Claude fleet lane tier-lane tier "high" is invalid; accepted values: default\.$/);
      expect(resolveFleetLaneSpawnTarget(codexLane({ providerAdapter: "claude/sonnet/default" })).tier).toBe("default");
    });

    it("checks a lane tier for a provider with no registered adapter unless a template owns it", () => {
      const lane = codexLane({ providerAdapter: "vendor/model-x/high", tier: "bogus" });
      expect(() => resolveFleetLaneSpawnTarget(lane)).toThrow(
        /^fleet lane tier-lane run-level reasoning "bogus" is invalid for custom provider "vendor"; accepted values: low, medium, high, xhigh, max, ultra\.$/
      );
      expect(resolveFleetLaneSpawnTarget(lane, { customSpawnTemplate: true }))
        .toMatchObject({ providerAdapter: "vendor/model-x/bogus", tier: "bogus" });
      // The adapter string's own effort is the vendor's vocabulary and is not second-guessed.
      expect(resolveFleetLaneSpawnTarget(codexLane({ providerAdapter: "vendor/model-x/turbo" })).tier).toBe("turbo");
    });
  });

  it("renders Claude and mixed fleets through registered per-lane adapters", () => {
    const plan = buildFleetLocalPlan({
      styleContractMode: "off",
      lanes: [
        {
          instructions: "review with Claude",
          laneClaims: [],
          laneRole: "qa",
          providerAdapter: "claude/sonnet/default",
          metadata: { laneId: "claude-qa" }
        },
        {
          instructions: "implement with Codex",
          laneClaims: ["src/a.ts"],
          laneRole: "executor",
          metadata: { laneId: "codex-executor" }
        }
      ],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123"
    });

    expect(plan.spawnTemplate).toBe(DEFAULT_FLEET_SPAWN_TEMPLATE);
    expect(plan.lanes[0]).toMatchObject({
      laneId: "claude-qa",
      assignedSurface: "claude-code",
      providerAdapter: "claude/sonnet/default",
      model: "sonnet",
      tier: "default",
      spawnTemplate: DEFAULT_CLAUDE_SPAWN_TEMPLATE,
      spawnCommand: "claude -p 'review with Claude' --strict-mcp-config --mcp-config '{\"mcpServers\":{}}' --setting-sources user,project,local --dangerously-skip-permissions --model sonnet --output-format stream-json --verbose --include-hook-events"
    });
    expect(plan.lanes[1]).not.toHaveProperty("spawnTemplate");
    expect(plan.lanes[1]).not.toHaveProperty("assignedSurface");
    expect(plan.lanes[1]?.spawnCommand).toBe(
      `codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C /tmp/serai/worktrees/codex-executor -m ${DEFAULT_CODEX_FLEET_MODEL} -c model_reasoning_effort="high" -c mcp_servers={} 'implement with Codex'`
    );
  });

  it("delegates a custom-template Claude lane on the adapter-derived claude-code surface", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-claude-custom-"));
    const lanesPath = join(tempDir, "lanes.json");
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(lanesPath, JSON.stringify([{
      instructions: "review with Claude through a custom runner",
      laneClaims: [],
      laneRole: "qa",
      providerAdapter: "claude/sonnet/default",
      metadata: { laneId: "claude-custom" }
    }]), "utf8");

    try {
      const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
        command: "fleet:launch",
        flags: {
          file: lanesPath,
          manifest: manifestPath,
          fleetDir: join(tempDir, "worktrees"),
          baseCommit: "HEAD",
          spawnTemplate: "runner --model {model} --tier {tier} --prompt {prompt}",
          profile: "manual",
          maxConcurrent: 1,
          styleContract: "off",
          full: true,
          input: JSON.stringify({
            cpuCount: 8,
            totalMemoryBytes: 16 * 1024 ** 3,
            freeMemoryBytes: 8 * 1024 ** 3,
            loadAverage1m: 0,
            existingCodexProcesses: 0,
            existingFleetLaneProcesses: 0,
            providerMaxConcurrent: 8
          }),
          surface: "codex"
        },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      })) as {
        localPlan: { lanes: Array<{ assignedSurface?: string }> };
        delegation: { items: Array<{ task: { assignedSurface?: string } }> };
      };

      expect(result.localPlan.lanes[0]?.assignedSurface).toBe("claude-code");
      expect(result.delegation.items[0]?.task.assignedSurface).toBe("claude-code");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("renders the Claude adapter spawn command into the launched manifest without a custom template", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-claude-launch-"));
    const lanesPath = join(tempDir, "lanes.json");
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(lanesPath, JSON.stringify([{
      instructions: "read-only smoke through the Claude adapter",
      laneClaims: [],
      laneRole: "qa",
      providerAdapter: "claude/opus/default",
      metadata: { laneId: "claude-launch" }
    }]), "utf8");

    try {
      const result = await withoutAmbientFleetSession(() => handleDelegationCommand({
        command: "fleet:launch",
        flags: {
          file: lanesPath,
          manifest: manifestPath,
          fleetDir: join(tempDir, "worktrees"),
          baseCommit: "HEAD",
          profile: "manual",
          maxConcurrent: 1,
          styleContract: "off",
          full: true,
          input: JSON.stringify({
            cpuCount: 8,
            totalMemoryBytes: 16 * 1024 ** 3,
            freeMemoryBytes: 8 * 1024 ** 3,
            loadAverage1m: 0,
            existingCodexProcesses: 0,
            existingFleetLaneProcesses: 0,
            providerMaxConcurrent: 8
          }),
          surface: "codex"
        },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      })) as {
        localPlan: { lanes: Array<{ spawnCommand: string; spawnTemplate?: string }> };
        manifest: { lanes: Array<{ spawnCommand: string; assignedSurface?: string; providerAdapter?: string; model?: string; tier?: string }> };
      };

      const manifestLane = result.manifest.lanes[0]!;
      expect(manifestLane.providerAdapter).toBe("claude/opus/default");
      expect(manifestLane.assignedSurface).toBe("claude-code");
      expect(manifestLane.spawnCommand).toMatch(/^claude -p /);
      expect(manifestLane.spawnCommand).toContain("--model opus");
      expect(manifestLane.spawnCommand).not.toContain("codex exec");
      expect(result.localPlan.lanes[0]?.spawnTemplate).toContain("claude -p {prompt}");
      expect(result.localPlan.lanes[0]?.spawnCommand).toMatch(/^claude -p /);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects CLI Codex --reasoning outside the historical enum with a custom spawn template", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-codex-reasoning-"));
    const lanesPath = join(tempDir, "lanes.json");
    writeFileSync(lanesPath, JSON.stringify([{
      instructions: "implement with Codex",
      laneClaims: ["src/a.ts"],
      laneRole: "executor",
      providerAdapter: "codex/gpt-5.6-sol/high",
      metadata: { laneId: "codex-custom" }
    }]), "utf8");

    try {
      const launched = handleDelegationCommand({
        command: "fleet:launch",
        flags: {
          file: lanesPath,
          manifest: join(tempDir, "manifest.json"),
          fleetDir: join(tempDir, "worktrees"),
          baseCommit: "HEAD",
          spawnTemplate: "runner --model {model} --tier {tier} --prompt {prompt}",
          reasoning: "bogus",
          profile: "manual",
          maxConcurrent: 1,
          input: JSON.stringify({
            cpuCount: 8,
            totalMemoryBytes: 16 * 1024 ** 3,
            freeMemoryBytes: 8 * 1024 ** 3,
            loadAverage1m: 0,
            existingCodexProcesses: 0,
            existingFleetLaneProcesses: 0,
            providerMaxConcurrent: 8
          }),
          surface: "codex"
        },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      });

      await expect(launched).rejects.toBeInstanceOf(Errors.CLIError);
      await expect(launched).rejects.toThrow(
        /Codex fleet lane codex-custom tier "bogus" is invalid; accepted values: low, medium, high, xhigh, max, ultra/
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("re-renders a Claude manifest lane with its own template, surface, and environment", () => {
    const claudeLane = {
      instructions: "review with Claude",
      laneClaims: [],
      laneRole: "qa",
      providerAdapter: "claude/opus/default",
      metadata: { laneId: "claude-qa" }
    };
    const localPlan = buildFleetLocalPlan({
      styleContractMode: "off",
      lanes: [claudeLane],
      delegatedTasks: [{ task: { id: "task_claude", assignedSurface: "claude-code" } }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123"
    });
    const manifest = buildFleetManifest({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude",
      surface: "codex",
      manifestPath: "/tmp/serai/manifest.json",
      repoRoot: "/tmp/serai",
      now: "2026-07-27T00:00:00.000Z",
      plan: {
        kind: "fleet-supervisor-plan.v1",
        generatedAt: "2026-07-27T00:00:00.000Z",
        profile: "manual",
        laneCount: 1,
        resourceBudget: {
          profile: "manual",
          requestedLanes: 1,
          recommendedMaxConcurrent: 1,
          blocked: false,
          launchStaggerMs: 0,
          checkinTimeoutMinutes: 5,
          assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 1 },
          limits: { requested: 1, profile: 1, cpu: 1, memory: 1, existingProcesses: 1 },
          resources: {},
          warnings: []
        },
        lanes: [],
        waves: [],
        warnings: []
      },
      lanes: [claudeLane],
      localPlan,
      delegated: {
        items: [{
          task: {
            id: "task_claude",
            assignedActorId: "agent_claude",
            assignedSurface: "claude-code",
            providerAdapter: "claude/opus/default",
            laneRole: "qa",
            laneClaims: []
          }
        }]
      }
    });

    expect(manifest.lanes[0]).toMatchObject({
      assignedSurface: "claude-code",
      providerAdapter: "claude/opus/default",
      model: "opus",
      tier: "default",
      env: {
        SERAI_SURFACE: "claude-code",
        SERAI_INVOKING_SURFACE: "claude-code",
        CLAUDE_ENABLE_STREAM_WATCHDOG: "1"
      }
    });
    expect(manifest.lanes[0]?.spawnCommand).toMatch(/^claude -p /);
    expect(manifest.lanes[0]?.spawnCommand).toContain("--model opus");
    expect(manifest.lanes[0]?.spawnCommand).toContain("FIRST ACTION");
    expect(manifest.lanes[0]?.spawnCommand).not.toContain("model_reasoning_effort");
  });

  it.each([
    ["unknown model", "claude/haiku/default", undefined, /Claude fleet lane claude-bad model \"haiku\".*opus, sonnet/],
    ["unknown tier", "claude/sonnet/high", undefined, /Claude fleet lane claude-bad tier \"high\".*default/],
    ["missing model", "claude//default", undefined, /Claude fleet lane claude-bad is missing a model.*opus, sonnet/],
    ["fourth segment", "claude/sonnet/default/extra", undefined, /must use claude\/\{opus\|sonnet\}\/default/],
    ["wrong surface", "claude/sonnet/default", "codex", /assignedSurface must be claude-code/]
  ])("rejects Claude lanes with %s", (_label, providerAdapter, assignedSurface, expected) => {
    expect(() => buildFleetLocalPlan({
      lanes: [{
        instructions: "invalid Claude lane",
        laneClaims: [],
        laneRole: "qa",
        providerAdapter,
        assignedSurface,
        metadata: { laneId: "claude-bad" }
      }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123"
    })).toThrow(expected);
  });

  it("requires an explicit template for an unregistered provider", () => {
    expect(() => buildFleetLocalPlan({
      lanes: [{
        instructions: "review with custom runtime",
        laneClaims: [],
        laneRole: "qa",
        providerAdapter: "other/model/custom",
        metadata: { laneId: "custom-qa" }
      }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123"
    })).toThrow(/no registered adapter.*custom-qa.*other.*explicit --spawnTemplate/);
  });

  it("keeps explicit provider-aware templates compatible with unregistered providers", () => {
    const plan = buildFleetLocalPlan({
      styleContractMode: "off",
      lanes: [{
        instructions: "review with custom runtime",
        laneClaims: [],
        laneRole: "qa",
        providerAdapter: "other/custom-model/custom-tier"
      }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --provider {provider} --model {model} --tier {tier} --prompt {prompt}"
    });

    expect(plan.lanes[0]).toMatchObject({
      providerAdapter: "other/custom-model/custom-tier",
      model: "custom-model",
      tier: "custom-tier",
      spawnCommand: "runner --provider other --model custom-model --tier custom-tier --prompt 'review with custom runtime'"
    });
  });

  it("enforces the Claude argv limit after closeout text and lets an explicit template opt out", () => {
    const instructions = "x".repeat(96 * 1024 - 100);
    const lane = {
      instructions,
      laneClaims: [],
      laneRole: "qa",
      providerAdapter: "claude/sonnet/default",
      metadata: { laneId: "claude-large" }
    };
    const localPlan = buildFleetLocalPlan({
      lanes: [lane],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      styleContractMode: "off"
    });
    const plan = {
      kind: "fleet-supervisor-plan.v1" as const,
      generatedAt: "2026-07-27T00:00:00.000Z",
      profile: "manual" as const,
      laneCount: 1,
      resourceBudget: {
        profile: "manual" as const,
        requestedLanes: 1,
        recommendedMaxConcurrent: 1,
        blocked: false,
        launchStaggerMs: 0,
        checkinTimeoutMinutes: 5,
        assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 1 },
        limits: { requested: 1, profile: 1, cpu: 1, memory: 1, existingProcesses: 1 },
        resources: {},
        warnings: []
      },
      lanes: [],
      waves: [],
      warnings: []
    };
    expect(() => buildFleetManifest({
      workspaceId: "ws_demo",
      surface: "codex",
      manifestPath: "/tmp/serai/manifest.json",
      repoRoot: "/tmp/serai",
      now: "2026-07-27T00:00:00.000Z",
      plan,
      lanes: [lane],
      localPlan
    })).toThrow(
      /Claude fleet lane claude-large prompt is \d+ bytes; v0 argv limit is 98304 bytes. Shorten the brief or use an explicit spawn template./
    );

    expect(() => buildFleetLocalPlan({
      lanes: [{ ...lane, instructions: "x".repeat(96 * 1024 + 1) }],
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner --prompt {prompt}"
    })).not.toThrow();
  });

  it("rejects unsupported spawn-template placeholders with a clear message", () => {
    expect(() => buildFleetLocalPlan({
      lanes: lanes.slice(0, 1),
      manifestPath: "/tmp/serai/manifest.json",
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      spawnTemplate: "runner {unknown}"
    })).toThrow(/unsupported placeholder \{unknown\}/);
  });

  it("pins darwin caffeinate wrapping and non-darwin passthrough for spawned commands", async () => {
    expect(wrapFleetSpawnCommand("codex exec prompt", true)).toBe("caffeinate -i codex exec prompt");
    expect(wrapFleetSpawnCommand("codex exec prompt", false)).toBe("codex exec prompt");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-spawn-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lane = {
        index: 0,
        laneId: "lane-1",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: [],
        spawnCommand: "printf spawned; sleep 5",
        prompt: "prompt",
        model: "gpt-5.5",
        tier: "high",
        staggerOffsetMs: 0,
        title: "lane",
        laneClaims: [],
        env: {},
        status: "planned" as const,
        respawnCount: 0
      };
      const stdoutPath = join(laneDir, ".serai", "fleet", "linux.out");
      const stderrPath = join(laneDir, ".serai", "fleet", "linux.err");
      const linux = spawnAttestedFleetLane({ ...lane, stdoutPath, stderrPath }, { darwin: false, now: "2026-07-02T00:00:00.000Z" });
      expect(linux.pid).toBeGreaterThan(0);
      for (let i = 0; i < 20 && !readFileSync(stdoutPath, "utf8").includes("spawned"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(readFileSync(stdoutPath, "utf8")).toContain("spawned");
      const pidRecord = readFleetLanePidRecord(linux.pidfilePath);
      expect(pidRecord).toMatchObject({ kind: "structured", pid: linux.pid });
      expect(pidRecord.kind === "structured" ? pidRecord.token : "").toMatch(/^[0-9a-f]{64}$/);
      expect(inspectFleetLaneProcess(linux)).toMatchObject({ state: "owned" });
      if (linux.pid) process.kill(-linux.pid, "SIGTERM");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps repeated direct lane spawn idempotent behind the exclusive ownership claim", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-spawn-idempotent-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const manifest = {
        ...manifestFixture([laneFixture({
          laneId: "lane-idempotent",
          baseCommit,
          worktreePath: laneDir,
          spawnCommand: "sleep 5",
          status: "delegated"
        })]),
        operatorAttestation: TEST_FLEET_OPERATOR_ATTESTATION
      };

      const first = spawnFleetLanes(manifest, { onlyLaneId: "lane-idempotent", darwin: false, readinessMs: 500 });
      const firstLane = first.lanes[0]!;
      const firstRecord = readFleetLanePidRecord(firstLane.pidfilePath);
      writeFileSync(join(laneDir, "in-flight.txt"), "the live lane advanced its worktree\n");
      runGit(laneDir, ["add", "in-flight.txt"]);
      runGit(laneDir, ["commit", "-qm", "in-flight lane change"]);
      const second = spawnFleetLanes(first, { onlyLaneId: "lane-idempotent", darwin: false, readinessMs: 500 });
      const secondLane = second.lanes[0]!;

      expect(firstLane).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(secondLane.pid).toBe(firstLane.pid);
      expect(secondLane.respawnCount).toBe(firstLane.respawnCount);
      expect(readFleetLanePidRecord(secondLane.pidfilePath)).toEqual(firstRecord);
      expect(inspectFleetLaneProcess(secondLane)).toMatchObject({ state: "owned" });
      if (firstLane.pid) process.kill(-firstLane.pid, "SIGTERM");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "hard-linked",
      (pidfilePath: string) => linkSync(pidfilePath, `${pidfilePath}.alias`),
      "nlink=2"
    ],
    [
      "group-readable",
      (pidfilePath: string) => chmodSync(pidfilePath, 0o644),
      "mode=0644"
    ]
  ])("refuses inspection and reconciliation when a live pidfile becomes %s", (_name, mutatePidfile, expectedProof) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-reconcile-metadata-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lane = laneFixture({
        laneId: "lane-reconcile-metadata",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: "sleep 5",
        status: "delegated"
      });
      const first = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 });
      ownedPgid = first.pid;
      expect(first).toMatchObject({ status: "spawned", pid: expect.any(Number) });

      mutatePidfile(first.pidfilePath!);
      expect(inspectFleetLaneProcess(first)).toMatchObject({
        state: "unknown",
        detail: expect.stringContaining(expectedProof)
      });

      const reconciled = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 100 });
      expect(reconciled).toMatchObject({
        status: "failed",
        pid: first.pid,
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining(expectedProof)
        }
      });
      expect(testProcessGroupIsAlive(first.pid!)).toBe(true);
    } finally {
      if (ownedPgid && testProcessGroupIsAlive(ownedPgid)) {
        try {
          process.kill(-ownedPgid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("ownership probe cwd read", () => {
    /** Spawn one real owned lane and hand it to the probe case; the lane is killed afterwards. */
    function withOwnedLane(run: (lane: FleetManifest["lanes"][number], laneDir: string, tempDir: string) => void): void {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-probe-cwd-"));
      let pid: number | undefined;
      try {
        const { repoDir, baseCommit } = createGitFixture(tempDir);
        const laneDir = join(tempDir, "lane");
        addRegisteredWorktree(repoDir, laneDir, baseCommit);
        const lane = spawnAttestedFleetLane(laneFixture({
          laneId: "lane-probe-cwd",
          baseCommit,
          worktreePath: laneDir,
          spawnCommand: "sleep 5",
          status: "delegated"
        }), { darwin: false, readinessMs: 500 });
        pid = lane.pid;
        expect(lane).toMatchObject({ status: "spawned", pid: expect.any(Number) });
        run(lane, laneDir, tempDir);
      } finally {
        if (pid && testProcessGroupIsAlive(pid)) process.kill(-pid, "SIGKILL");
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    it("owns the lane when the first cwd read is unreadable and the next one names the lane worktree", () => {
      withOwnedLane((lane, laneDir) => {
        const reads: number[] = [];
        const sleeps: number[] = [];
        const inspection = inspectFleetLaneProcess(lane, {
          readCwd: (pid) => {
            reads.push(pid);
            return reads.length === 1 ? undefined : laneDir;
          },
          sleep: (ms) => { sleeps.push(ms); }
        });
        expect(inspection).toMatchObject({ state: "owned" });
        expect(reads).toEqual([lane.pid, lane.pid]);
        expect(sleeps).toEqual([FLEET_LANE_CWD_RETRY_DELAY_MS]);
      });
    });

    it("stays unknown, never owned, when every bounded cwd read is unreadable", () => {
      withOwnedLane((lane) => {
        let reads = 0;
        const sleeps: number[] = [];
        const inspection = inspectFleetLaneProcess(lane, {
          readCwd: () => {
            reads += 1;
            return undefined;
          },
          sleep: (ms) => { sleeps.push(ms); }
        });
        expect(inspection).toEqual({ state: "unknown", detail: "live process cwd is unreadable" });
        expect(reads).toBe(FLEET_LANE_CWD_READ_ATTEMPTS);
        expect(sleeps).toHaveLength(FLEET_LANE_CWD_READ_ATTEMPTS - 1);
        // The whole retry is a bounded pause, not a second readiness window.
        expect(sleeps.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(300);
      });
    });

    it("answers foreign on the first readable cwd without retrying or sleeping", () => {
      withOwnedLane((lane, _laneDir, tempDir) => {
        let reads = 0;
        const sleeps: number[] = [];
        const inspection = inspectFleetLaneProcess(lane, {
          readCwd: () => {
            reads += 1;
            // Readable, and not the lane worktree: a later read naming the lane must never be asked for.
            return reads === 1 ? tempDir : lane.worktreePath;
          },
          sleep: (ms) => { sleeps.push(ms); }
        });
        expect(inspection).toMatchObject({ state: "foreign" });
        expect(reads).toBe(1);
        expect(sleeps).toEqual([]);
      });
    });

    it("owns a live lane whose first host cwd lookup fails, using the default reader and pause", () => {
      withOwnedLane((lane, _laneDir, tempDir) => {
        // On a host without procfs the default reader shells out to `lsof`. This stand-in fails
        // its first call and then defers to the real tool: the transient failure a loaded host
        // produces. (With procfs the stand-in is never reached and the lane is owned outright.)
        const fakeBin = join(tempDir, "fake-lsof-bin");
        const failedOnce = join(tempDir, "fake-lsof-failed-once");
        writeTestExecutable(join(fakeBin, "lsof"), [
          "#!/bin/sh",
          `if [ ! -e ${shellQuoteForTest(failedOnce)} ]; then : > ${shellQuoteForTest(failedOnce)}; exit 1; fi`,
          `PATH=${shellQuoteForTest(process.env.PATH ?? "")} exec lsof "$@"`,
          ""
        ].join("\n"));
        const inspection = withProcessEnv(
          { PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
          () => inspectFleetLaneProcess(lane)
        );
        expect(inspection).toMatchObject({ state: "owned" });
      });
    });

    it("clamps the requested number of cwd reads to 1..FLEET_LANE_CWD_READ_ATTEMPTS", () => {
      // One live lane for the whole matrix: every row only counts reads of an unreadable cwd.
      withOwnedLane((lane) => {
        const rows: Array<[requested: number, expected: number]> = [
          [1, 1],
          [0, 1],
          [-4, 1],
          [2, 2],
          [FLEET_LANE_CWD_READ_ATTEMPTS, FLEET_LANE_CWD_READ_ATTEMPTS],
          [50, FLEET_LANE_CWD_READ_ATTEMPTS],
          [1.5, FLEET_LANE_CWD_READ_ATTEMPTS],
          [Number.NaN, FLEET_LANE_CWD_READ_ATTEMPTS]
        ];
        for (const [requested, expected] of rows) {
          let reads = 0;
          const inspection = inspectFleetLaneProcess(lane, {
            readCwd: () => {
              reads += 1;
              return undefined;
            },
            sleep: () => undefined,
            cwdReadAttempts: requested
          });
          expect(inspection.state, `requested ${String(requested)}`).toBe("unknown");
          expect(reads, `requested ${String(requested)}`).toBe(expected);
        }
      });
    });
  });

  it("serializes concurrent different-lane spawn transitions against the latest manifest", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-spawn-lock-"));
    const ownedPids: number[] = [];
    let workers: ManifestSpawnWorker[] = [];
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneADir = join(tempDir, "lane-a");
      const laneBDir = join(tempDir, "lane-b");
      addRegisteredWorktree(repoDir, laneADir, baseCommit);
      addRegisteredWorktree(repoDir, laneBDir, baseCommit);
      const manifestPath = join(tempDir, "manifest.json");
      const concurrentManifest = manifestFixture([
        laneFixture({
          index: 0,
          laneId: "lane-a",
          baseCommit,
          worktreePath: laneADir,
          spawnCommand: "sleep 5",
          status: "delegated"
        }),
        laneFixture({
          index: 1,
          laneId: "lane-b",
          baseCommit,
          worktreePath: laneBDir,
          spawnCommand: "sleep 5",
          status: "delegated"
        })
      ]);
      concurrentManifest.operatorAttestation = {
        by: "fleet-test@example.invalid",
        reason: "reviewed persisted custom sleep template"
      };
      writeFleetManifest(manifestPath, concurrentManifest);
      const barrierPath = join(tempDir, "release-workers");
      workers = [
        startManifestSpawnWorker({
          manifestPath,
          laneId: "lane-a",
          readyPath: join(tempDir, "worker-a-ready"),
          barrierPath
        }),
        startManifestSpawnWorker({
          manifestPath,
          laneId: "lane-b",
          readyPath: join(tempDir, "worker-b-ready"),
          barrierPath
        })
      ];
      // Both workers must be parked on the barrier before it is released, or the two spawn
      // transitions would not overlap. See waitForManifestSpawnWorkersReady for why this wait
      // has no poll budget of its own.
      expect(await waitForManifestSpawnWorkersReady(workers)).toEqual({ state: "ready" });
      writeFileSync(barrierPath, "go\n", { flag: "wx", mode: 0o600 });
      const results = await Promise.all(workers.map((worker) => worker.completed));
      expect(results, results.map((result) => result.stderr).join("\n")).toEqual([
        expect.objectContaining({ status: 0 }),
        expect.objectContaining({ status: 0 })
      ]);

      const finalManifest = readFleetManifest(manifestPath);
      const laneA = finalManifest.lanes.find((lane) => lane.laneId === "lane-a");
      const laneB = finalManifest.lanes.find((lane) => lane.laneId === "lane-b");
      expect(laneA).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(laneB).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(laneA?.pid).not.toBe(laneB?.pid);
      expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
      expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
      ownedPids.push(laneA!.pid!, laneB!.pid!);
      expect(results.map((result) => JSON.parse(result.stdout.trim()) as { laneId: string; status: string }))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ laneId: "lane-a", status: "spawned" }),
          expect.objectContaining({ laneId: "lane-b", status: "spawned" })
        ]));
    } finally {
      // A worker that never saw the barrier would otherwise spin on it forever.
      for (const worker of workers) worker.kill();
      for (const pid of ownedPids) {
        if (testProcessGroupIsAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // The owned test process group may already be gone.
          }
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
    // Two tsx children: this is a spawn-suite case, and its hang detector is the worker-liveness
    // wait above rather than a short wall-clock ceiling (see spawn-suite-timeouts.ts).
  }, SPAWN_SUITE_TIMEOUT_MS);

  it("reports a spawn worker that exits before announcing itself instead of waiting out a budget", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-worker-exit-"));
    const worker = startManifestSpawnWorker({
      manifestPath: join(tempDir, "manifest.json"),
      laneId: "lane-a",
      readyPath: join(tempDir, "worker-ready"),
      barrierPath: join(tempDir, "release-workers"),
      // A worker entry that cannot load: the child exits non-zero without a ready file.
      entry: join(tempDir, "missing-worker.ts")
    });
    try {
      const outcome = await waitForManifestSpawnWorkersReady([worker]);
      expect(outcome.state).toBe("worker-exited");
      expect(outcome).toMatchObject({ detail: expect.stringMatching(/exited with status 1 before it was ready[\s\S]*missing-worker/) });
      expect(existsSync(join(tempDir, "worker-ready"))).toBe(false);
    } finally {
      worker.kill();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, SPAWN_SUITE_TIMEOUT_MS);

  it("reconciles the live pidfile before fresh preflight when the same original lane advanced HEAD", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-spawn-original-lane-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lane = laneFixture({
        laneId: "lane-original",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: [
          "printf 'advanced\\n' >> fixture.txt",
          "git add fixture.txt",
          "git -c user.name='Serai Lane' -c user.email='lane@example.invalid' commit -qm lane-advance",
          "sleep 5"
        ].join("; "),
        status: "delegated"
      });

      const first = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 });
      expect(first).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      let advanced = false;
      for (let iteration = 0; !advanced && iteration < 100; iteration += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        advanced = runGit(laneDir, ["rev-parse", "HEAD"]) !== baseCommit;
      }
      expect(advanced).toBe(true);

      const second = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 });
      expect(second).toMatchObject({ status: "spawned", pid: first.pid });
      expect(inspectFleetLaneProcess(second)).toMatchObject({ state: "owned" });
      if (first.pid) process.kill(-first.pid, "SIGTERM");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never deletes a newer O_EXCL reservation swapped in before a stale in-place claim", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-stale-claim-race-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pidfilePath = join(laneDir, ".serai", "fleet", "lane-stale.pid");
      mkdirSync(join(laneDir, ".serai", "fleet"), { recursive: true });
      writeFileSync(
        pidfilePath,
        `${JSON.stringify({ v: 1, pid: 2 ** 30, token: "a".repeat(64) })}\n`,
        { mode: 0o644 }
      );
      const newerReservation = {
        v: 1,
        state: "reserved",
        ownerPid: process.pid,
        token: "b".repeat(64)
      };
      let interleavings = 0;

      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-stale",
        baseCommit,
        worktreePath: laneDir,
        pidfilePath,
        spawnCommand: "sleep 5",
        status: "delegated"
      }), {
        darwin: false,
        readinessMs: 50,
        testHooks: {
          beforeStalePidfileClaim: (path) => {
            interleavings += 1;
            renameSync(path, `${path}.stale-observed-by-other-reclaimer`);
            writeFileSync(path, `${JSON.stringify(newerReservation)}\n`, { flag: "wx", mode: 0o600 });
          }
        }
      });

      expect(interleavings).toBe(1);
      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("generation changed before stale claim")
        }
      });
      expect(readFleetLanePidRecord(pidfilePath)).toEqual({
        kind: "reservation",
        ownerPid: process.pid,
        token: newerReservation.token
      });
      expect(result.pid).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("single-flights launchers while claiming an unchanged dead record in place", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-stale-claim-success-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pidfilePath = join(laneDir, ".serai", "fleet", "lane-stale-success.pid");
      mkdirSync(join(laneDir, ".serai", "fleet"), { recursive: true });
      writeFileSync(
        pidfilePath,
        `${JSON.stringify({ v: 1, pid: 2 ** 30, token: "a".repeat(64) })}\n`,
        { mode: 0o600 }
      );

      const lane = laneFixture({
        laneId: "lane-stale-success",
        baseCommit,
        worktreePath: laneDir,
        pidfilePath,
        spawnCommand: "sleep 5",
        status: "delegated"
      });
      const blockedLaunchers: FleetManifest["lanes"] = [];

      const result = spawnAttestedFleetLane(lane, {
        darwin: false,
        readinessMs: 500,
        testHooks: {
          beforeStalePidfileClaim: () => {
            blockedLaunchers.push(
              spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 25 }),
              spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 25 })
            );
          }
        }
      });

      expect(result).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(blockedLaunchers).toHaveLength(2);
      expect(blockedLaunchers).toEqual([
        expect.objectContaining({
          status: "failed",
          failure: expect.objectContaining({ observed: expect.stringContaining("spawn lock is held") })
        }),
        expect.objectContaining({
          status: "failed",
          failure: expect.objectContaining({ observed: expect.stringContaining("spawn lock is held") })
        })
      ]);
      expect(readFleetLanePidRecord(pidfilePath)).toMatchObject({
        kind: "structured",
        pid: result.pid
      });
      expect(statSync(pidfilePath).mode & 0o777).toBe(0o600);
      if (result.pid) process.kill(-result.pid, "SIGTERM");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses to reuse a stale pidfile inode with multiple hard links", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-stale-hardlink-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pidfilePath = join(laneDir, ".serai", "fleet", "lane-hardlink.pid");
      mkdirSync(join(laneDir, ".serai", "fleet"), { recursive: true });
      writeFileSync(
        pidfilePath,
        `${JSON.stringify({ v: 1, pid: 2 ** 30, token: "d".repeat(64) })}\n`,
        { mode: 0o600 }
      );
      linkSync(pidfilePath, join(laneDir, ".serai", "fleet", "lane-hardlink.alias"));

      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-hardlink",
        baseCommit,
        worktreePath: laneDir,
        pidfilePath,
        spawnCommand: "sleep 5",
        status: "delegated"
      }), { darwin: false, readinessMs: 25 });

      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("nlink=2")
        }
      });
      expect(result.pid).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps one stale spawn lock fail-closed for explicit cleanup instead of racing reclamation", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-stale-spawn-lock-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lockPath = join(laneDir, ".serai", "fleet", "spawn.lock");
      mkdirSync(lockPath, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(lockPath, "owner"),
        `${JSON.stringify({ v: 1, state: "reserved", ownerPid: 2 ** 30, token: "c".repeat(64) })}\n`,
        { mode: 0o600 }
      );

      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-stale-lock",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: "sleep 5",
        status: "delegated"
      }), { darwin: false, readinessMs: 25 });

      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("requiring manual cleanup")
        }
      });
      expect(existsSync(lockPath)).toBe(true);
      expect(result.pid).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("treats every same-worktree ownership proof mismatch as unknown", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-proof-"));
    try {
      const pidfilePath = join(tempDir, "lane.pid");
      const lane: FleetManifest["lanes"][number] = {
        index: 0,
        laneId: "lane-owner-proof",
        baseCommit: "test-base",
        worktreePath: process.cwd(),
        setupCommands: [],
        spawnCommand: "sleep 5",
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "owner proof",
        laneClaims: [],
        env: {},
        pid: process.pid,
        pidfilePath,
        status: "spawned",
        respawnCount: 0
      };

      writeFileSync(pidfilePath, `${process.pid}\n`, { mode: 0o600 });
      expect(inspectFleetLaneProcess(lane)).toMatchObject({ state: "unknown", detail: expect.stringContaining("legacy") });

      writeFileSync(pidfilePath, '{"v":1,"pid":');
      expect(inspectFleetLaneProcess(lane)).toMatchObject({ state: "unknown", detail: expect.stringContaining("invalid") });

      writeFileSync(
        pidfilePath,
        `${JSON.stringify({ v: 1, state: "reserved", pid: process.pid, token: "a".repeat(64) })}\n`
      );
      expect(readFleetLanePidRecord(pidfilePath)).toMatchObject({
        kind: "invalid",
        reason: expect.stringContaining("fields")
      });

      writeFileSync(pidfilePath, `${JSON.stringify({ v: 1, pid: process.pid, token: "a".repeat(64) })}\n`);
      expect(inspectFleetLaneProcess(lane)).toMatchObject({
        state: "unknown",
        detail: expect.stringContaining("same-worktree")
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "hard-linked",
      "ln .serai/fleet/lane-readiness-metadata.pid .serai/fleet/lane-readiness-metadata.alias",
      "nlink=2"
    ],
    [
      "group-readable",
      "chmod 0644 .serai/fleet/lane-readiness-metadata.pid",
      "mode=0644"
    ]
  ])("fails readiness closed when the exact pidfile becomes %s", (_name, mutatePidfile, expectedProof) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-readiness-metadata-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-readiness-metadata",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: `${mutatePidfile}; sleep 5`,
        status: "delegated"
      }), { darwin: false, readinessMs: 100 });
      ownedPgid = result.pid;

      expect(result).toMatchObject({
        status: "failed",
        pid: expect.any(Number),
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining(expectedProof)
        }
      });
      expect(result.failure?.observed).toContain("cleanup-term=0");
      expect(result.failure?.observed).toContain("cleanup-kill=0");
      expect(result.failure?.observed).toContain("cleanup-survivor=1");
      expect(testProcessGroupIsAlive(ownedPgid!)).toBe(true);
    } finally {
      if (ownedPgid && testProcessGroupIsAlive(ownedPgid)) {
        try {
          process.kill(-ownedPgid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "hard-linked",
      (pidfilePath: string) => linkSync(pidfilePath, `${pidfilePath}.alias`),
      "nlink=2"
    ],
    [
      "group-readable",
      (pidfilePath: string) => chmodSync(pidfilePath, 0o644),
      "mode=0644"
    ]
  ])("withholds cleanup signals when the exact pidfile becomes %s", (_name, mutatePidfile, expectedProof) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-cleanup-metadata-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pidfilePath = join(laneDir, ".serai", "fleet", "lane-cleanup-metadata.pid");
      let mutationCalls = 0;
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-cleanup-metadata",
        baseCommit,
        worktreePath: laneDir,
        pidfilePath,
        spawnCommand:
          "trap '' TERM; printf '77\\n' > .serai/fleet/lane-cleanup-metadata.exit; " +
          "while :; do sleep 1; done",
        status: "delegated"
      }), {
        darwin: false,
        readinessMs: 100,
        testHooks: {
          beforeFailedReadinessTerm: () => {
            mutationCalls += 1;
            const record = readFleetLanePidRecord(pidfilePath);
            expect(record).toMatchObject({ kind: "structured", pid: expect.any(Number) });
            ownedPgid = record.kind === "structured" ? record.pid : undefined;
            mutatePidfile(pidfilePath);
          }
        }
      });
      ownedPgid ??= result.pid;

      expect(mutationCalls).toBe(1);
      expect(result).toMatchObject({
        status: "failed",
        pid: ownedPgid,
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining(expectedProof)
        }
      });
      expect(result.failure?.observed).toContain("cleanup-term=0");
      expect(result.failure?.observed).toContain("cleanup-kill=0");
      expect(result.failure?.observed).toContain("cleanup-survivor=1");
      expect(testProcessGroupIsAlive(ownedPgid!)).toBe(true);
    } finally {
      if (ownedPgid && testProcessGroupIsAlive(ownedPgid)) {
        try {
          process.kill(-ownedPgid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks respawn behind an unresolved survivor until the proof-lost process group dies", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-readiness-"));
    const ownedPids: number[] = [];
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lane = laneFixture({
        laneId: "lane-proof",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand:
          "if [ ! -f .proof-loss-once ]; then touch .proof-loss-once; rm -f .serai/fleet/lane-proof.pid; fi; " +
          "printf running; sleep 5",
        status: "delegated"
      });
      const result = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 100 });
      ownedPids.push(result.pid!);

      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          expected: "exclusive generation-bound pidfile ownership",
          observed: expect.stringContaining("cleanup-survivor=1")
        }
      });
      expect(result.pid).toBeGreaterThan(0);
      expect(testProcessGroupIsAlive(result.pid!)).toBe(true);
      expect(readFleetLanePidRecord(result.pidfilePath)).toMatchObject({
        kind: "unresolved",
        pid: result.pid
      });

      const blocked = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 25 });
      expect(blocked).toMatchObject({
        status: "failed",
        pid: result.pid,
        failure: {
          observed: expect.stringContaining("unresolved cleanup generation is still live")
        }
      });

      process.kill(-result.pid!, "SIGKILL");
      expect(await waitForTestProcessGroupExit(result.pid!)).toBe(true);
      const respawned = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 });
      expect(respawned).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(respawned.pid).not.toBe(result.pid);
      ownedPids.push(respawned.pid!);
    } finally {
      for (const pid of ownedPids) {
        if (testProcessGroupIsAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // The owned test process group may already be gone.
          }
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("retains a survivor fence when a failed-readiness child replaces the canonical pidfile with abandoned state", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-abandoned-swap-"));
    const ownedPids: number[] = [];
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const lane = laneFixture({
        laneId: "lane-abandoned-swap",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: [
          "if [ ! -f .abandoned-swap-once ]; then " +
            "touch .abandoned-swap-once; " +
            "tmp=.serai/fleet/lane-abandoned-swap.pid.next; " +
            `printf '%s\\n' '${JSON.stringify({
              v: 1,
              state: "abandoned",
              token: "e".repeat(64)
            })}' > \"$tmp\"; ` +
            "mv \"$tmp\" .serai/fleet/lane-abandoned-swap.pid; " +
            "fi",
          "sleep 5"
        ].join("; "),
        status: "delegated"
      });

      const first = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 100 });
      ownedPids.push(first.pid!);
      expect(first).toMatchObject({
        status: "failed",
        pid: expect.any(Number),
        failure: {
          observed: expect.stringContaining("cleanup-survivor=1")
        }
      });
      expect(readFleetLanePidRecord(first.pidfilePath)).toMatchObject({ kind: "abandoned" });
      expect(testProcessGroupIsAlive(first.pid!)).toBe(true);

      const blocked = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 25 });
      if (blocked.pid && blocked.pid !== first.pid) ownedPids.push(blocked.pid);
      expect(blocked).toMatchObject({
        status: "failed",
        failure: {
          observed: expect.stringContaining("survivor spawn fence")
        }
      });
      expect(testProcessGroupIsAlive(first.pid!)).toBe(true);

      process.kill(-first.pid!, "SIGKILL");
      expect(await waitForTestProcessGroupExit(first.pid!)).toBe(true);
      const respawned = spawnAttestedFleetLane(lane, { darwin: false, readinessMs: 500 });
      expect(respawned).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      expect(respawned.pid).not.toBe(first.pid);
      ownedPids.push(respawned.pid!);
    } finally {
      for (const pid of ownedPids) {
        if (testProcessGroupIsAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // The owned test process group may already be gone.
          }
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("withholds KILL when exact pidfile proof disappears after TERM", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-term-swap-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pidfilePath = join(laneDir, ".serai", "fleet", "lane-term-swap.pid");
      const exitStatusPath = join(laneDir, ".serai", "fleet", "lane-term-swap.exit");
      let proofLossHookCalls = 0;
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-term-swap",
        baseCommit,
        worktreePath: laneDir,
        pidfilePath,
        exitStatusPath,
        spawnCommand:
          "trap '' TERM; printf '77\\n' > .serai/fleet/lane-term-swap.exit; " +
          "while :; do sleep 1; done",
        status: "delegated"
      }), {
        darwin: false,
        readinessMs: 100,
        testHooks: {
          beforeFailedReadinessKill: () => {
            proofLossHookCalls += 1;
            const record = readFleetLanePidRecord(pidfilePath);
            expect(record).toMatchObject({ kind: "structured", pid: expect.any(Number) });
            ownedPgid = record.kind === "structured" ? record.pid : undefined;
            rmSync(pidfilePath);
          }
        }
      });
      ownedPgid ??= result.pid;

      expect(proofLossHookCalls).toBe(1);
      expect(result).toMatchObject({
        status: "failed",
        pid: ownedPgid,
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("cleanup-survivor=1")
        }
      });
      expect(result.failure?.observed).toContain("cleanup-term=1");
      expect(result.failure?.observed).toContain("cleanup-kill=0");
      expect(result.failure?.observed).toContain("cleanup-proof=unknown");
      expect(testProcessGroupIsAlive(ownedPgid!)).toBe(true);
      expect(readFleetLanePidRecord(pidfilePath)).toMatchObject({
        kind: "unresolved",
        pid: ownedPgid
      });
    } finally {
      if (ownedPgid && testProcessGroupIsAlive(ownedPgid)) {
        try {
          process.kill(-ownedPgid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
        await waitForTestProcessGroupExit(ownedPgid);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not signal a live process after a same-content pidfile inode replacement", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-inode-"));
    let ownedPid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-inode",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: [
          "payload=\"$(cat .serai/fleet/lane-inode.pid)\"",
          "rm -f .serai/fleet/lane-inode.pid",
          "printf '%s\\n' \"$payload\" > .serai/fleet/lane-inode.pid",
          "sleep 5"
        ].join("; "),
        status: "delegated"
      }), { darwin: false, readinessMs: 100 });
      ownedPid = result.pid;

      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("cleanup-survivor=1")
        }
      });
      expect(result.failure?.observed).toContain("cleanup-term=0");
      expect(result.failure?.observed).toContain("cleanup-kill=0");
      expect(testProcessGroupIsAlive(result.pid!)).toBe(true);
      expect(readFleetLanePidRecord(result.pidfilePath)).toMatchObject({
        kind: "structured",
        pid: result.pid
      });
    } finally {
      if (ownedPid && testProcessGroupIsAlive(ownedPid)) {
        try {
          process.kill(-ownedPid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("withholds signaling and reports a survivor after the recorded leader exits", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-owner-leader-exit-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "lane-leader-exit",
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: "rm -f .serai/fleet/lane-leader-exit.pid; sleep 5 & exit 0",
        status: "delegated"
      }), { darwin: false, readinessMs: 100 });
      ownedPgid = result.pid;

      expect(result).toMatchObject({
        status: "failed",
        failure: {
          code: "spawn-failed",
          observed: expect.stringContaining("cleanup-survivor=1")
        }
      });
      expect(result.failure?.observed).toContain("cleanup-term=0");
      expect(result.failure?.observed).toContain("cleanup-kill=0");
      expect(testProcessGroupIsAlive(result.pid!)).toBe(true);
      expect(readFleetLanePidRecord(result.pidfilePath)).toMatchObject({
        kind: "unresolved",
        pid: result.pid
      });
    } finally {
      if (ownedPgid && testProcessGroupIsAlive(ownedPgid)) {
        try {
          process.kill(-ownedPgid, "SIGKILL");
        } catch {
          // The owned test process group may already be gone.
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the lane directory resolves to the parent checkout instead of a registered worktree", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-wrong-root-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(repoDir, "empty-lane");
      mkdirSync(laneDir);
      const result = spawnAttestedFleetLane({
        index: 0,
        laneId: "wrong-root",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: [],
        spawnCommand: "printf must-not-run",
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "wrong root",
        laneClaims: [],
        env: {},
        status: "delegated",
        respawnCount: 0
      }, { darwin: false });

      expect(result.status).toBe("failed");
      expect(result.pid).toBeUndefined();
      expect(result.failure).toMatchObject({
        code: "worktree-root-mismatch",
        expected: realpathSync(laneDir),
        observed: realpathSync(repoDir)
      });
      expect(existsSync(join(laneDir, ".serai"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects manifest sidecars outside the lane-owned directory before mutation", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-sidecar-escape-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const outside = join(tempDir, "outside.log");
      const result = spawnAttestedFleetLane({
        ...laneFixture({
          laneId: "lane-safe",
          baseCommit,
          worktreePath: laneDir,
          stdoutPath: outside,
          status: "delegated"
        })
      }, { darwin: false });

      expect(result).toMatchObject({
        status: "failed",
        failure: { code: "unsafe-sidecar-path" }
      });
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked sidecar without touching its target", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-sidecar-symlink-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const sidecarDir = join(laneDir, ".serai", "fleet");
      mkdirSync(sidecarDir, { recursive: true });
      const target = join(tempDir, "target.log");
      writeFileSync(target, "untouched", "utf8");
      symlinkSync(target, join(sidecarDir, "lane-safe.out.log"));

      const result = spawnAttestedFleetLane({
        ...laneFixture({
          laneId: "lane-safe",
          baseCommit,
          worktreePath: laneDir,
          status: "delegated"
        })
      }, { darwin: false });

      expect(result).toMatchObject({
        status: "failed",
        failure: { code: "unsafe-sidecar-path" }
      });
      expect(readFileSync(target, "utf8")).toBe("untouched");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses follow-up provisioning commands inside an invalid pre-existing lane directory", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-provision-wrong-root-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(repoDir, "empty-lane");
      const marker = join(tempDir, "follow-up-ran.txt");
      mkdirSync(laneDir);

      expect(() => provisionFleetLane({
        index: 0,
        laneId: "wrong-root",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: ["git worktree add --detach unused unused", `printf ran > ${marker}`],
        spawnCommand: "printf must-not-run",
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "wrong root",
        laneClaims: [],
        env: {},
        status: "planned",
        respawnCount: 0
      }, repoDir)).toThrow(/worktree-root-mismatch: .*refused spawn/);

      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("records the Node the worktree's login shell resolves, reading its payload past profile output", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-node-runtime-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const loginBin = join(tempDir, "login-bin");
      // Not the suite's Node: the recorded runtime must come from the operator-login PATH.
      writeTestExecutable(
        join(loginBin, "node"),
        `#!/bin/sh\nprintf '%s\\n' '{"execPath":"/opt/serai-test-node/bin/node","modules":"127"}'\n`
      );
      const worktreePath = join(tempDir, "lane");
      const lane = {
        ...laneFixture({ laneId: "node-runtime", baseCommit, worktreePath, status: "planned" }),
        setupCommands: [`git worktree add --detach '${worktreePath}' '${baseCommit}'`, "true"]
      };
      withLoginShellBin(tempDir, loginBin, () => provisionFleetLane(lane, repoDir));
      expect(lane.nodeRuntime).toEqual({ execPath: "/opt/serai-test-node/bin/node", modules: "127" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["a non-JSON payload", "not a runtime payload"],
    ["a relative Node path", '{"execPath":"node","modules":"127"}'],
    ["a non-numeric ABI", '{"execPath":"/opt/serai-test-node/bin/node","modules":"v127"}'],
    ["a missing ABI", '{"execPath":"/opt/serai-test-node/bin/node"}']
  ])("refuses to record a login-shell Node that prints %s", (_name, payload) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-node-runtime-bad-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const loginBin = join(tempDir, "login-bin");
      writeTestExecutable(join(loginBin, "node"), `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`);
      const worktreePath = join(tempDir, "lane");
      const lane = {
        ...laneFixture({ laneId: "node-runtime-bad", baseCommit, worktreePath, status: "planned" }),
        setupCommands: [`git worktree add --detach '${worktreePath}' '${baseCommit}'`, "true"]
      };
      expect(() => withLoginShellBin(tempDir, loginBin, () => provisionFleetLane(lane, repoDir)))
        .toThrow(/^fleet lane node-runtime-bad could not record the Node runtime used for installation$/);
      expect(lane.nodeRuntime).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("names the owning workspace rebuild when the native module preflight fails", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-native-preflight-"));
    try {
      const { repoDir } = createGitFixture(tempDir);
      const baseCommit = commitCorePackage(repoDir);
      const worktreePath = join(tempDir, "lane");
      const lane = {
        ...laneFixture({ laneId: "native-preflight", baseCommit, worktreePath, status: "planned" }),
        setupCommands: [`git worktree add --detach '${worktreePath}' '${baseCommit}'`, "true"]
      };
      expect(() => withLoginShellBin(tempDir, suiteNodeBinDir(tempDir), () => provisionFleetLane(lane, repoDir)))
        .toThrow(/^fleet lane native-preflight native module preflight failed.*pnpm --filter @serai\/core rebuild better-sqlite3/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("passes the native preflight for a worktree reached through a symlinked parent directory", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-native-symlink-"));
    try {
      const { repoDir } = createGitFixture(tempDir);
      const baseCommit = commitCorePackage(repoDir);
      // macOS /tmp and /var/folders, or a cache-dir override, reach the worktree the same way.
      const realParent = join(tempDir, "real-parent");
      mkdirSync(realParent);
      const linkedParent = join(tempDir, "linked-parent");
      symlinkSync(realParent, linkedParent);
      const worktreePath = join(linkedParent, "lane");
      const installedModules = stageFakeBetterSqlite3(join(tempDir, "install-staging"));
      const lane = {
        ...laneFixture({ laneId: "native-symlink", baseCommit, worktreePath, status: "planned" }),
        setupCommands: [
          `git worktree add --detach '${worktreePath}' '${baseCommit}'`,
          `cp -R '${installedModules}' .`
        ]
      };
      withLoginShellBin(tempDir, suiteNodeBinDir(tempDir), () => provisionFleetLane(lane, repoDir));
      expect(lane.nodeRuntime?.modules).toBe(process.versions.modules);
      expect(realpathSync(lane.nodeRuntime!.execPath)).toBe(realpathSync(process.execPath));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses a better-sqlite3 that only resolves from outside the lane worktree", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-native-outside-"));
    try {
      const { repoDir } = createGitFixture(tempDir);
      const baseCommit = commitCorePackage(repoDir);
      // An unrelated copy above the worktree, like a stray ~/node_modules, must not pass.
      stageFakeBetterSqlite3(tempDir);
      const worktreePath = join(tempDir, "lane");
      const lane = {
        ...laneFixture({ laneId: "native-outside", baseCommit, worktreePath, status: "planned" }),
        setupCommands: [`git worktree add --detach '${worktreePath}' '${baseCommit}'`, "true"]
      };
      expect(() => withLoginShellBin(tempDir, suiteNodeBinDir(tempDir), () => provisionFleetLane(lane, repoDir)))
        .toThrow(/^fleet lane native-outside native module preflight failed: better-sqlite3 resolves outside the lane worktree \(.*node_modules\/better-sqlite3\/index\.js\); run pnpm install in the lane worktree/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when a registered lane HEAD moved away from the manifest base commit", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-wrong-head-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      writeFileSync(join(laneDir, "lane-change.txt"), "new head\n");
      runGit(laneDir, ["add", "lane-change.txt"]);
      runGit(laneDir, ["commit", "-qm", "move lane head"]);
      const observedHead = runGit(laneDir, ["rev-parse", "HEAD"]);

      const result = spawnAttestedFleetLane({
        index: 0,
        laneId: "wrong-head",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: [],
        spawnCommand: "printf must-not-run",
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "wrong head",
        laneClaims: [],
        env: {},
        status: "delegated",
        respawnCount: 0
      }, { darwin: false });

      expect(result.status).toBe("failed");
      expect(result.pid).toBeUndefined();
      expect(result.failure).toMatchObject({
        code: "worktree-base-mismatch",
        expected: baseCommit,
        observed: observedHead
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["delayed failure", "sleep 0.1; exit 23", "failed"],
    ["short success", "exit 0", "spawned"],
    ["success with surviving descendants", "sleep 5 & exit 0", "failed"],
    ["forged success before proof loss", "printf '0\\n' > .serai/fleet/startup-contract.exit; sleep 0.1; rm .serai/fleet/startup-contract.pid; sleep 5", "failed"]
  ])("observes the startup contract for %s", async (_label, command, expectedStatus) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-startup-contract-"));
    let ownedPgid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const result = spawnAttestedFleetLane(laneFixture({
        laneId: "startup-contract", baseCommit, worktreePath: laneDir,
        spawnCommand: command, status: "delegated"
      }), { darwin: false, readinessMs: 500 });
      ownedPgid = result.pid;
      expect(result.status).toBe(expectedStatus);
      if (_label === "delayed failure") expect(result.failure?.observed).toContain("exit-status=23");
      if (_label === "success with surviving descendants" || _label === "forged success before proof loss") {
        expect(result.failure?.observed).toContain("cleanup-survivor=1");
        expect(result.failure?.observed).toContain("cleanup-term=0");
        expect(result.failure?.observed).toContain("cleanup-kill=0");
      }
    } finally {
      if (ownedPgid) {
        try { process.kill(-ownedPgid, "SIGKILL"); } catch { /* owned fixture already exited */ }
        await waitForTestProcessGroupExit(ownedPgid);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("records an instant detached-child exit as spawn-failed with its exit status", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-instant-exit-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const result = spawnAttestedFleetLane({
        index: 0,
        laneId: "instant-exit",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: [],
        spawnCommand: "exit 23",
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "instant exit",
        laneClaims: [],
        env: {},
        status: "delegated",
        respawnCount: 0
      }, { darwin: false, readinessMs: 500 });

      expect(result.status).toBe("failed");
      expect(result.failure).toMatchObject({
        code: "spawn-failed",
        expected: "exclusive generation-bound pidfile ownership"
      });
      expect(result.failure?.observed).toContain("exit-status=23");
      expect(readFileSync(result.exitStatusPath!, "utf8").trim()).toBe("23");
      const failedLaneTempPath = buildFleetLaneSpawnEnv(
        {},
        { PATH: process.env.PATH, HOME: tempDir },
        CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
        laneDir
      ).TMPDIR!;
      expect(existsSync(failedLaneTempPath)).toBe(false);
      const summary = summarizeFleetSpawn({
        schemaVersion: 1,
        kind: "serai-fleet-manifest",
        createdAt: "2026-07-12T00:00:00.000Z",
        updatedAt: "2026-07-12T00:00:00.000Z",
        workspaceId: "ws_demo",
        surface: "codex",
        profile: "workstation",
        resourceBudget: {
          profile: "workstation",
          requestedLanes: 1,
          recommendedMaxConcurrent: 1,
          blocked: false,
          launchStaggerMs: 0,
          checkinTimeoutMinutes: 5,
          assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 1 },
          limits: { requested: 1, profile: 1, cpu: 1, memory: 1, existingProcesses: 1 },
          resources: {},
          warnings: []
        },
        plan: {
          kind: "fleet-supervisor-plan.v1",
          generatedAt: "2026-07-12T00:00:00.000Z",
          laneCount: 1,
          waves: [],
          warnings: []
        },
        lanes: [result]
      }, "instant-exit");
      expect(summary).toEqual({
        spawned: false,
        failures: [{ laneId: "instant-exit", failure: result.failure }]
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("provides a writable bounded TMPDIR and removes it when the lane exits", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-lane-tmpdir-"));
    let spawnedPid: number | undefined;
    let laneTempPath: string | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "worktrees-" + "nested-".repeat(10), "lane-a");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const pnpmStoreDir = join(tempDir, "pnpm-store");
      mkdirSync(join(laneDir, "node_modules"), { recursive: true });
      writeFileSync(join(laneDir, "node_modules", ".modules.yaml"), `storeDir: ${pnpmStoreDir}\n`, "utf8");
      const markerPath = join(laneDir, "tmpdir-proof.json");
      const probeScript = [
        'const fs = require("node:fs")',
        'const path = require("node:path")',
        'const probe = path.join(process.env.TMPDIR, "writable")',
        'fs.writeFileSync(probe, "ok")',
        'fs.writeFileSync(process.argv[1], JSON.stringify({ home: process.env.HOME, tmpdir: process.env.TMPDIR, mode: fs.statSync(process.env.TMPDIR).mode & 0o777, writable: fs.readFileSync(probe, "utf8") === "ok" }))',
        'setTimeout(() => {}, 200)'
      ].join(";");
      const result = spawnAttestedFleetLane({
        index: 0,
        laneId: "bounded-tmpdir",
        baseCommit,
        worktreePath: laneDir,
        setupCommands: [],
        spawnCommand: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probeScript)} ${JSON.stringify(markerPath)}`,
        prompt: "prompt",
        model: "stub",
        tier: "test",
        staggerOffsetMs: 0,
        title: "bounded tmpdir",
        laneClaims: [],
        env: {},
        status: "delegated",
        respawnCount: 0
      }, { darwin: false, readinessMs: 500 });
      spawnedPid = result.pid;

      expect(result).toMatchObject({ status: "spawned", pid: expect.any(Number) });
      for (let i = 0; i < 50 && !existsSync(markerPath); i += 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      const proof = JSON.parse(readFileSync(markerPath, "utf8")) as {
        home: string;
        tmpdir: string;
        mode: number;
        writable: boolean;
      };
      laneTempPath = proof.tmpdir;
      expect(proof.home).toBe(join(laneDir, ".serai", "lane-home"));
      expect(readFileSync(join(proof.home, ".npmrc"), "utf8")).toBe(`store-dir=${pnpmStoreDir}\n`);
      expect(proof.mode).toBe(0o700);
      expect(proof.writable).toBe(true);
      expect(proof.tmpdir).not.toContain(laneDir);
      expect(proof.tmpdir).toMatch(/[/\\]sf-[0-9a-f]{24}$/);
      if (process.platform !== "win32") {
        expect(dirname(proof.tmpdir)).toBe("/tmp");
        expect(Buffer.byteLength(proof.tmpdir, "utf8")).toBeLessThan(40);
      }

      for (let i = 0; i < 100 && (!existsSync(result.exitStatusPath!) || existsSync(proof.tmpdir)); i += 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(readFileSync(result.exitStatusPath!, "utf8").trim()).toBe("0");
      expect(existsSync(proof.tmpdir)).toBe(false);
    } finally {
      if (spawnedPid) {
        try {
          process.kill(-spawnedPid, "SIGTERM");
        } catch {
          // The short-lived fixture normally exits before cleanup reaches here.
        }
      }
      if (laneTempPath) rmSync(laneTempPath, { recursive: true, force: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("spawns from an injected stub template and records pids in the manifest", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-stub-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const manifestPath = join(tempDir, "manifest.json");
      const localPlan = buildFleetLocalPlan({
        lanes: lanes.slice(0, 2),
        manifestPath,
        fleetDir: tempDir,
        baseCommit,
        spawnTemplate: "node -e \"require('fs').writeFileSync(process.argv[1] + '/marker.txt', process.argv[2]); setTimeout(() => {}, 5000)\" {laneDir} {prompt}",
        staggerMs: 1,
        model: "stub",
        tier: "test"
      });
      for (const lane of localPlan.lanes) addRegisteredWorktree(repoDir, lane.worktreePath, baseCommit);
      const manifest = buildFleetManifest({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        manifestPath,
        plan: {
          kind: "fleet-supervisor-plan.v1",
          generatedAt: "2026-07-02T00:00:00.000Z",
          profile: "workstation",
          laneCount: 2,
          resourceBudget: {
            profile: "workstation",
            requestedLanes: 2,
            recommendedMaxConcurrent: 2,
            blocked: false,
            launchStaggerMs: 1,
            checkinTimeoutMinutes: 5,
            assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 2 },
            limits: { requested: 2, profile: 2, cpu: 2, memory: 2, existingProcesses: 2 },
            resources: {},
            warnings: []
          },
          lanes: [],
          waves: [],
          warnings: []
        },
        lanes: lanes.slice(0, 2),
        localPlan,
        repoRoot: tempDir,
        sessionId: "sess_fleet_respawn",
        now: "2026-07-02T00:00:00.000Z"
      });
      expect(manifest.sessionId).toBe("sess_fleet_respawn");
      expect(manifest.closeoutMode).toBe("sessionful");
      expect(manifest.lanes.every((lane) => lane.closeoutMode === "sessionless")).toBe(true);
      expect(manifest.lanes.every((lane) => lane.env.SERAI_SESSION_ID === undefined)).toBe(true);
      // skr-p0-0905 SKR-2: a sessionless lane reports the plumbing condition by code. It must never
      // be handed --noSkillReason, which records a verdict it had no session scope to form.
      expect(manifest.lanes.every((lane) => lane.prompt.includes("--skillCloseoutUnavailable no_session_scope"))).toBe(true);
      expect(manifest.lanes.every((lane) => !lane.prompt.includes("--noSkillReason"))).toBe(true);
      expect(manifest.lanes.every((lane) => !lane.prompt.includes("--session sess_fleet_respawn"))).toBe(true);
      const attestedManifest = applyFleetOperatorAttestation(manifest, {
        by: "fleet-test@example.invalid",
        reason: "reviewed custom stub template"
      });
      const staggerSleeps: number[] = [];
      const spawned = spawnFleetLanes(attestedManifest, {
        darwin: false,
        now: "2026-07-02T00:00:01.000Z",
        sleep: (ms) => staggerSleeps.push(ms)
      });
      expect(staggerSleeps).toEqual([0, 1]);
      expect(spawned.lanes.map((lane) => lane.status)).toEqual(["spawned", "spawned"]);
      expect(spawned.lanes.every((lane) => typeof lane.pid === "number")).toBe(true);
      for (const [index, lane] of localPlan.lanes.entries()) {
        const marker = join(lane.worktreePath, "marker.txt");
        for (let i = 0; i < 20 && !existsSync(marker); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(readFileSync(marker, "utf8")).toBe(attestedManifest.lanes[index]?.prompt);
      }
      for (const lane of spawned.lanes) {
        if (lane.pid) process.kill(-lane.pid, "SIGTERM");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["live pid and recent check-in", process.pid, 0, "2026-07-02T00:09:00.000Z", undefined, "live", false, undefined],
    ["live pid but no growth or recent check-in", process.pid, 0, undefined, undefined, "dead", true, "no-log-growth-and-no-hub-checkin"],
    ["live pid with log growth", process.pid, 5, undefined, undefined, "live", false, undefined],
    ["terminal task with live pid", process.pid, 5, "2026-07-02T00:09:00.000Z", "succeeded", "dead", true, "terminal-task-live-pid"],
    ["missing pid with log growth", undefined, 5, "2026-07-02T00:09:00.000Z", undefined, "suspect", false, "pid-not-alive-with-log-growth"]
  ] as const)("classifies liveness: %s", (_name, pid, currentBytes, lastHubCheckInAt, taskStatus, state, dead, reason) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-live-"));
    try {
      const logPath = join(tempDir, "lane.log");
      writeFileSync(logPath, "x".repeat(currentBytes));
      expect(classifyFleetLaneLiveness({
        lane: {
          index: 0,
          laneId: "lane-1",
          baseCommit: "abc123",
          worktreePath: tempDir,
          setupCommands: [],
          spawnCommand: "true",
          prompt: "prompt",
          model: "gpt-5.5",
          tier: "high",
          staggerOffsetMs: 0,
          title: "lane",
          laneClaims: [],
          env: {},
          pid,
          stdoutPath: logPath,
          lastObservedLogBytes: 0,
          lastObservedAt: "2026-07-02T00:00:00.000Z",
          status: "spawned",
          respawnCount: 0
        },
        nowMs: Date.parse("2026-07-02T00:11:00.000Z"),
        lastHubCheckInAt,
        taskStatus,
        staleMinutes: 10,
        worktreeDirty: false
      })).toMatchObject({ state, dead, reason });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("counts stdout and stderr bytes together without double-counting the log alias", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-combined-log-"));
    try {
      const stdoutPath = join(tempDir, "lane.out.log");
      const stderrPath = join(tempDir, "lane.err.log");
      writeFileSync(stdoutPath, "out");
      writeFileSync(stderrPath, "stderr");
      expect(combinedFleetLaneLogBytes({
        logPath: stdoutPath,
        stdoutPath,
        stderrPath
      })).toBe(9);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("filters fleet runtime scratch while preserving real worktree dirt", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-worktree-dirt-"));
    try {
      const { repoDir } = createGitFixture(tempDir);
      const fleetDir = join(repoDir, ".serai", "fleet");
      mkdirSync(fleetDir, { recursive: true });
      writeFileSync(join(fleetDir, "lane.pid"), "123\n");
      writeFileSync(join(fleetDir, "lane.out.log"), "runtime output\n");

      expect(fleetLaneWorktreeIsDirty({ worktreePath: repoDir })).toBe(false);

      writeFileSync(join(repoDir, "source.ts"), "export const dirty = true;\n");
      expect(fleetLaneWorktreeIsDirty({ worktreePath: repoDir })).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed for an existing unverifiable worktree but not a missing path", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-unverifiable-worktree-"));
    try {
      const nonGitDir = join(tempDir, "not-a-worktree");
      mkdirSync(nonGitDir);
      writeFileSync(join(nonGitDir, "delegate-edit.ts"), "export const preserved = true;\n");

      expect(fleetLaneWorktreeIsDirty({ worktreePath: nonGitDir })).toBe(true);
      expect(fleetLaneWorktreeIsDirty({ worktreePath: join(tempDir, "missing") })).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("buildLaneEnv surface keying", () => {
  it("exports the logical session and surface identity for initial spawns and respawns", () => {
    const env = buildLaneEnv({
      workspaceId: "ws_demo",
      sessionId: "sess_fleet_owner",
      surface: "codex",
      taskId: "task_1",
      laneRole: "executor"
    });
    expect(env.SERAI_SESSION_ID).toBe("sess_fleet_owner");
    expect(env.SERAI_SURFACE).toBe("codex");
    expect(env.SERAI_INVOKING_SURFACE).toBe("codex");
    expect(env.SERAI_TASK_ID).toBe("task_1");
    expect(env.SERAI_LANE_ROLE).toBe("executor");
    expect(buildFleetLaneSpawnEnv(env, {}).SERAI_SESSION_ID).toBe("sess_fleet_owner");
  });

  it("omits both surface variables when the lane has no surface", () => {
    const env = buildLaneEnv({ workspaceId: "ws_demo" });
    expect(env).not.toHaveProperty("SERAI_SURFACE");
    expect(env).not.toHaveProperty("SERAI_INVOKING_SURFACE");
    expect(env).not.toHaveProperty("SERAI_SESSION_ID");
  });
});

function laneFixture(overrides: Partial<FleetManifest["lanes"][number]> = {}): FleetManifest["lanes"][number] {
  return {
    index: 0,
    laneId: "lane-a",
    baseCommit: "abc123",
    worktreePath: "/tmp/serai/lane-a",
    setupCommands: [],
    spawnCommand: "codex exec prompt",
    prompt: "prompt",
    model: "gpt-5.6-sol",
    tier: "high",
    staggerOffsetMs: 0,
    title: "Lane A",
    closeoutMode: "sessionless",
    laneClaims: [],
    env: {},
    status: "planned",
    respawnCount: 0,
    ...overrides
  };
}

function manifestFixture(lanes: FleetManifest["lanes"]): FleetManifest {
  return {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T00:00:00.000Z",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    closeoutMode: "sessionless",
    profile: "manual",
    fanOutGroupId: "fog-reset",
    resourceBudget: {
      profile: "manual",
      requestedLanes: lanes.length,
      recommendedMaxConcurrent: 2,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 5,
      assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 2 },
      limits: { requested: 2, profile: 2, cpu: 2, memory: 2, existingProcesses: 2 },
      resources: {},
      warnings: []
    },
    plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-18T00:00:00.000Z", laneCount: lanes.length, waves: [], warnings: [] },
    lanes
  };
}

describe("buildFleetHostInspectionEnv", () => {
  const parentEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/avenox",
    LANG: "C.UTF-8",
    SERAI_AGENT_TOKEN: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
    SUPABASE_SERVICE_ROLE_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
  } satisfies NodeJS.ProcessEnv;

  it("creates nothing inside the worktree it is scoped to", () => {
    const worktreePath = mkdtempSync(join(tmpdir(), "serai-inspection-env-"));
    let env: NodeJS.ProcessEnv | undefined;
    try {
      const before = readdirSync(worktreePath).sort();

      env = buildFleetHostInspectionEnv(parentEnv, worktreePath);

      expect(readdirSync(worktreePath).sort()).toEqual(before);
      expect(existsSync(join(worktreePath, ".serai"))).toBe(false);
      expect(env.HOME).not.toContain(worktreePath);
      expect(env.TMPDIR).not.toContain(worktreePath);
      expect(existsSync(env.HOME!)).toBe(true);
      expect(existsSync(env.TMPDIR!)).toBe(true);
    } finally {
      if (env?.HOME) rmSync(dirname(env.HOME), { recursive: true, force: true });
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("keeps the utility env's scrubbing while moving HOME and TMPDIR out of the worktree", () => {
    const worktreePath = mkdtempSync(join(tmpdir(), "serai-inspection-env-"));
    let inspection: NodeJS.ProcessEnv | undefined;
    try {
      inspection = buildFleetHostInspectionEnv(parentEnv, worktreePath);
      const utility = buildFleetHostUtilityEnv(parentEnv, worktreePath);

      expect(Object.keys(inspection).sort()).toEqual(Object.keys(utility).sort());
      expect(inspection).not.toHaveProperty("SUPABASE_SERVICE_ROLE_KEY");
      expect(inspection.PATH).toBe(parentEnv.PATH);
      expect(inspection.TMP).toBe(inspection.TMPDIR);
      expect(inspection.TEMP).toBe(inspection.TMPDIR);
      expect(utility.HOME).toBe(join(worktreePath, ".serai", "lane-home"));
      expect(inspection.HOME).not.toBe(utility.HOME);
      if (process.platform !== "win32") {
        expect(dirname(dirname(inspection.TMPDIR!))).toBe("/tmp");
        expect(Buffer.byteLength(inspection.TMPDIR!, "utf8")).toBeLessThan(40);
      }
    } finally {
      if (inspection?.HOME) rmSync(dirname(inspection.HOME), { recursive: true, force: true });
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  // The scratch root lives in the SHARED temp root and its name is a deterministic hash of the
  // worktree path, so on a multi-user host it is guessable and pre-creatable. HOME is the sharp
  // end: every git child of the inspection reads `$HOME/.gitconfig`, which can point
  // `core.fsmonitor` at an executable. Creating it must therefore fail closed on anything the
  // current user does not exclusively own.
  it.runIf(process.platform !== "win32")("refuses a scratch root that is group- or world-accessible", () => {
    const worktreePath = mkdtempSync(join(tmpdir(), "serai-inspection-env-"));
    let inspectionRoot: string | undefined;
    try {
      inspectionRoot = dirname(buildFleetHostInspectionEnv(parentEnv, worktreePath).HOME!);
      rmSync(inspectionRoot, { recursive: true, force: true });
      mkdirSync(inspectionRoot, { recursive: true });
      chmodSync(inspectionRoot, 0o777);

      expect(() => buildFleetHostInspectionEnv(parentEnv, worktreePath))
        .toThrow(/refusing fleet private directory .*-ro/);
      // The guard is permanent — nothing reclaims a scratch root left behind by another uid — so
      // the message has to carry the remedy or the lane is simply unpinnable with no way out.
      expect(() => buildFleetHostInspectionEnv(parentEnv, worktreePath))
        .toThrow(/Remove it \(or re-run as the user that owns it\) and retry\./);
    } finally {
      if (inspectionRoot) rmSync(inspectionRoot, { recursive: true, force: true });
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("refuses a scratch HOME that has been replaced by a symlink", () => {
    const worktreePath = mkdtempSync(join(tmpdir(), "serai-inspection-env-"));
    const plantedHome = mkdtempSync(join(tmpdir(), "serai-inspection-planted-"));
    let inspectionRoot: string | undefined;
    try {
      const scopedHome = buildFleetHostInspectionEnv(parentEnv, worktreePath).HOME!;
      inspectionRoot = dirname(scopedHome);
      rmSync(scopedHome, { recursive: true, force: true });
      symlinkSync(plantedHome, scopedHome);

      expect(() => buildFleetHostInspectionEnv(parentEnv, worktreePath))
        .toThrow(/refusing fleet private directory/);
    } finally {
      if (inspectionRoot) rmSync(inspectionRoot, { recursive: true, force: true });
      rmSync(plantedHome, { recursive: true, force: true });
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });
});

describe("ensureFleetNodeShim", () => {
  it.runIf(process.platform !== "win32")("refuses a planted shim-directory symlink without touching its target", () => {
    const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-node-shim-worktree-"));
    const outside = mkdtempSync(join(tmpdir(), "serai-fleet-node-shim-outside-"));
    try {
      mkdirSync(join(worktree, ".serai", "lane-home"), { recursive: true, mode: 0o700 });
      symlinkSync(outside, fleetNodeShimDir(worktree));

      expect(() => ensureFleetNodeShim(
        { execPath: "/opt/serai-test-node/bin/node", modules: "127" },
        worktree
      )).toThrow(/refusing fleet private directory/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("refuses a planted lane-home npmrc symlink without touching its target", () => {
    const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-npmrc-worktree-"));
    const outside = join(mkdtempSync(join(tmpdir(), "serai-fleet-npmrc-outside-")), "npmrc");
    try {
      mkdirSync(join(worktree, "node_modules"), { recursive: true });
      writeFileSync(join(worktree, "node_modules", ".modules.yaml"), "storeDir: /tmp/serai-test-store\n");
      mkdirSync(join(worktree, ".serai", "lane-home"), { recursive: true, mode: 0o700 });
      writeFileSync(outside, "outside-content\n");
      symlinkSync(outside, join(worktree, ".serai", "lane-home", ".npmrc"));

      expect(() => buildFleetHostUtilityEnv({}, worktree)).toThrow(/refusing fleet lane \.npmrc symlink/);
      expect(readFileSync(outside, "utf8")).toBe("outside-content\n");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(dirname(outside), { recursive: true, force: true });
    }
  });

  // B-FLEET-LANEHOME-HARDEN adversarial matrix: every path below the worktree root is lane-writable,
  // so each component the conductor walks through can be planted, not only the leaf directory.
  describe.runIf(process.platform !== "win32")("lane-planted lane-home paths", () => {
    const runtime = { execPath: "/opt/serai-test-node/bin/node", modules: "127" };
    const entryExists = (path: string): boolean => {
      try {
        lstatSync(path);
        return true;
      } catch {
        return false;
      }
    };

    it.each([
      [".serai", ".serai"],
      ["lane-home", join(".serai", "lane-home")]
    ])("refuses a planted %s symlink above the shim without writing through it", (_name, component) => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-shim-component-"));
      const outside = mkdtempSync(join(tmpdir(), "serai-fleet-shim-component-outside-"));
      try {
        mkdirSync(dirname(join(worktree, component)), { recursive: true });
        symlinkSync(outside, join(worktree, component));

        expect(() => ensureFleetNodeShim(runtime, worktree))
          .toThrow(/refusing fleet private directory .*every worktree path component must be a real directory/);
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("refuses a lane home planted as a symlink before writing .npmrc through it", () => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-home-symlink-"));
      const outside = mkdtempSync(join(tmpdir(), "serai-fleet-home-symlink-outside-"));
      try {
        mkdirSync(join(worktree, "node_modules"), { recursive: true });
        writeFileSync(join(worktree, "node_modules", ".modules.yaml"), "storeDir: /tmp/serai-test-store\n");
        mkdirSync(join(worktree, ".serai"), { recursive: true });
        symlinkSync(outside, join(worktree, ".serai", "lane-home"));

        expect(() => buildFleetHostUtilityEnv({}, worktree))
          .toThrow(/refusing fleet private directory .*every worktree path component must be a real directory/);
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("does not create a file through a dangling lane-home .npmrc symlink", () => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-npmrc-dangling-"));
      const outside = mkdtempSync(join(tmpdir(), "serai-fleet-npmrc-dangling-outside-"));
      const target = join(outside, "created-by-the-conductor");
      try {
        mkdirSync(join(worktree, "node_modules"), { recursive: true });
        writeFileSync(join(worktree, "node_modules", ".modules.yaml"), "storeDir: /tmp/serai-test-store\n");
        mkdirSync(join(worktree, ".serai", "lane-home"), { recursive: true, mode: 0o700 });
        symlinkSync(target, join(worktree, ".serai", "lane-home", ".npmrc"));

        expect(() => buildFleetHostUtilityEnv({}, worktree)).toThrow(/refusing fleet lane \.npmrc symlink/);
        expect(entryExists(target)).toBe(false);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("refuses a lane-home tmp symlink instead of pointing the host utility's TMPDIR through it", () => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-home-tmp-"));
      const outside = mkdtempSync(join(tmpdir(), "serai-fleet-home-tmp-outside-"));
      try {
        mkdirSync(join(worktree, ".serai", "lane-home"), { recursive: true, mode: 0o700 });
        symlinkSync(outside, join(worktree, ".serai", "lane-home", "tmp"));

        expect(() => buildFleetHostUtilityEnv({}, worktree))
          .toThrow(/refusing fleet private directory .*every worktree path component must be a real directory/);
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it.each([
      ["the lane home", join(".serai", "lane-home")],
      ["the shim directory", join(".serai", "lane-home", ".node-shim")]
    ])("refuses %s when it grants group or other access", (_name, relativeDir) => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-home-mode-"));
      try {
        mkdirSync(join(worktree, relativeDir), { recursive: true, mode: 0o700 });
        chmodSync(join(worktree, relativeDir), 0o755);

        expect(() => ensureFleetNodeShim(runtime, worktree)).toThrow(/no group or other access/);
        expect(entryExists(join(fleetNodeShimDir(worktree), "node"))).toBe(false);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
      }
    });

    it("prunes stale staging symlinks and unrelated entries without following them, keeping only a live stage", () => {
      const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-shim-prune-"));
      const outside = mkdtempSync(join(tmpdir(), "serai-fleet-shim-prune-outside-"));
      try {
        const dir = ensureFleetNodeShim(runtime, worktree);
        const victimFile = join(outside, "victim");
        writeFileSync(victimFile, "victim\n");
        const victimDir = join(outside, "victim-dir");
        mkdirSync(victimDir);
        writeFileSync(join(victimDir, "keep"), "keep\n");
        const epoch = new Date(0);
        // Stale stages (older than this process) that point outside: only the links may go.
        for (const [name, target] of [[".node.1.deadbeef", victimFile], [".node.2.cafe", victimDir]] as const) {
          symlinkSync(target, join(dir, name));
          lutimesSync(join(dir, name), epoch, epoch);
        }
        // A stage written after this process started may belong to a concurrent conductor.
        const live = `.node.${process.pid}.0123abcd`;
        symlinkSync("/opt/serai-test-node-live/bin/node", join(dir, live));
        // B-SEC-NODE-SHIM-ENTRIES: the shim dir leads lane and gate PATH and is lane-writable, so it
        // holds the pinned node alone; an entry that is not a staging name goes too.
        writeFileSync(join(dir, ".node.bak"), "operator note\n");
        utimesSync(join(dir, ".node.bak"), epoch, epoch);

        ensureFleetNodeShim({ execPath: "/opt/serai-test-node-b/bin/node", modules: "141" }, worktree);

        expect(readdirSync(dir).sort()).toEqual([live, "node"].sort());
        expect(readFileSync(victimFile, "utf8")).toBe("victim\n");
        expect(readdirSync(victimDir)).toEqual(["keep"]);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it("exposes only the pinned node inside the ignored lane home and re-points it when the runtime changes", () => {
    const worktree = mkdtempSync(join(tmpdir(), "serai-fleet-node-shim-"));
    try {
      const first = ensureFleetNodeShim({ execPath: "/opt/serai-test-node-a/bin/node", modules: "127" }, worktree);
      expect(first).toBe(join(resolve(worktree), ".serai", "lane-home", ".node-shim"));
      expect(first).toBe(fleetNodeShimDir(worktree));
      expect(readdirSync(first)).toEqual(["node"]);
      expect(readlinkSync(join(first, "node"))).toBe("/opt/serai-test-node-a/bin/node");
      expect(statSync(first).mode & 0o777).toBe(0o700);

      const staleStage = join(first, ".node.1.0123456789abcdef");
      writeFileSync(staleStage, "stale");
      const old = new Date(0);
      utimesSync(staleStage, old, old);

      expect(ensureFleetNodeShim({ execPath: "/opt/serai-test-node-a/bin/node", modules: "127" }, worktree)).toBe(first);
      expect(existsSync(staleStage)).toBe(false);
      ensureFleetNodeShim({ execPath: "/opt/serai-test-node-b/bin/node", modules: "141" }, worktree);
      expect(readlinkSync(join(first, "node"))).toBe("/opt/serai-test-node-b/bin/node");
      expect(readdirSync(first)).toEqual(["node"]);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("runs a provisioned lane under the pinned node without shadowing tools installed beside it", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-spawn-node-pin-"));
    let pid: number | undefined;
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      // The provisioned runtime's bin dir also carries a sibling tool (pnpm, codex, npm in
      // an nvm or Homebrew prefix); the operator's own copy of that tool must still win.
      const runtimeBin = join(tempDir, "runtime-bin");
      writeTestExecutable(join(runtimeBin, "node"), "#!/bin/sh\nprintf pinned-node > node-probe.txt\n");
      writeTestExecutable(join(runtimeBin, "serai-sibling-probe"), "#!/bin/sh\nprintf runtime-sibling\n");
      const operatorBin = join(tempDir, "operator-bin");
      writeTestExecutable(join(operatorBin, "serai-sibling-probe"), "#!/bin/sh\nprintf operator-sibling\n");
      const lane = withProcessEnv({ PATH: `${operatorBin}:${process.env.PATH ?? ""}` }, () => spawnAttestedFleetLane(
        laneFixture({
          laneId: "lane-node-pin",
          baseCommit,
          worktreePath: laneDir,
          spawnCommand: "node; serai-sibling-probe > sibling-probe.txt",
          nodeRuntime: { execPath: join(runtimeBin, "node"), modules: "127" }
        }),
        // This lane exits almost immediately, so readiness must observe its whole process group
        // exit with status 0. The 250 ms production window loses that race on a loaded host.
        { darwin: false, readinessMs: 5000 }
      ));
      pid = lane.pid;
      expect(lane.status).toBe("spawned");
      const nodeProbe = join(laneDir, "node-probe.txt");
      const siblingProbe = join(laneDir, "sibling-probe.txt");
      expect(await waitForTestFiles([nodeProbe, siblingProbe])).toBe(true);
      await waitForTestProcessGroupExit(lane.pid!);
      expect(readFileSync(nodeProbe, "utf8")).toBe("pinned-node");
      expect(readFileSync(siblingProbe, "utf8")).toBe("operator-sibling");
    } finally {
      if (pid && testProcessGroupIsAlive(pid)) process.kill(-pid, "SIGTERM");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("buildFleetLaneSpawnEnv", () => {
  it("puts only the pinned-Node shim dir ahead of an incompatible inherited runtime", () => {
    const shimDir = fleetNodeShimDir("/tmp/test-lane");
    const env = buildFleetLaneSpawnEnv(
      {},
      { HOME: "/tmp/test-home", PATH: "/wrong-node:/usr/bin" },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/test-lane",
      "/tmp/test-lane/tmp",
      "/tmp/test-lane/home",
      shimDir
    );
    expect(env.PATH).toBe(`${shimDir}:/wrong-node:/usr/bin`);
  });

  it("leaves PATH exactly as inherited for a lane provisioned before runtimes were recorded", () => {
    const env = buildFleetLaneSpawnEnv(
      {},
      { HOME: "/tmp/test-home", PATH: "/wrong-node:/usr/bin" },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/test-lane",
      "/tmp/test-lane/tmp",
      "/tmp/test-lane/home"
    );
    expect(env.PATH).toBe("/wrong-node:/usr/bin");
  });

  it("sets PATH to the shim dir alone, with no empty entry, when nothing was inherited", () => {
    const shimDir = fleetNodeShimDir("/tmp/test-lane");
    const env = buildFleetLaneSpawnEnv(
      {},
      { HOME: "/tmp/test-home" },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/test-lane",
      "/tmp/test-lane/tmp",
      "/tmp/test-lane/home",
      shimDir
    );
    expect(env.PATH).toBe(shimDir);
  });

  it("matches the complete probe-child environment to the Codex provider manifest", () => {
    const parentEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/avenox",
      LANG: "C.UTF-8",
      NO_COLOR: "1",
      FORCE_COLOR: "3",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
      SERAI_AGENT_TOKEN: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      KEEP: "must-not-inherit",
      SUPABASE_SERVICE_ROLE_KEY: "svc-role-token",
      SERAI_ENCRYPTION_STRICT: "1",
      SERAI_STORE_MODE: "supabase",
      SERAI_RUNTIME_MODE: "demo"
    } satisfies NodeJS.ProcessEnv;
    const worktreePath = "/tmp/serai/worktrees/lane-a";
    const env = buildFleetLaneSpawnEnv(
      { SERAI_WORKSPACE_ID: "ws_demo", SERAI_TASK_ID: "task_1" },
      parentEnv,
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      worktreePath
    );
    const expectedNames = Object.keys(env).sort();
    expect(expectedNames).toEqual([
      "CODEX_HOME",
      "HOME",
      "LANG",
      "NO_COLOR",
      "PATH",
      "SERAI_AGENT_TOKEN",
      "SERAI_TASK_ID",
      "SERAI_WORKSPACE_ID",
      "TEMP",
      "TMP",
      "TMPDIR",
      "__CF_USER_TEXT_ENCODING"
    ]);
    expect(env.HOME).toBe(join(worktreePath, ".serai", "lane-home"));
    expect(env.TMP).toBe(env.TMPDIR);
    expect(env.TEMP).toBe(env.TMPDIR);
    expect(env.TMPDIR).not.toBe(join(env.HOME!, "tmp"));
    expect(env.TMPDIR).not.toContain(worktreePath);
    expect(env.TMPDIR).toMatch(/[/\\]sf-[0-9a-f]{24}$/);
    if (process.platform !== "win32") {
      expect(dirname(env.TMPDIR!)).toBe("/tmp");
      expect(Buffer.byteLength(env.TMPDIR!, "utf8")).toBeLessThan(40);
    }
    expect(env.CODEX_HOME).toBe("/Users/avenox/.codex");
    const probe = spawnSync("/usr/bin/env", [
      "-i",
      ...Object.entries(env).map(([name, value]) => `${name}=${value ?? ""}`),
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"
    ], { encoding: "utf8" });
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual(expectedNames);
  });

  it("keeps deeply nested worktrees on distinct bounded lane temp paths", () => {
    const deepRoot = join("/tmp", "serai-fleet-" + "nested-".repeat(20));
    const firstWorktree = join(deepRoot, "lane-a");
    const secondWorktree = join(deepRoot, "lane-b");
    const first = buildFleetLaneSpawnEnv(
      {},
      { PATH: "/usr/bin:/bin", HOME: join(deepRoot, "fixture-home") },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      firstWorktree
    );
    const second = buildFleetLaneSpawnEnv(
      {},
      { PATH: "/usr/bin:/bin", HOME: join(deepRoot, "fixture-home") },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      secondWorktree
    );

    expect(first.HOME).toBe(join(firstWorktree, ".serai", "lane-home"));
    expect(first.TMPDIR).not.toBe(second.TMPDIR);
    expect(first.TMPDIR).toMatch(/[/\\]sf-[0-9a-f]{24}$/);
    expect(second.TMPDIR).toMatch(/[/\\]sf-[0-9a-f]{24}$/);
    if (process.platform !== "win32") {
      expect(Buffer.byteLength(first.TMPDIR!, "utf8")).toBeLessThan(40);
      expect(Buffer.byteLength(first.HOME!, "utf8")).toBeGreaterThan(150);
    }
  });

  it("removes every named denylist canary and unrelated credential-shaped parent variable", () => {
    const parentEnv = Object.fromEntries(
      FLEET_PERMISSION_SKIPPED_ENV_DENYLIST.map((name) => [name, `FAKE_${name}_VALUE`])
    ) as NodeJS.ProcessEnv;
    parentEnv.PATH = "/usr/bin:/bin";
    parentEnv.UNRELATED_PROVIDER_PRIVATE_KEY = "FAKE_PRIVATE_KEY_VALUE";
    parentEnv.SERAI_HUB_TOKEN = "jwt_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    parentEnv.SERAI_AGENT_TOKEN = "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const env = buildFleetLaneSpawnEnv(
      {},
      parentEnv,
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/serai/worktrees/lane-a"
    );
    for (const name of FLEET_PERMISSION_SKIPPED_ENV_DENYLIST) expect(env).not.toHaveProperty(name);
    expect(env).not.toHaveProperty("UNRELATED_PROVIDER_PRIVATE_KEY");
    expect(env.SERAI_HUB_TOKEN).toBe("jwt_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    expect(env).not.toHaveProperty("SERAI_AGENT_TOKEN");
  });

  // G083 (triage-0821): the wrapping-key family ends in neither KEY/TOKEN/SECRET/
  // PASSWORD/CREDENTIALS, so an unlisted `*_KEK`/`*_DEK` name matched the credential-name
  // regex nowhere and travelled into the lane by name alone.
  it.each(["OTHER_MASTER_KEK", "TENANT_ROW_DEK"])(
    "refuses %s as a child variable by shape, not just by denylist entry",
    (name) => {
      expect(() => buildFleetLaneSpawnEnv(
        { [name]: "FAKE_TEST_CREDENTIAL_VALUE" },
        { PATH: "/usr/bin:/bin" },
        CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
        "/tmp/serai/worktrees/lane-a"
      )).toThrow(new RegExp(`refused denied permission-skipped child variable ${name}`));
    }
  );

  it.each(["OTHER_MASTER_KEK", "TENANT_ROW_DEK"])(
    "strips %s from an inherited compatibility parent env",
    (name) => {
      const env = buildFleetLaneSpawnEnv(
        {},
        { HOME: "/Users/avenox", PATH: "/usr/bin:/bin", KEEP: "yes", [name]: "FAKE_TEST_CREDENTIAL_VALUE" },
        compatibilityFleetLaneEnvironmentManifest("other"),
        "/tmp/serai/worktrees/lane-a"
      );
      expect(env).not.toHaveProperty(name);
      expect(env.KEEP).toBe("yes");
    }
  );

  it("rejects a denied variable even when a tampered lane env tries to add it explicitly", () => {
    expect(() => buildFleetLaneSpawnEnv(
      { SUPABASE_SERVICE_ROLE_KEY: "FAKE_SERVICE_ROLE_VALUE" },
      { PATH: "/usr/bin:/bin" },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/serai/worktrees/lane-a"
    )).toThrow(/refused denied permission-skipped child variable SUPABASE_SERVICE_ROLE_KEY/);
  });

  it("keeps unknown-provider inheritance explicit while still stripping credentials", () => {
    const parentEnv = {
      HOME: "/Users/avenox",
      PATH: "/usr/bin:/bin",
      KEEP: "yes",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      SERAI_SESSION_ID: "sess_parent",
      CLAUDE_CODE_SESSION_ID: "claude_parent",
      CODEX_THREAD_ID: "codex_parent",
      CODEX_SESSION_ID: "codex_process_parent",
      OTHER_API_KEY: "FAKE_OTHER_KEY"
    };
    const manifest = compatibilityFleetLaneEnvironmentManifest("other");
    expect(manifest).toMatchObject({ parentMode: "compatibility-inherit", home: "inherit-compatibility" });
    expect(buildFleetLaneSpawnEnv(
      {},
      parentEnv,
      manifest,
      "/tmp/serai/worktrees/lane-a"
    )).toEqual({
      HOME: "/Users/avenox",
      KEEP: "yes",
      PATH: "/usr/bin:/bin",
    });
  });

  it("records host-enforcement gaps and exercises file plus loopback network exfiltration canaries", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-exfil-canary-"));
    const worktreePath = join(tempDir, "lane");
    const outsidePath = join(tempDir, "outside-lane.txt");
    mkdirSync(worktreePath);
    writeFileSync(outsidePath, "FAKE_OUTSIDE_LANE_CANARY");
    const env = buildFleetLaneSpawnEnv(
      {},
      { PATH: process.env.PATH, HOME: tempDir },
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      worktreePath
    );
    const fileProbe = spawnSync(
      process.execPath,
      ["-e", "require('node:fs').accessSync(process.argv[1]); process.stdout.write('host-unenforced')", outsidePath],
      { cwd: worktreePath, encoding: "utf8", env }
    );
    expect(fileProbe.stdout).toBe("host-unenforced");
    expect(CODEX_LANE_PROVIDER_ADAPTER.environmentManifest.filesystemPolicy).toBe("cwd-and-home-scoped-host-unenforced");

    const server = createServer((socket) => socket.end("ok"));
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("loopback canary server did not expose a port");
    const networkProbe = spawn(
      process.execPath,
      ["-e", "const s=require('node:net').connect(Number(process.argv[1]),'127.0.0.1',()=>{process.stdout.write('host-unenforced');s.end()});s.on('error',()=>process.exit(2))", String(address.port)],
      { cwd: worktreePath, env, stdio: ["ignore", "pipe", "pipe"] }
    );
    let networkStdout = "";
    networkProbe.stdout?.on("data", (chunk: Buffer) => { networkStdout += chunk.toString("utf8"); });
    const networkExit = await new Promise<number | null>((resolveExit) => networkProbe.once("exit", resolveExit));
    server.close();
    expect(networkExit).toBe(0);
    expect(networkStdout).toBe("host-unenforced");
    expect(CODEX_LANE_PROVIDER_ADAPTER.environmentManifest.networkPolicy).toBe("host-unenforced");
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps Claude on a provider-specific allowlist with explicit HOME compatibility", () => {
    expect(CLAUDE_LANE_PROVIDER_ADAPTER.environmentManifest).toMatchObject({
      provider: "claude",
      parentMode: "allowlist",
      home: "inherit-compatibility"
    });
  });

  it("lists exactly the known session-local toggles", () => {
    expect([...FLEET_LANE_SCRUBBED_ENV_VARS]).toEqual([
      "SERAI_SESSION_ID",
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "CODEX_SESSION_ID",
      "SERAI_ENCRYPTION_STRICT",
      "SERAI_STORE_MODE",
      "SERAI_RUNTIME_MODE"
    ]);
  });
});

// A lane that inherits the parent's store path has to read it the way the parent does. The scrub
// keeps the parent's session-local store mode out (a hook-forced mirror), but a sqlite mode is how
// the file is read: given the path alone the runtime plans a JSONL journal over the sqlite file
// and fails parsing its header. Same rule as the governed auto-invoke env (bbbc1d0e8).
describe("fleet lane store mode", () => {
  const compatibility = compatibilityFleetLaneEnvironmentManifest("custom-provider");
  const parent = { PATH: "/usr/bin:/bin", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/serai-hub/store.sqlite" };

  it("keeps a sqlite mode next to the store path a lane inherits", () => {
    const env = buildFleetLaneSpawnEnv({}, parent, compatibility, "/tmp/serai/worktrees/lane-a");
    expect(env).toMatchObject({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/serai-hub/store.sqlite" });
  });

  it.each(["mirror", "jsonl", "", "Sqlite"])("still drops a %j store mode", (mode) => {
    const env = buildFleetLaneSpawnEnv(
      {},
      { ...parent, SERAI_STORE_MODE: mode, SERAI_STORE_PATH: "/tmp/serai-hub/store.jsonl" },
      compatibility,
      "/tmp/serai/worktrees/lane-a"
    );
    expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(env.SERAI_STORE_PATH).toBe("/tmp/serai-hub/store.jsonl");
  });

  it("never pairs the parent's sqlite mode with a different store path the lane sets itself", () => {
    const env = buildFleetLaneSpawnEnv({ SERAI_STORE_PATH: "/tmp/lane/store.jsonl" }, parent, compatibility, "/tmp/serai/worktrees/lane-a");
    expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(env.SERAI_STORE_PATH).toBe("/tmp/lane/store.jsonl");
  });

  it("restores nothing when the parent has a sqlite mode but no store path", () => {
    const env = buildFleetLaneSpawnEnv({}, { PATH: "/usr/bin:/bin", SERAI_STORE_MODE: "sqlite" }, compatibility, "/tmp/serai/worktrees/lane-a");
    expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(env).not.toHaveProperty("SERAI_STORE_PATH");
  });

  it("keeps a store mode the lane env sets itself", () => {
    const env = buildFleetLaneSpawnEnv({ SERAI_STORE_MODE: "mirror" }, parent, compatibility, "/tmp/serai/worktrees/lane-a");
    expect(env.SERAI_STORE_MODE).toBe("mirror");
  });

  // End to end through the built CLI: a lane given this env reads the parent's sqlite store
  // instead of failing on its header.
  it("lets a lane's CLI open the parent's sqlite store", () => {
    const entry = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
    expect(existsSync(entry), "Build core, MCP and CLI before this test").toBe(true);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-fleet-lane-sqlite-")));
    try {
      const store = join(root, "store.sqlite");
      const host = { PATH: process.env.PATH ?? "", HOME: root, NO_COLOR: "1", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: store };
      spawnSync(process.execPath, [entry, "receipts", "--json"], {
        cwd: root, env: { ...host, SERAI_SQLITE_CREATE_IF_MISSING: "1" }, encoding: "utf8", timeout: 60_000
      });
      expect(readFileSync(store).subarray(0, 15).toString("latin1"), "the parent created a sqlite store").toBe("SQLite format 3");

      // The lane must get the parent's answer from the same store, whatever that answer is (in this
      // unbound temp dir it is a scope refusal), not a failure reading the file.
      const run = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [entry, "receipts", "--json"], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
      const parentRun = run(host);
      const laneRun = run(buildFleetLaneSpawnEnv({}, host, compatibility, root));
      const output = `${laneRun.stderr}${laneRun.stdout}`;
      expect(output).not.toMatch(/is not valid JSON|SQLite for/);
      const parentAnswer = JSON.parse(parentRun.stdout) as { error?: { code?: string } };
      expect(() => JSON.parse(laneRun.stdout), output.slice(0, 300)).not.toThrow();
      expect(JSON.parse(laneRun.stdout)).toEqual(parentAnswer);
      expect(laneRun.status).toBe(parentRun.status);
      expect(readFileSync(store).subarray(0, 15).toString("latin1")).toBe("SQLite format 3");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("does not restore a mode the lane's own manifest denies", () => {
    const denying = { ...compatibility, deniedEnv: [...compatibility.deniedEnv, "SERAI_STORE_MODE"] };
    const env = buildFleetLaneSpawnEnv({}, parent, denying, "/tmp/serai/worktrees/lane-a");
    expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(env.SERAI_STORE_PATH).toBe(parent.SERAI_STORE_PATH);
  });

  // The restore must not become a second way for a lane to choose its store or scope.
  it("restores only the store mode: nothing else scrubbed or withheld comes back with it", () => {
    const env = buildFleetLaneSpawnEnv(
      {},
      {
        ...parent,
        SERAI_SESSION_ID: "session-parent",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ENCRYPTION_STRICT: "1",
        SERAI_HOST_ENV_FILE: "/tmp/serai-hub/host.env"
      },
      compatibility,
      "/tmp/serai/worktrees/lane-a"
    );
    expect(env.SERAI_STORE_MODE).toBe("sqlite");
    for (const name of [...FLEET_LANE_SCRUBBED_ENV_VARS, ...FLEET_LANE_WITHHELD_ENV_VARS]) {
      if (name !== "SERAI_STORE_MODE") expect(env, name).not.toHaveProperty(name);
    }
  });

  it("does not hand the parent's sqlite mode to an allowlisted lane that names another store", () => {
    const env = buildFleetLaneSpawnEnv(
      { SERAI_STORE_PATH: "/tmp/lane/other.sqlite" },
      parent,
      CODEX_LANE_PROVIDER_ADAPTER.environmentManifest,
      "/tmp/serai/worktrees/lane-a"
    );
    expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(env.SERAI_STORE_PATH).toBe("/tmp/lane/other.sqlite");
  });

  it("gives an allowlisted lane neither the store path nor the mode", () => {
    for (const adapter of [CODEX_LANE_PROVIDER_ADAPTER, CLAUDE_LANE_PROVIDER_ADAPTER]) {
      const env = buildFleetLaneSpawnEnv({}, parent, adapter.environmentManifest, "/tmp/serai/worktrees/lane-a");
      expect(env).not.toHaveProperty("SERAI_STORE_PATH");
      expect(env).not.toHaveProperty("SERAI_STORE_MODE");
    }
  });
});

describe("dangerous fleet launch operator attestation", () => {
  const dangerousLane = laneFixture({
    laneId: "dangerous-lane",
    spawnCommand: ": '--dangerously-bypass-hook-trust'; printf attested; sleep 0.1"
  });

  it("fails closed with a typed error before touching the worktree when attestation is absent", () => {
    try {
      spawnFleetLaneAtBoundary(dangerousLane, { darwin: false });
      throw new Error("expected spawn to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(FleetOperatorAttestationRequiredError);
      expect(error).toMatchObject({ code: "fleet_operator_attestation_required" });
      expect(String(error)).toMatch(/operatorAttestation \{by, reason\}/);
    }
  });

  it("rejects a structurally present but empty direct-spawn attestation", () => {
    expect(() => spawnFleetLaneAtBoundary(dangerousLane, {
      darwin: false,
      operatorAttestation: { by: "", reason: "" }
    })).toThrow(/fleet spawn operatorAttestation must contain non-empty by and reason fields/);
  });

  it("requires attestation for custom templates even when shell composition hides the dangerous flag", () => {
    const lanes = [{
      instructions: "run a quoted custom Codex lane",
      laneClaims: [],
      laneRole: "executor",
      metadata: { laneId: "quoted-custom" }
    }];
    const manifestPath = "/tmp/serai/manifest.json";
    const plan = buildFleetPlan({
      lanes,
      profile: "manual",
      resources: {
        cpuCount: 8,
        totalMemoryBytes: 16 * 1024 ** 3,
        freeMemoryBytes: 8 * 1024 ** 3,
        loadAverage1m: 0,
        existingCodexProcesses: 0,
        existingFleetLaneProcesses: 0,
        providerMaxConcurrent: 8
      },
      manifestPath,
      now: "2026-08-14T00:00:00.000Z"
    });
    const localPlan = buildFleetLocalPlan({
      lanes,
      manifestPath,
      fleetDir: "/tmp/serai/worktrees",
      baseCommit: "abc123",
      styleContractMode: "off",
      spawnTemplate: "codex exec --dangerously''-bypass-approvals-and-sandbox {prompt}"
    });
    const manifest = buildFleetManifest({
      workspaceId: "ws_demo",
      surface: "codex",
      plan,
      lanes,
      manifestPath,
      localPlan,
      repoRoot: "/tmp/serai",
      now: "2026-08-14T00:00:00.000Z"
    });

    expect(isDangerousFleetSpawnCommand(manifest.lanes[0]!.spawnCommand)).toBe(false);
    expect(localPlan.lanes[0]).toMatchObject({ spawnTemplateProvenance: "custom" });
    expect(manifest.lanes[0]).toMatchObject({ spawnTemplateProvenance: "custom" });
    expect(() => applyFleetOperatorAttestation(manifest)).toThrow(FleetOperatorAttestationRequiredError);
    expect(() => spawnFleetLaneAtBoundary(manifest.lanes[0]!, { darwin: false })).toThrow(FleetOperatorAttestationRequiredError);
  });

  it("requires attestation for direct spawns with absent provenance even when shell composition hides the dangerous flag", () => {
    const unprovenLane = laneFixture({
      laneId: "unproven-direct-spawn",
      spawnCommand: "codex exec --dangerously''-bypass-approvals-and-sandbox prompt"
    });

    expect(unprovenLane.spawnTemplateProvenance).toBeUndefined();
    expect(isDangerousFleetSpawnCommand(unprovenLane.spawnCommand)).toBe(false);
    expect(() => spawnFleetLaneAtBoundary(unprovenLane, { darwin: false })).toThrow(FleetOperatorAttestationRequiredError);
  });

  it("fails closed when a legacy persisted manifest has no custom-template provenance", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-legacy-attestation-"));
    const manifestPath = join(tempDir, "manifest.json");
    const legacyManifest = manifestFixture([laneFixture({
      laneId: "legacy-quoted-custom",
      spawnCommand: "codex exec --dangerously''-bypass-approvals-and-sandbox prompt"
    })]);
    try {
      writeFileSync(manifestPath, JSON.stringify(legacyManifest), "utf8");
      const restored = readFleetManifest(manifestPath);

      expect(isDangerousFleetSpawnCommand(restored.lanes[0]!.spawnCommand)).toBe(false);
      expect(restored.lanes[0]).toMatchObject({ spawnTemplateProvenance: "custom" });
      expect(() => applyFleetOperatorAttestation(restored)).toThrow(FleetOperatorAttestationRequiredError);
      expect(() => spawnFleetLaneAtBoundary(restored.lanes[0]!, { darwin: false })).toThrow(FleetOperatorAttestationRequiredError);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves verified registered provenance and rejects a forged discriminator", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-registered-provenance-"));
    const manifestPath = join(tempDir, "manifest.json");
    const registeredCommand =
      "codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check " +
      "-C /tmp/serai/lane-a -m gpt-5.6-sol -c model_reasoning_effort=\"high\" -c mcp_servers={} prompt";
    try {
      writeFileSync(manifestPath, JSON.stringify(manifestFixture([laneFixture({
        spawnCommand: registeredCommand,
        spawnTemplateProvenance: "registered-adapter"
      })])), "utf8");
      expect(readFleetManifest(manifestPath).lanes[0]).toMatchObject({
        spawnCommand: registeredCommand,
        spawnTemplateProvenance: "registered-adapter"
      });

      const rejectedRegisteredCommands = [
        "codex exec --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check " +
          "-C /tmp/serai/lane-a -m gpt-5.6-sol -c model_reasoning_effort=\"high\" -c mcp_servers={} prompt",
        registeredCommand.replace("--ignore-user-config ", ""),
        registeredCommand.replace("--enable hooks ", ""),
        registeredCommand.replace("--dangerously-bypass-hook-trust ", ""),
        registeredCommand.replace("-c mcp_servers={} ", "")
      ];
      for (const spawnCommand of rejectedRegisteredCommands) {
        expect(isDangerousFleetSpawnCommand(spawnCommand)).toBe(true);
        writeFileSync(manifestPath, JSON.stringify(manifestFixture([laneFixture({
          spawnCommand,
          spawnTemplateProvenance: "registered-adapter"
        })])), "utf8");
        expect(() => readFleetManifest(manifestPath)).toThrow(/registered-adapter spawn command does not match/);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("records the normalized policy attestation in the manifest and permits the spawn", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-attested-spawn-"));
    try {
      const { repoDir, baseCommit } = createGitFixture(tempDir);
      const laneDir = join(tempDir, "lane");
      addRegisteredWorktree(repoDir, laneDir, baseCommit);
      const attestation = parseConductorPolicy({
        operatorAttestation: { by: "  operator@example.invalid  ", reason: "  reviewed permission-skipped Codex launch  " }
      }).operatorAttestation!;
      const manifest = applyFleetOperatorAttestation(
        manifestFixture([{ ...dangerousLane, baseCommit, worktreePath: laneDir }]),
        attestation
      );
      expect(manifest.operatorAttestation).toEqual({
        by: "operator@example.invalid",
        reason: "reviewed permission-skipped Codex launch"
      });
      const spawned = spawnFleetLaneAtBoundary(manifest.lanes[0]!, {
        darwin: false,
        readinessMs: 500,
        operatorAttestation: manifest.operatorAttestation
      });
      expect(spawned.status).toBe("spawned");
      for (let i = 0; i < 20 && !readFileSync(spawned.stdoutPath!, "utf8").includes("attested"); i += 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(readFileSync(spawned.stdoutPath!, "utf8")).toContain("attested");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("readFleetManifest lane status validation", () => {
  it("rejects a persisted runtime without an absolute Node binary and numeric ABI", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-node-runtime-"));
    try {
      const manifestPath = join(tempDir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify(manifestFixture([
        laneFixture({ nodeRuntime: { execPath: "node", modules: "unknown" } })
      ])), "utf8");
      expect(() => readFleetManifest(manifestPath)).toThrow(/invalid nodeRuntime/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a known-provider manifest that tries to downgrade itself to compatibility inheritance", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-provider-downgrade-"));
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture([
      laneFixture({ environmentManifest: compatibilityFleetLaneEnvironmentManifest("codex") })
    ])), "utf8");
    expect(() => readFleetManifest(manifestPath)).toThrow(
      /environmentManifest must match the registered codex provider manifest/
    );
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects a denied credential name embedded in the persisted lane env", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-env-deny-"));
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture([
      laneFixture({ env: { SUPABASE_SERVICE_ROLE_KEY: "FAKE_SERVICE_ROLE_VALUE" } })
    ])), "utf8");
    expect(() => readFleetManifest(manifestPath)).toThrow(
      /env contains denied permission-skipped child variable SUPABASE_SERVICE_ROLE_KEY/
    );
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects an unsafe manifest lane id before any path can be consumed", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-lane-id-"));
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture([
      laneFixture({ laneId: "../../escape" })
    ])), "utf8");
    expect(() => readFleetManifest(manifestPath)).toThrow(/unsafe fleet lane id/);
    rmSync(tempDir, { recursive: true, force: true });
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-fleet-manifest-status-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["absent", undefined],
    ["unproduced", "completed"],
    ["unrecognized", "unknown"]
  ] as const)("refuses a manifest whose lane has an %s status instead of silently stranding it", (_kind, status) => {
    const manifestPath = join(dir, "manifest.json");
    const lane = laneFixture({ laneId: "lane-x" }) as unknown as Record<string, unknown>;
    if (status === undefined) delete lane.status;
    else lane.status = status;
    writeFileSync(
      manifestPath,
      JSON.stringify(manifestFixture([lane as unknown as FleetManifest["lanes"][number]])),
      "utf8"
    );
    const expected = status === undefined
      ? /lane lane-x has an absent status/
      : new RegExp(`lane lane-x has an unrecognized \\("${status}"\\) status`);
    expect(() => readFleetManifest(manifestPath)).toThrow(expected);
  });

  it("accepts every produced lane status", () => {
    const manifestPath = join(dir, "manifest.json");
    const statuses = ["planned", "delegated", "spawned", "failed"] as const;
    writeFleetManifest(manifestPath, manifestFixture(statuses.map((status, index) => laneFixture({ index, laneId: `lane-${status}`, status }))));
    expect(readFleetManifest(manifestPath).lanes.map((lane) => lane.status)).toEqual([...statuses]);
  });
});

describe("resetRecoverableWorktreeLanes", () => {
  it.each([
    ["worktree-missing", { code: "worktree-missing" as const, message: "worktree path does not exist", expected: "/tmp/serai/lane-x" }],
    ["worktree-base-mismatch", { code: "worktree-base-mismatch" as const, message: "worktree HEAD does not equal manifest baseCommit", expected: "abc", observed: "def" }]
  ])("resets a %s failure back to spawnable, clearing failure/pid and respawnCount", (_code, failure) => {
    const manifest = manifestFixture([
      laneFixture({
        index: 0,
        laneId: "lane-x",
        taskId: "task-a",
        status: "failed",
        respawnCount: 1,
        pid: 4242,
        failure
      }),
      laneFixture({ index: 1, laneId: "lane-planned", status: "planned" })
    ]);

    const result = resetRecoverableWorktreeLanes(manifest);

    expect(result.reset).toEqual(["lane-x"]);
    const reset = result.manifest.lanes.find((lane) => lane.laneId === "lane-x")!;
    // taskId present → spawnable again as "delegated"; sticky failure/pid gone.
    expect(reset.status).toBe("delegated");
    expect(reset.respawnCount).toBe(0);
    expect(reset.failure).toBeUndefined();
    expect(reset.pid).toBeUndefined();
  });

  it("resets a recoverable lane WITHOUT a taskId back to planned", () => {
    const manifest = manifestFixture([
      laneFixture({ laneId: "lane-anon", status: "failed", respawnCount: 2, failure: { code: "worktree-base-mismatch", message: "HEAD moved" } })
    ]);
    const result = resetRecoverableWorktreeLanes(manifest);
    expect(result.reset).toEqual(["lane-anon"]);
    expect(result.manifest.lanes[0]!.status).toBe("planned");
  });

  it("leaves genuine failures (root mismatch, not-registered, spawn-failed) and healthy lanes untouched", () => {
    const manifest = manifestFixture([
      laneFixture({ index: 0, laneId: "lane-root", status: "failed", respawnCount: 1, failure: { code: "worktree-root-mismatch", message: "git resolves elsewhere" } }),
      laneFixture({ index: 1, laneId: "lane-unregistered", status: "failed", respawnCount: 1, failure: { code: "worktree-not-registered", message: "absent from git worktree list" } }),
      laneFixture({ index: 2, laneId: "lane-spawnfail", status: "failed", respawnCount: 3, failure: { code: "spawn-failed", message: "readiness handshake" } }),
      laneFixture({ index: 3, laneId: "lane-live", status: "spawned", pid: 9001 })
    ]);
    const result = resetRecoverableWorktreeLanes(manifest);
    expect(result.reset).toEqual([]);
    expect(result.manifest).toBe(manifest); // identity preserved when nothing changes
  });
});

describe("fleetMainCheckoutRoot", () => {
  // Review F1 (review-fleetenv): mutation M3 swapped this helper for fleetManifestRepoRoot and
  // 155/155 fleet tests stayed green. These pins make that mutation red: from inside a linked
  // worktree, --show-toplevel answers the WORKTREE root while the CLAUDE.md provisioning source
  // must be the MAIN checkout (the --git-common-dir parent).
  it("resolves the main checkout root when invoked from a linked worktree", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-main-root-"));
    const main = join(root, "main");
    mkdirSync(main);
    const git = (...args: string[]) => {
      const run = spawnSync("git", args, { cwd: main, encoding: "utf8" });
      expect(run.status).toBe(0);
    };
    git("init", "--quiet");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "--quiet", "-m", "base");
    const worktree = join(root, "wt");
    git("worktree", "add", "--detach", "--quiet", worktree);
    const before = process.cwd();
    try {
      process.chdir(worktree);
      expect(realpathSync(fleetMainCheckoutRoot())).toBe(realpathSync(main));
    } finally {
      process.chdir(before);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sources the CLAUDE.md copy from the MAIN checkout when planning inside a worktree", () => {
    // Call-site pin for mutation M3: swapping fleetMainCheckoutRoot for fleetManifestRepoRoot at
    // the buildFleetLocalPlan call site makes the copy source the WORKTREE (which has no
    // CLAUDE.md - the file is gitignored) and this assertion goes red.
    const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-plan-root-"));
    const main = join(root, "main");
    mkdirSync(main);
    const git = (...args: string[]) => {
      const run = spawnSync("git", args, { cwd: main, encoding: "utf8" });
      expect(run.status).toBe(0);
    };
    git("init", "--quiet");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "--quiet", "-m", "base");
    writeFileSync(join(main, "CLAUDE.md"), "# contract\n");
    const worktree = join(root, "wt");
    git("worktree", "add", "--detach", "--quiet", worktree);
    const before = process.cwd();
    try {
      process.chdir(worktree);
      const plan = buildFleetLocalPlan({
        lanes: [{ instructions: "lane", laneClaims: [] }],
        manifestPath: join(root, "manifest.json"),
        spawnTemplate: "echo {laneDir}",
        consumer: "@serai/cli"
      });
      const copy = plan.lanes[0]!.setupCommands.find((cmd) => cmd.includes("CLAUDE.md"));
      expect(copy).toBeDefined();
      expect(copy).toContain(join(realpathSync(main), "CLAUDE.md"));
    } finally {
      process.chdir(before);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers an explicit root verbatim over any git probe", () => {
    const explicit = mkdtempSync(join(realpathSync(tmpdir()), "fleet-explicit-root-"));
    try {
      expect(fleetMainCheckoutRoot(explicit)).toBe(resolve(explicit));
    } finally {
      rmSync(explicit, { recursive: true, force: true });
    }
  });
});


describe("fleet process group terminal observation", () => {
  it.each([
    ["", "unknown"],
    [" 99 99 S", "unknown"],
    [" 42 42 Z", "dead"],
    [" 42 42 Z+\n 43 42 Z", "dead"],
    [" 42 42 Z\n 43 42 S", "alive"],
    [" 43 42 S", "alive"],
    [" 42 42 Z\n malformed", "unknown"],
    [" 42 42 ?", "alive"]
  ])("keeps process observation %j conservative", (output, expected) => {
    expect(fleetProcessGroupLivenessFromPs(output, 42)).toBe(expected);
  });
  it.each([
    ["zombie-only group", "exit 23", false],
    ["exited leader with a live descendant", "sleep 5 & exit 0", true]
  ])("distinguishes %s", async (_label, command, expectedAlive) => {
    const child = spawn("sh", ["-c", command], { detached: true, stdio: "ignore" });
    const pid = child.pid!;
    try {
      let observedTerminalLeader = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 1_000 });
        if (result.status === 1 || /^[ZX]/.test(result.stdout.trim())) {
          observedTerminalLeader = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      expect(observedTerminalLeader).toBe(true);
      expect(fleetLaneProcessGroupHasRunningMembers(pid)).toBe(expectedAlive);
      // A userspace zombie observation must not weaken the kernel fence.
      expect(fleetLaneProcessGroupOrPidIsAlive(pid)).toBe(true);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch { /* owned fixture already exited */ }
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) resolveExit();
        else child.once("exit", () => resolveExit());
      });
    }
  });
});

describe("default fleet manifest path", () => {
  const cacheDir = join(tmpdir(), "serai-fleet-manifest-path-base");
  const fleetsDir = join(resolve(cacheDir), "fleets");

  it("places a plain group id under the fleets directory", () => {
    expect(fleetSupervisor.defaultFleetManifestPath({ cacheDir, fanOutGroupId: "group-1" })).toBe(
      join(fleetsDir, "group-1", "manifest.json")
    );
  });

  it.each(["../outside", "a/b", "a\\b", "/abs/path", "..", ".", "bad\0id"])(
    "refuses the group id %j instead of leaving the fleets directory",
    (fanOutGroupId) => {
      expect(() => fleetSupervisor.defaultFleetManifestPath({ cacheDir, fanOutGroupId })).toThrow(
        /fanOutGroupId must be one safe path segment/
      );
    }
  );
});
