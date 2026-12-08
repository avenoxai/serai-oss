import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryHubStore,
  MAX_HOST_COMMAND_TICKET_TTL_MS,
  createDemoDataset,
  encodeConductorJournalEntry,
  parseConductorPolicy,
  renderFleetSshScriptV1,
  sha256HostFile,
  type FleetSshScriptRequestV1,
  type ConductorJournalEntry
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildGitFleetRemoteUrl,
  codexModelsCacheHealthFromProbe,
  FLEET_REMOTE_KILL_GRACE_MS,
  FLEET_REMOTE_MAX_CONCURRENT_SSH,
  FLEET_REMOTE_TIMEOUT_BUDGETS,
  FleetRemoteHostCommandGovernance,
  recoverCollectManifestFromJournal,
  renderCollectBranchCommands,
  renderRemoteFleetCommand,
  renderSyncCommands,
  resolveFleetGitExecutable,
  resolveFleetSshExecutable,
  resolveFleetRemoteRepoRoot,
  resolveHost,
  runLocalGit,
  SshRemoteTransport,
  W0_SSH_BASE_ARGS,
  WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES,
  type FleetExecutableHost,
  type FleetRemoteHostCommandGovernanceStep,
  type FleetRemoteHost,
  type LocalGitRunner,
  type RemoteCollectManifest,
  type RemoteTransport,
  type RemoteTransportRunOptions,
  type RemoteTransportResult
} from "../src/handlers/fleet-remote.js";
import { handleGovernanceCommand } from "../src/handlers/governance.js";
import {
  createFleetRemoteRegistryGuard,
  FleetRemoteRegistryGuardError
} from "./helpers/fleet-remote-registry-guard.js";

let root: string;
/** Holds the executable fixtures only; `root` carries the registry fixture and stays in the checkout. */
let execRoot: string;
// Anchored on this file, not on process.cwd(): the suite must resolve the same checkout whether
// vitest is started from apps/cli or from the workspace root.
const checkoutRoot = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
let originalFleetSshPath: string | undefined;
let originalFleetRemoteTimeout: string | undefined;
let originalFleetGitPath: string | undefined;
let originalHostCommandEnabled: string | undefined;

// Fixtures sit inside the checkout, so a test that forgets writeRegistry() would walk up into the
// repository's committed .serai/hosts.json. Every registry-resolving call in this file goes through
// the guard, which refuses any registry root outside the per-test fixture root (plus directories a
// test registers in `ownedRegistryRoots`); afterEach fails the test if a refusal was swallowed.
let ownedRegistryRoots: string[] = [];
const registryGuard = createFleetRemoteRegistryGuard({
  fixtureRoots: () => [root, ...ownedRegistryRoots]
});
const { handleFleetRemoteCommand, loadHostsRegistry } = registryGuard;

const workspaceId = "5e1a0000-0000-4000-8000-00000000a001";
const projectId = "5e1a0000-0000-4000-8000-00000000b002";
const actorId = "5e1a0000-0000-4000-8000-00000000c003";
const requiredCommit = "0123456789abcdef0123456789abcdef01234567";

const host: FleetRemoteHost = {
  name: "contabo",
  ssh: "contabo",
  repoPath: "/opt/serai-fleet",
  envFile: "/opt/serai-fleet/.env",
  profile: "server",
  slice: "serai-fleet.slice",
  maxLanes: 12
};
const claudeHost: FleetRemoteHost = {
  ...host,
  providers: ["codex", "claude"]
};

beforeEach(() => {
  // The registry fixture root lives inside the checkout (git-ignored node_modules/.cache) so the
  // registry ancestor walk stays under the guard in helpers/fleet-remote-registry-guard.ts.
  const cacheRoot = join(checkoutRoot, "node_modules", ".cache");
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  root = mkdtempSync(join(cacheRoot, "serai-fleet-remote-"));
  // Executables live outside the checkout: see writeExecutable() for why the two roots differ.
  const execBase = isAbsolute(tmpdir())
    ? join(homedir(), ".cache", "serai-fleet-remote-bin")
    : join(tmpdir(), "serai-fleet-remote-bin");
  mkdirSync(execBase, { recursive: true, mode: 0o700 });
  execRoot = mkdtempSync(join(execBase, "serai-fleet-remote-bin-"));
  chmodSync(execRoot, 0o700);
  originalFleetSshPath = process.env.SERAI_FLEET_SSH_PATH;
  originalFleetRemoteTimeout = process.env.SERAI_FLEET_REMOTE_TIMEOUT_MS;
  originalFleetGitPath = process.env.SERAI_FLEET_GIT_PATH;
  originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

afterEach(() => {
  vi.useRealTimers();
  if (originalFleetSshPath === undefined) delete process.env.SERAI_FLEET_SSH_PATH;
  else process.env.SERAI_FLEET_SSH_PATH = originalFleetSshPath;
  if (originalFleetRemoteTimeout === undefined) delete process.env.SERAI_FLEET_REMOTE_TIMEOUT_MS;
  else process.env.SERAI_FLEET_REMOTE_TIMEOUT_MS = originalFleetRemoteTimeout;
  if (originalFleetGitPath === undefined) delete process.env.SERAI_FLEET_GIT_PATH;
  else process.env.SERAI_FLEET_GIT_PATH = originalFleetGitPath;
  if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
  rmSync(root, { recursive: true, force: true });
  rmSync(execRoot, { recursive: true, force: true });
  process.exitCode = undefined;
  ownedRegistryRoots = [];
  const registryTrips = registryGuard.takeTrips();
  expect(
    registryTrips.map((trip) => trip.message),
    "a fleet-remote test resolved a host registry outside its fixture root"
  ).toEqual([]);
});

/**
 * Executable fixtures need a private parent chain: `resolveFleetSshExecutable` /
 * `resolveFleetGitExecutable` verify every directory from the executable up to the root and refuse a
 * group- or world-writable one. A conventional TMPDIR such as /tmp is intentionally
 * group/world-writable, and a checkout-local fixture inherits whatever modes the clone happens to
 * carry (a group-shared checkout is commonly 0775), so the executables get their own standalone base
 * under HOME. `root` stays inside the checkout because the registry ancestor walk has to resolve the
 * real committed `.serai/hosts.json`.
 */
function writeExecutable(name: string, body: string): string {
  const path = join(execRoot, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o700);
  return path;
}

/**
 * A case that resolves or spawns a `#!/bin/sh` executable fixture (writeExecutable() or an inline
 * one) runs on POSIX only. Windows runs neither a shell script nor a mode bit, and its resolver
 * accepts only an .exe inside a protected install directory by design, so there the fixture is
 * refused before the behaviour under test is reached. The Windows resolver branch has its own
 * host-injected suite ("fleet executable trust on Windows"); on POSIX every gated case runs unchanged.
 */
const itWithShellFixture = it.runIf(process.platform !== "win32");

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const stateOffset = stat.lastIndexOf(")") + 2;
        if (stat.slice(stateOffset, stateOffset + 1) === "Z") return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function expectProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (processIsAlive(pid) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  expect(processIsAlive(pid)).toBe(false);
}

async function waitForPaths(paths: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path)) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  expect(paths.filter((path) => !existsSync(path))).toEqual([]);
}

function readPidIfPresent(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function forceKillIfAlive(pid: number | undefined): void {
  if (!pid || !processIsAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function forceKillProcessGroup(groupLeaderPid: number | undefined): void {
  if (!groupLeaderPid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-groupLeaderPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  forceKillIfAlive(groupLeaderPid);
}

function writeRegistry(hosts: unknown[] = [host], schemaVersion: unknown = 1): void {
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(join(root, ".serai", "hosts.json"), `${JSON.stringify({ schemaVersion, hosts })}\n`, "utf8");
}

function result(input: Partial<RemoteTransportResult> = {}): RemoteTransportResult {
  return { code: 0, stdout: "", stderr: "", ...input };
}

function hostCommandGovernance(input: {
  allowedSshDestinations?: string[];
  allowedArtifactRootsByDestination?: Record<string, string[]>;
  allowedGitDestinations?: string[];
  store?: InMemoryHubStore;
  approvalId?: string;
  approvalIds?: string[];
} = {}) {
  const store = input.store ?? new InMemoryHubStore(createDemoDataset());
  const governance = new FleetRemoteHostCommandGovernance({
    runtimeStore: store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    approvalId: input.approvalId,
    approvalIds: input.approvalIds,
    allowedSshDestinations: input.allowedSshDestinations ?? ["fleet@example.test"],
    allowedArtifactRootsByDestination: input.allowedArtifactRootsByDestination ?? {},
    allowedGitDestinations: input.allowedGitDestinations ?? ["origin"]
  });
  return { store, governance };
}

function approveHostCommand(store: InMemoryHubStore, approvalId: string): void {
  store.decideApproval({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    approvalId,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve exact fleet host-command fixture",
    ownerOverride: true
  });
}

async function requiredHostCommandApproval(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    throw new Error("Expected fleet_remote_host_command_needs_approval");
  } catch (error) {
    if ((error as { code?: string }).code === "fleet_remote_host_command_approvals_required") {
      const missing = (error as { missingApprovals?: Array<{ approvalId: string }> }).missingApprovals;
      expect(missing).toEqual([expect.objectContaining({ approvalId: expect.any(String) })]);
      return missing![0]!.approvalId;
    }
    expect(error).toMatchObject({
      code: "fleet_remote_host_command_needs_approval",
      approvalId: expect.any(String),
      resumeHandle: expect.any(String)
    });
    return String((error as { approvalId: string }).approvalId);
  }
}

async function requiredHostCommandApprovalPlan(run: () => Promise<unknown>): Promise<{
  approvalIds: string[];
  resolvers: string[];
  retryApprovalSequence: string;
}> {
  try {
    await run();
    throw new Error("Expected fleet_remote_host_command_approvals_required");
  } catch (error) {
    if ((error as { code?: string }).code !== "fleet_remote_host_command_approvals_required") throw error;
    expect(error).toMatchObject({
      code: "fleet_remote_host_command_approvals_required",
      missingApprovals: expect.any(Array),
      retryApprovalSequence: expect.any(String)
    });
    const missing = (error as {
      missingApprovals: Array<{ approvalId: string; resolverId: string }>;
      retryApprovalSequence: string;
    }).missingApprovals;
    return {
      approvalIds: missing.map((step) => step.approvalId),
      resolvers: missing.map((step) => step.resolverId),
      retryApprovalSequence: (error as { retryApprovalSequence: string }).retryApprovalSequence
    };
  }
}

function expectErrorCode(run: () => unknown, code: string): void {
  try {
    run();
    throw new Error(`Expected ${code}`);
  } catch (error) {
    expect(error).toMatchObject({ code });
  }
}

async function expectAsyncErrorCode(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run();
    throw new Error(`Expected ${code}`);
  } catch (error) {
    expect(error).toMatchObject({ code });
  }
}

class FakeTransport implements RemoteTransport {
  readonly calls: Array<{ target: string; command: string; opts?: RemoteTransportRunOptions }> = [];

  constructor(private readonly responder: (
    target: string,
    command: string,
    opts?: RemoteTransportRunOptions
  ) => RemoteTransportResult | Promise<RemoteTransportResult>) {}

  async run(target: string, command: string, opts?: RemoteTransportRunOptions): Promise<RemoteTransportResult> {
    const { hostCommand: _hostCommand, ...visibleOpts } = opts ?? {};
    const publicOpts = Object.keys(visibleOpts).length > 0 ? visibleOpts : undefined;
    this.calls.push({ target, command, ...(publicOpts ? { opts: publicOpts } : {}) });
    return this.responder(target, command, publicOpts);
  }
}

// Issue #681. Windows reports neither execute bits nor group/world-write bits, so the POSIX proof
// cannot be read from `stat` there and every real ssh.exe / git.exe was refused. Node cannot read an
// ACL either, so the Windows rule is location: a regular .exe whose resolved path is inside a fixed,
// administrator-owned install directory. These cases run the win32 branch on any host through the
// resolver's host parameter, over a described filesystem; nothing here touches `process.platform`.
describe("fleet executable trust on Windows", () => {
  type Described = { kind: "file" | "directory"; realpath?: string };
  const fold = (value: string) => value.toLowerCase();

  /** A Windows filesystem by description: case-insensitive lookup, `realpath` for links and junctions. */
  function windowsHost(entries: Record<string, Described>): FleetExecutableHost & { realpathCalls: string[] } {
    const table = new Map(Object.entries(entries).map(([name, entry]) => [fold(name), { name, entry }]));
    const find = (path: string) => {
      const found = table.get(fold(path));
      if (!found) throw Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });
      return found;
    };
    const realpathCalls: string[] = [];
    return {
      platform: "win32",
      realpathCalls,
      realpathSync: (path) => {
        realpathCalls.push(path);
        const { name, entry } = find(path);
        return entry.realpath ?? name;
      },
      // What Node reports for a writable NTFS file or directory: no execute bit on a file, every write bit set.
      statSync: (path) => {
        const { entry } = find(path);
        return { isFile: () => entry.kind === "file", mode: entry.kind === "file" ? 0o100666 : 0o040666 };
      }
    };
  }

  const systemSsh = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
  const gitSsh = "C:\\Program Files\\Git\\usr\\bin\\ssh.exe";
  const gitExe = "C:\\Program Files\\Git\\cmd\\git.exe";

  it("resolves the built-in OpenSSH client and the machine-wide Git without any POSIX mode bit", () => {
    const host = windowsHost({ [systemSsh]: { kind: "file" }, [gitSsh]: { kind: "file" }, [gitExe]: { kind: "file" } });
    expect(resolveFleetSshExecutable({}, host)).toBe(systemSsh);
    expect(resolveFleetGitExecutable({}, host)).toBe(gitExe);
  });

  it("falls back through the fixed candidates in order and never consults the environment for them", () => {
    const host = windowsHost({
      [gitSsh]: { kind: "file" },
      "C:\\Program Files (x86)\\Git\\bin\\git.exe": { kind: "file" },
      "D:\\Tools\\System32\\OpenSSH\\ssh.exe": { kind: "file" },
      "D:\\Tools\\Git\\cmd\\git.exe": { kind: "file" }
    });
    const steering = { SystemRoot: "D:\\Tools", windir: "D:\\Tools", ProgramFiles: "D:\\Tools", "ProgramFiles(x86)": "D:\\Tools", ProgramW6432: "D:\\Tools", LOCALAPPDATA: "D:\\Tools", PATH: "D:\\Tools\\Git\\cmd;D:\\Tools\\System32\\OpenSSH" };
    expect(resolveFleetSshExecutable(steering, host)).toBe(gitSsh);
    expect(resolveFleetGitExecutable(steering, host)).toBe("C:\\Program Files (x86)\\Git\\bin\\git.exe");
    expect(host.realpathCalls.every((path) => path.startsWith("C:\\"))).toBe(true);
  });

  it("fails closed when no fixed candidate exists, even with executables elsewhere on the machine", () => {
    const host = windowsHost({
      "D:\\Windows\\System32\\OpenSSH\\ssh.exe": { kind: "file" },
      "C:\\Users\\dev\\scoop\\shims\\ssh.exe": { kind: "file" },
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe": { kind: "file" }
    });
    expectErrorCode(() => resolveFleetSshExecutable({}, host), "ssh_executable_unresolved");
    expectErrorCode(() => resolveFleetGitExecutable({}, host), "git_executable_unresolved");
  });

  it.each([
    ["an exact path", gitExe, gitExe],
    ["a path spelled in another letter case", "c:\\program files\\git\\CMD\\GIT.EXE", gitExe],
    ["a nested Git tool directory", "C:\\Program Files\\Git\\mingw64\\bin\\git.exe", "C:\\Program Files\\Git\\mingw64\\bin\\git.exe"],
    ["the standalone OpenSSH install", "C:\\Program Files\\OpenSSH\\ssh.exe", "C:\\Program Files\\OpenSSH\\ssh.exe"]
  ])("accepts an override naming %s inside a protected install directory", (_label, configured, expected) => {
    const host = windowsHost({
      [gitExe]: { kind: "file" },
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe": { kind: "file" },
      "C:\\Program Files\\OpenSSH\\ssh.exe": { kind: "file" }
    });
    expect(resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: configured }, host)).toBe(expected);
    expect(resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: configured }, host)).toBe(expected);
  });

  it("returns the protected file an override links to, as the POSIX resolver returns the real path", () => {
    const alias = "C:\\Users\\dev\\bin\\ssh.exe";
    const host = windowsHost({ [alias]: { kind: "file", realpath: systemSsh }, [systemSsh]: { kind: "file" } });
    expect(resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: alias }, host)).toBe(systemSsh);
  });

  it.each([
    ["the user's profile", "C:\\Users\\dev\\bin\\ssh.exe"],
    ["a per-user Git install", "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe"],
    ["the temp directory", "C:\\Users\\dev\\AppData\\Local\\Temp\\fake-ssh.exe"],
    ["a user-writable directory inside the Windows directory", "C:\\Windows\\Temp\\ssh.exe"],
    ["the Windows directory outside OpenSSH", "C:\\Windows\\System32\\ssh.exe"],
    ["another product under Program Files", "C:\\Program Files\\Other\\ssh.exe"],
    ["a sibling whose name only starts like a protected directory", "C:\\Program Files\\Git-portable\\cmd\\git.exe"],
    ["a protected directory name itself used as a file", "C:\\Program Files\\Git.exe"],
    ["the same layout on another drive", "D:\\Program Files\\Git\\cmd\\git.exe"],
    ["a directory at the drive root", "C:\\Git\\cmd\\git.exe"],
    ["a look-alike directory name", "C:\\Program F\u0131les\\Git\\cmd\\git.exe"]
  ])("refuses an override in %s", (_label, configured) => {
    const host = windowsHost({ [configured]: { kind: "file" } });
    for (const [resolve, variable, code] of [
      [resolveFleetSshExecutable, "SERAI_FLEET_SSH_PATH", "invalid_ssh_executable"],
      [resolveFleetGitExecutable, "SERAI_FLEET_GIT_PATH", "invalid_git_executable"]
    ] as const) {
      let caught: unknown;
      try { resolve({ [variable]: configured }, host); } catch (error) { caught = error; }
      expect(caught, variable).toMatchObject({
        code,
        message: expect.stringMatching(/is not a secure executable: .* is outside the protected install directories/),
        hint: expect.stringContaining(`Point ${variable} at an .exe inside a protected install directory: `)
      });
      for (const directory of WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES) {
        expect((caught as { hint: string }).hint).toContain(directory);
      }
    }
  });

  it("refuses a protected path that resolves somewhere else", () => {
    // The install directory is a junction to a user-writable tree: the file that would run is not protected.
    const host = windowsHost({ [gitExe]: { kind: "file", realpath: "D:\\scratch\\Git\\cmd\\git.exe" }, "D:\\scratch\\Git\\cmd\\git.exe": { kind: "file" } });
    expectErrorCode(() => resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: gitExe }, host), "invalid_git_executable");
    // The same file as a default candidate is skipped, not trusted.
    expectErrorCode(() => resolveFleetGitExecutable({}, host), "git_executable_unresolved");
  });

  it.each([
    ["a batch launcher", "C:\\Program Files\\Git\\cmd\\git.cmd", "file"],
    ["a .bat launcher", "C:\\Program Files\\Git\\cmd\\git.bat", "file"],
    ["a script", "C:\\Program Files\\Git\\cmd\\git.ps1", "file"],
    ["a file without an extension", "C:\\Program Files\\Git\\usr\\bin\\ssh", "file"],
    ["a name that only contains .exe", "C:\\Program Files\\Git\\cmd\\git.exe.txt", "file"],
    ["a directory named like an executable", "C:\\Program Files\\Git\\cmd\\git.exe", "directory"]
  ] as const)("refuses %s inside a protected install directory", (_label, configured, kind) => {
    const host = windowsHost({ [configured]: { kind } });
    let caught: unknown;
    try { resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: configured }, host); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "invalid_git_executable", message: expect.stringMatching(/is not a regular \.exe file$/) });
  });

  it("refuses a protected override that does not exist", () => {
    expectErrorCode(() => resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: systemSsh }, windowsHost({})), "invalid_ssh_executable");
  });

  it.each([
    ["empty", ""],
    ["relative", "Git\\cmd\\git.exe"],
    ["drive-relative", "C:git.exe"],
    ["rooted without a drive", "\\Program Files\\Git\\cmd\\git.exe"],
    ["spelled with forward slashes", "C:/Program Files/Git/cmd/git.exe"],
    ["carrying dot-dot", "C:\\Program Files\\Git\\cmd\\..\\cmd\\git.exe"],
    ["carrying a trailing separator", "C:\\Program Files\\Git\\cmd\\git.exe\\"],
    ["a UNC share", "\\\\server\\share\\Git\\cmd\\git.exe"],
    ["an administrative share of the protected directory", "\\\\localhost\\C$\\Program Files\\Git\\cmd\\git.exe"],
    ["a device path", "\\\\?\\C:\\Program Files\\Git\\cmd\\git.exe"],
    ["a POSIX path", "/usr/bin/git"]
  ])("refuses an override that is %s before touching the filesystem", (_label, configured) => {
    const host = windowsHost({ [gitExe]: { kind: "file" } });
    let caught: unknown;
    try { resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: configured }, host); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "invalid_git_executable", message: "SERAI_FLEET_GIT_PATH must name a normalized absolute path." });
    expectErrorCode(() => resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: configured }, host), "invalid_ssh_executable");
    expect(host.realpathCalls).toEqual([]);
  });

  it("trusts fixed literal directories only: absolute, on C:, and none of them a whole system root", () => {
    expect(Object.isFrozen(WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES)).toBe(true);
    expect(WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES.length).toBeGreaterThan(0);
    for (const directory of WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES) {
      expect(directory).toMatch(/^C:\\(?:Windows\\System32|Program Files(?: \(x86\))?)\\[A-Za-z]+$/);
      expect(directory).not.toMatch(/%|\$|~/);
    }
  });
});

describe("fleet executable trust on POSIX through the same host parameter", () => {
  const posixHost = (platform: NodeJS.Platform): FleetExecutableHost => ({ platform, realpathSync, statSync });

  itWithShellFixture.each(["linux", "darwin"] as const)("keeps the mode-bit proof on %s and never applies the Windows location rule", (platform) => {
    const sshPath = writeExecutable(`seam-${platform}-ssh`, "exit 0");
    expect(resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: sshPath }, posixHost(platform))).toBe(realpathSync(sshPath));
    expect(resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: sshPath }, posixHost(platform))).toBe(realpathSync(sshPath));

    chmodSync(sshPath, 0o600);
    let caught: unknown;
    try { resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: sshPath }, posixHost(platform)); } catch (error) { caught = error; }
    expect(caught).toMatchObject({
      code: "invalid_ssh_executable",
      message: `SERAI_FLEET_SSH_PATH is not a secure executable: ${realpathSync(sshPath)} is not a regular executable file`,
      hint: "Point SERAI_FLEET_SSH_PATH at a regular executable whose file and parent directories are not group- or world-writable."
    });

    chmodSync(sshPath, 0o722);
    caught = undefined;
    try { resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: sshPath }, posixHost(platform)); } catch (error) { caught = error; }
    expect(caught).toMatchObject({
      code: "invalid_git_executable",
      message: `SERAI_FLEET_GIT_PATH is not a secure executable: ${realpathSync(sshPath)} is group- or world-writable`,
      hint: "Point SERAI_FLEET_GIT_PATH at a regular executable whose file and parent directories are not group- or world-writable."
    });
  });
});

describe("W0 ssh executable and argv hardening", () => {
  itWithShellFixture("keeps executable fixtures independent of an insecure TMPDIR", () => {
    const insecureTemp = mkdtempSync(join(tmpdir(), "serai-fleet-remote-insecure-"));
    chmodSync(insecureTemp, 0o777);
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = insecureTemp;

    try {
      const sshPath = writeExecutable("tmpdir-independent-ssh", "exit 0");
      expect(resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: sshPath })).toBe(realpathSync(sshPath));
      expect(realpathSync(sshPath).startsWith(`${realpathSync(insecureTemp)}/`)).toBe(false);
      // The fixture root is created in beforeEach, before this test repoints TMPDIR, so the two
      // assertions above hold for a TMPDIR-rooted fixture too on any host whose TMPDIR is private.
      // What actually keeps the suite independent of TMPDIR and of the checkout's own modes is
      // where each root lives: the executables under the suite's HOME, outside the checkout, and
      // the registry fixture root still inside the checkout cache. Pin both.
      expect(realpathSync(sshPath).startsWith(`${realpathSync(execRoot)}${sep}`)).toBe(true);
      expect(realpathSync(execRoot).startsWith(`${realpathSync(homedir())}${sep}`)).toBe(true);
      expect(realpathSync(execRoot).startsWith(`${checkoutRoot}${sep}`)).toBe(false);
      expect(realpathSync(root).startsWith(`${join(checkoutRoot, "node_modules", ".cache")}${sep}`)).toBe(true);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      rmSync(insecureTemp, { recursive: true, force: true });
    }
  });

  it("pins the exact per-call-site timeout budget table", () => {
    expect(FLEET_REMOTE_TIMEOUT_BUDGETS).toEqual({
      probe: 60_000,
      read: 30_000,
      mint: 120_000,
      write: 300_000,
      collectLane: 120_000,
      sync: 1_800_000,
      remoteVerb: 21_600_000
    });
  });

  itWithShellFixture("uses the exact hardened argv with an absolute executable and no StrictHostKeyChecking override", async () => {
    const sshPath = writeExecutable("fake-ssh", "printf '%s\\n' \"$@\"");
    process.env.SERAI_FLEET_SSH_PATH = sshPath;

    const output = await new SshRemoteTransport().run("fleet@example.test", "printf safe-command");
    const argv = output.stdout.trim().split("\n");

    expect(argv).toEqual([...W0_SSH_BASE_ARGS, "fleet@example.test", "printf safe-command"]);
    expect(argv).not.toContain("StrictHostKeyChecking=yes");
    expect(argv).not.toContain("StrictHostKeyChecking=no");
    expect(output).toMatchObject({
      code: 0,
      sshPath: realpathSync(sshPath),
      sshSha256: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
  });

  itWithShellFixture("routes a fleet ssh spawn through ssh-script-v1 and persists its host-command receipt", async () => {
    const spawnMarker = join(root, "ssh-spawned");
    const sshPath = writeExecutable("receipted-ssh", [
      `printf 'spawned' > ${JSON.stringify(spawnMarker)}`,
      "printf '%s\\n' \"$@\""
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    const { store, governance } = hostCommandGovernance();
    const script: FleetSshScriptRequestV1 = {
      rendererId: "probe",
      params: {
        repoPath: "/opt/serai-fleet",
        envFile: "/opt/serai-fleet/.env",
        providers: ["codex"]
      }
    };
    const command = renderFleetSshScriptV1(script);

    const approvalId = await requiredHostCommandApproval(
      () => new SshRemoteTransport(governance).run(
        "fleet@example.test",
        command,
        { timeoutMs: 120_000, hostCommand: script }
      )
    );
    expect(() => readFileSync(spawnMarker, "utf8")).toThrow();
    expect(store.snapshot().encryptedPayloads.length).toBeGreaterThan(0);
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approvalId)).toMatchObject({
      status: "pending",
      reusable: false,
      metadata: expect.objectContaining({ reasonCode: "host_command_v0_mandatory_approval" })
    });

    approveHostCommand(store, approvalId);
    const approved = hostCommandGovernance({ store, approvalId }).governance;
    const output = await new SshRemoteTransport(approved)
      .run("fleet@example.test", command, { timeoutMs: 120_000, hostCommand: script });
    const receipt = store.snapshot().receipts.find((candidate) => candidate.id === output.hostCommandReceiptId);

    expect(output).toMatchObject({
      code: 0,
      hostCommandResolverId: "ssh-script-v1",
      hostCommandDescriptorHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      hostCommandReceiptId: expect.any(String)
    });
    expect(receipt).toMatchObject({
      toolName: "hub_invoke_host_command",
      status: "executed",
      metadata: {
        hostCommand: true,
        resolverId: "ssh-script-v1",
        descriptorHash: output.hostCommandDescriptorHash,
        exitCategory: "exit_0",
        toolInvocationAttemptId: expect.any(String)
      }
    });
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      id: receipt?.metadata?.toolInvocationAttemptId,
      status: "planned",
      metadata: expect.objectContaining({
        attemptStage: "before_execution"
      })
    }));
    expect(readFileSync(spawnMarker, "utf8")).toBe("spawned");
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approvalId)?.consumedReceiptId)
      .toBe(output.hostCommandReceiptId);
    expect(JSON.stringify(receipt)).not.toContain(command);
  });

  it("rejects a relative SERAI_FLEET_SSH_PATH", () => {
    expectErrorCode(
      () => resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: "relative/fake-ssh" }),
      "invalid_ssh_executable"
    );
  });

  itWithShellFixture("rejects an override beneath a group-writable parent", () => {
    // Under execRoot, not root: the only group-writable directory in the chain must be the one
    // this test makes, or a group-shared checkout would produce the refusal on its own.
    const insecureParent = join(execRoot, "insecure-bin");
    mkdirSync(insecureParent, { mode: 0o700 });
    chmodSync(insecureParent, 0o700);
    const sshPath = join(insecureParent, "ssh");
    writeFileSync(sshPath, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(sshPath, 0o700);
    // Control: the same layout resolves while the parent is owner-only.
    expect(resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: sshPath })).toBe(realpathSync(sshPath));
    chmodSync(insecureParent, 0o770);

    expectErrorCode(
      () => resolveFleetSshExecutable({ SERAI_FLEET_SSH_PATH: sshPath }),
      "invalid_ssh_executable"
    );
  });

  itWithShellFixture("keeps draining both streams after retaining the configured byte cap", async () => {
    const sshPath = writeExecutable("noisy-ssh", [
      "/usr/bin/awk 'BEGIN { for (i = 0; i < 20000; i++) print \"0123456789\" }'",
      "/usr/bin/awk 'BEGIN { for (i = 0; i < 20000; i++) print \"abcdefghij\" }' >&2"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;

    const cap = 4_096;
    const output = await new SshRemoteTransport().run("fixture", "ignored", {
      timeoutMs: 5_000,
      outputCapBytes: cap
    });

    expect(output).toMatchObject({ code: 0, truncated: true });
    expect(output).not.toHaveProperty("timedOut");
    expect(output.stdout).toContain(`[serai truncated remote output after ${cap} bytes]`);
    expect(output.stderr).toContain(`[serai truncated remote output after ${cap} bytes]`);
    expect(Buffer.byteLength(output.stdout)).toBeLessThan(cap + 80);
    expect(Buffer.byteLength(output.stderr)).toBeLessThan(cap + 80);
  });

  itWithShellFixture("enforces wall clock and kills the detached ssh process group", async () => {
    const parentPidPath = join(root, "parent.pid");
    const childPidPath = join(root, "child.pid");
    const sshPath = writeExecutable("hanging-ssh", [
      "trap '' TERM",
      `printf '%s' "$$" > ${JSON.stringify(parentPidPath)}`,
      "/bin/sh -c 'trap \"\" TERM; while :; do /bin/sleep 1; done' &",
      `printf '%s' "$!" > ${JSON.stringify(childPidPath)}`,
      "while :; do /bin/sleep 1; done"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;

    const startedAt = Date.now();
    const output = await new SshRemoteTransport().run("fixture", "ignored", { timeoutMs: 5_000 });
    expect(output).toMatchObject({ code: 124, timedOut: true });
    const parentPid = Number(readFileSync(parentPidPath, "utf8").trim());
    const childPid = Number(readFileSync(childPidPath, "utf8").trim());

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(FLEET_REMOTE_KILL_GRACE_MS);
    expect(FLEET_REMOTE_KILL_GRACE_MS).toBe(500);
    await expectProcessExit(parentPid);
    await expectProcessExit(childPid);
  });

  itWithShellFixture("continues group escalation after the ssh leader exits on SIGTERM", async () => {
    const parentPidPath = join(root, "exiting-parent.pid");
    const childPidPath = join(root, "term-ignoring-child.pid");
    const sshPath = writeExecutable("leader-exits-on-term-ssh", [
      "trap 'exit 0' TERM",
      `printf '%s' "$$" > ${JSON.stringify(parentPidPath)}`,
      "/bin/sh -c 'trap \"\" TERM; while :; do /bin/sleep 1; done' </dev/null >/dev/null 2>&1 &",
      `printf '%s' "$!" > ${JSON.stringify(childPidPath)}`,
      "wait"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;

    let parentPid: number | undefined;
    let childPid: number | undefined;
    try {
      const output = await new SshRemoteTransport().run("fixture", "ignored", { timeoutMs: 5_000 });
      expect(output).toMatchObject({ code: 124, timedOut: true });
      parentPid = Number(readFileSync(parentPidPath, "utf8").trim());
      childPid = Number(readFileSync(childPidPath, "utf8").trim());
      await expectProcessExit(parentPid);
      await expectProcessExit(childPid);
    } finally {
      forceKillProcessGroup(parentPid);
      forceKillIfAlive(childPid);
    }
  });
});

describe("W0 local git hardening", () => {
  it("runs local git through a detached kill-tree timeout path", () => {
    const source = readFileSync(new URL("../src/handlers/fleet-remote.ts", import.meta.url), "utf8");
    const start = source.indexOf("async function executeFleetHostCommandDescriptor");
    const end = source.indexOf("function repoRootFromFlags", start);
    const body = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(body).not.toContain("spawnSync");
    expect(body).toContain("detached: true");
    expect(body).toContain("killGroup(child");
  });

  itWithShellFixture("runs an absolute git with bounded non-interactive git-over-ssh configuration", async () => {
    const sshPath = writeExecutable("fake-git-ssh", "exit 0");
    const gitPath = writeExecutable("fake-git", [
      "printf 'path=%s\\n' \"$0\"",
      "printf 'prompt=%s\\n' \"$GIT_TERMINAL_PROMPT\"",
      "printf 'ssh=%s\\n' \"$GIT_SSH_COMMAND\"",
      "printf 'args=%s\\n' \"$*\""
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    process.env.SERAI_FLEET_GIT_PATH = gitPath;

    const { store, governance } = hostCommandGovernance();
    const approvalId = await requiredHostCommandApproval(
      () => runLocalGit(["fetch", "origin", "main"], root, {}, governance)
    );
    approveHostCommand(store, approvalId);
    const approved = hostCommandGovernance({ store, approvalId }).governance;
    const output = await runLocalGit(["fetch", "origin", "main"], root, {}, approved);
    const resolvedSshPath = realpathSync(sshPath);

    expect(output).toMatchObject({
      code: 0,
      gitPath: realpathSync(gitPath),
      gitSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      hostCommandResolverId: "git-v1",
      hostCommandDescriptorHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      hostCommandReceiptId: expect.any(String)
    });
    expect(output.stdout).toContain(`path=${realpathSync(gitPath)}`);
    expect(output.stdout).toContain("prompt=0");
    expect(output.stdout).toContain(
      `ssh='${resolvedSshPath}' -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -T`
    );
    expect(output.stdout).toContain("args=fetch origin main");
    expect(output.stdout).not.toContain("StrictHostKeyChecking");
    expect(store.snapshot().receipts.find((candidate) => candidate.id === output.hostCommandReceiptId))
      .toMatchObject({
        toolName: "hub_invoke_host_command",
        status: "executed",
        metadata: {
          resolverId: "git-v1",
          descriptorHash: output.hostCommandDescriptorHash,
          exitCategory: "exit_0",
          toolInvocationAttemptId: expect.any(String)
        }
      });
    const receipt = store.snapshot().receipts.find((candidate) => candidate.id === output.hostCommandReceiptId);
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      id: receipt?.metadata?.toolInvocationAttemptId,
      status: "planned",
      metadata: expect.objectContaining({
        attemptStage: "before_execution",
        hostCommandSafeEnvelope: expect.objectContaining({ resolverId: "git-v1" })
      })
    }));
  });

  itWithShellFixture("kills the full local git process group when the wall-clock budget expires", async () => {
    const parentPidPath = join(root, "local-git-parent.pid");
    const childPidPath = join(root, "local-git-child.pid");
    const sshPath = writeExecutable("fake-timeout-ssh", "exit 0");
    const gitPath = writeExecutable("hanging-git", [
      "/bin/sleep 1.2",
      "trap 'exit 0' TERM",
      `printf '%s' "$$" > ${JSON.stringify(parentPidPath)}`,
      "/bin/sh -c 'trap \"\" TERM; while :; do /bin/sleep 1; done' </dev/null >/dev/null 2>&1 &",
      `printf '%s' "$!" > ${JSON.stringify(childPidPath)}`,
      "wait"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    process.env.SERAI_FLEET_GIT_PATH = gitPath;

    let parentPid: number | undefined;
    let childPid: number | undefined;
    // Observe rejection immediately, including when readiness fails before the timeout.
    const timedOut = runLocalGit(["fetch"], root, { timeoutMs: 5_000 })
      .then(() => undefined, (error: unknown) => error);
    try {
      await waitForPaths([parentPidPath, childPidPath], 3_000);
      parentPid = readPidIfPresent(parentPidPath);
      childPid = readPidIfPresent(childPidPath);
      expect(parentPid).toEqual(expect.any(Number));
      expect(childPid).toEqual(expect.any(Number));
      if (!parentPid || !childPid) throw new Error("Ready local git fixture did not record valid pids");
      expect(processIsAlive(parentPid)).toBe(true);
      expect(processIsAlive(childPid)).toBe(true);
      expect(await timedOut).toMatchObject({ code: "local_git_timed_out" });
      await expectProcessExit(parentPid);
      await expectProcessExit(childPid);
    } finally {
      parentPid ??= readPidIfPresent(parentPidPath);
      childPid ??= readPidIfPresent(childPidPath);
      forceKillProcessGroup(parentPid);
      forceKillIfAlive(childPid);
      await timedOut;
    }
  });

  itWithShellFixture("times out safely when a local git fixture never becomes ready", async () => {
    const parentPidPath = join(root, "never-ready-parent.pid");
    const childPidPath = join(root, "never-ready-child.pid");
    const readyPath = join(root, "never-ready.marker");
    const sshPath = writeExecutable("fake-never-ready-ssh", "exit 0");
    const gitPath = writeExecutable("never-ready-git", [
      "trap 'exit 0' TERM",
      `printf '%s' "$$" > ${JSON.stringify(parentPidPath)}`,
      "/bin/sh -c 'trap \"\" TERM; while :; do /bin/sleep 1; done' </dev/null >/dev/null 2>&1 &",
      `printf '%s' "$!" > ${JSON.stringify(childPidPath)}`,
      // Deliberately omit the readiness marker while keeping an owned group to clean up.
      "wait"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    process.env.SERAI_FLEET_GIT_PATH = gitPath;

    let parentPid: number | undefined;
    let childPid: number | undefined;
    const timedOut = runLocalGit(["fetch"], root, { timeoutMs: 3_000 })
      .then(() => undefined, (error: unknown) => error);
    try {
      await waitForPaths([parentPidPath, childPidPath], 2_000);
      parentPid = readPidIfPresent(parentPidPath);
      childPid = readPidIfPresent(childPidPath);
      if (!parentPid || !childPid) throw new Error("Never-ready fixture did not record cleanup pids");
      expect(processIsAlive(parentPid)).toBe(true);
      expect(processIsAlive(childPid)).toBe(true);
      const startedAt = Date.now();
      await expect(waitForPaths([readyPath], 100)).rejects.toThrow();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await timedOut).toMatchObject({ code: "local_git_timed_out" });
      expect(existsSync(readyPath)).toBe(false);
      await expectProcessExit(parentPid);
      await expectProcessExit(childPid);
    } finally {
      parentPid ??= readPidIfPresent(parentPidPath);
      childPid ??= readPidIfPresent(childPidPath);
      forceKillProcessGroup(parentPid);
      forceKillIfAlive(childPid);
      await timedOut;
    }
  });

  it("rejects a relative SERAI_FLEET_GIT_PATH", () => {
    expectErrorCode(
      () => resolveFleetGitExecutable({ SERAI_FLEET_GIT_PATH: "relative/fake-git" }),
      "invalid_git_executable"
    );
  });

  itWithShellFixture("fails with a named code when local git exceeds the retained output cap", async () => {
    const sshPath = writeExecutable("fake-output-ssh", "exit 0");
    const gitPath = writeExecutable(
      "noisy-git",
      "/usr/bin/awk 'BEGIN { for (i = 0; i < 500000; i++) print \"0123456789\" }'"
    );
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    process.env.SERAI_FLEET_GIT_PATH = gitPath;

    await expectAsyncErrorCode(() => runLocalGit(["fetch"], root), "local_git_output_exceeded");
  });
});

describe("fleet remote host registry", () => {
  itWithShellFixture("receipts the default fleet-remote SSH path used by the CLI handler", async () => {
    writeRegistry([{ ...host, ssh: "fleet@example.test" }]);
    const spawnMarker = join(root, "handler-ssh-spawned");
    const sshPath = writeExecutable("handler-ssh", [
      `printf 'spawned' > ${JSON.stringify(spawnMarker)}`,
      "printf 'abc123\\n'",
      "printf 'v22.0.0\\n'",
      "printf 'codex 1.0.0\\n'",
      "printf 'true\\n'",
      "printf '0\\n'",
      "printf 'true\\n'",
      "printf 'true\\n'",
      "printf 'true\\n'",
      "printf 'true\\n'"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    const store = new InMemoryHubStore(createDemoDataset());

    const invoke = (approvalId?: string) => handleFleetRemoteCommand({
        command: "fleet:hosts",
        flags: { check: true, projectRoot: root, surface: "codex", ...(approvalId ? { approvalId } : {}) },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: [],
        runtimeStore: store,
        requireHostCommandGovernance: true
      }) as Promise<{ hosts: Array<{ reachable: boolean }> }>;

    const approvalId = await requiredHostCommandApproval(() => invoke());
    expect(() => readFileSync(spawnMarker, "utf8")).toThrow();
    approveHostCommand(store, approvalId);
    const output = await invoke(approvalId);

    expect(output.hosts[0]?.reachable).toBe(true);
    expect(readFileSync(spawnMarker, "utf8")).toBe("spawned");
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      toolName: "hub_invoke_host_command",
      status: "executed",
      metadata: expect.objectContaining({ resolverId: "ssh-script-v1" })
    }));
  });

  itWithShellFixture("preflights every fleet sync approval and completes through the operator approval surface", async () => {
    writeRegistry();
    const spawnLog = join(root, "sync-spawns.log");
    const gitPath = writeExecutable("sequence-git", [
      `printf 'git:%s\\n' "$*" >> ${JSON.stringify(spawnLog)}`,
      "exit 0"
    ].join("\n"));
    const syncSteps = renderSyncCommands(host).steps;
    const sshPath = writeExecutable("sequence-ssh", [
      `printf 'ssh:sync\\n' >> ${JSON.stringify(spawnLog)}`,
      "printf '__SERAI_BEFORE__before-sync\\n'",
      ...syncSteps.map((step) => `printf '__SERAI_STEP__${step.name}:1\\n'`),
      "printf '__SERAI_AFTER__after-sync\\n'"
    ].join("\n"));
    process.env.SERAI_FLEET_GIT_PATH = gitPath;
    process.env.SERAI_FLEET_SSH_PATH = sshPath;

    const store = new InMemoryHubStore(createDemoDataset());

    const invoke = (sequence?: string[]) => handleFleetRemoteCommand({
      command: "fleet:sync",
      flags: {
        host: host.name,
        projectRoot: root,
        surface: "codex",
        ...(sequence ? { approvalSequence: sequence.join(",") } : {})
      },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [],
      runtimeStore: store,
      requireHostCommandGovernance: true
    }) as Promise<{ host: string; beforeSha: string; afterSha: string }>;

    let preflightError: unknown;
    try {
      await invoke();
    } catch (error) {
      preflightError = error;
    }
    expect(preflightError).toMatchObject({
      code: "fleet_remote_host_command_approvals_required",
      missingApprovals: [
        expect.objectContaining({ index: 0, resolverId: "git-v1", approvalId: expect.any(String) }),
        expect.objectContaining({ index: 1, resolverId: "git-v1", approvalId: expect.any(String) }),
        expect.objectContaining({ index: 2, resolverId: "ssh-script-v1", approvalId: expect.any(String) })
      ],
      retryApprovalSequence: expect.any(String),
      hint: expect.stringContaining("hub approval decide")
    });
    const approvalIds = (preflightError as {
      missingApprovals: Array<{ approvalId: string; decideCommand: string }>;
      retryApprovalSequence: string;
      hint: string;
    }).missingApprovals.map((missing) => missing.approvalId);
    expect(new Set(approvalIds).size).toBe(3);
    expect((preflightError as { retryApprovalSequence: string }).retryApprovalSequence).toBe(approvalIds.join(","));
    for (const approvalId of approvalIds) {
      expect((preflightError as { hint: string }).hint).toContain(approvalId);
    }
    expect(() => readFileSync(spawnLog, "utf8")).toThrow();
    expect(approvalIds.map((approvalId) =>
      store.snapshot().approvals.find((approval) => approval.id === approvalId)?.consumedReceiptId
    )).toEqual([undefined, undefined, undefined]);

    await expectAsyncErrorCode(
      () => invoke([approvalIds[0]!, approvalIds[0]!, approvalIds[2]!]),
      "invalid_approval_sequence"
    );
    for (const approvalId of approvalIds) {
      await handleGovernanceCommand({
        command: "approval:decide",
        flags: {
          approval: approvalId,
          decision: "approve",
          reason: "operator approved the complete fleet sync preflight plan",
          ownerOverride: true
        },
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      });
    }

    const output = await invoke(approvalIds);

    expect(output).toMatchObject({
      host: host.name,
      beforeSha: "before-sync",
      afterSha: "after-sync"
    });
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toEqual([
      "git:fetch origin main",
      "git:merge-base --is-ancestor HEAD origin/main",
      "ssh:sync"
    ]);
    const consumedReceiptIds = approvalIds.map((approvalId) =>
      store.snapshot().approvals.find((approval) => approval.id === approvalId)?.consumedReceiptId
    );
    expect(consumedReceiptIds).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String)
    ]);
    expect(new Set(consumedReceiptIds).size).toBe(3);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_invoke_host_command" && receipt.status === "executed"
    )).toHaveLength(3);

    const spawnLogAfterSuccess = readFileSync(spawnLog, "utf8");
    await invoke(approvalIds);
    expect(readFileSync(spawnLog, "utf8")).toBe(spawnLogAfterSuccess);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_invoke_host_command" && receipt.status === "executed"
    )).toHaveLength(3);
  });

  it("issues each preflighted host-command ticket immediately before its governed step", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T12:00:00.000Z"));
    const executablePath = realpathSync(process.execPath);
    const executableSha256 = await sha256HostFile(executablePath);
    const firstStep = {
      kind: "ssh",
      input: {
        executablePath,
        executableSha256,
        target: "fleet@example.test",
        script: {
          rendererId: "probe",
          params: { repoPath: "/opt/serai", envFile: "/opt/serai/fixture.env", providers: ["codex"] }
        },
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe,
        outputLimitBytes: 64 * 1024,
        execute: async () => {
          vi.setSystemTime(new Date(Date.now() + MAX_HOST_COMMAND_TICKET_TTL_MS + 1));
          return { exitCode: 0, stdout: "first", stderr: "", durationMs: MAX_HOST_COMMAND_TICKET_TTL_MS + 1 };
        }
      }
    } as const satisfies FleetRemoteHostCommandGovernanceStep;
    const secondStep = {
      kind: "ssh",
      input: {
        executablePath,
        executableSha256,
        target: "fleet@example.test",
        script: { rendererId: "store-assertion", params: { envFile: "/opt/serai/fixture.env" } },
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe,
        outputLimitBytes: 64 * 1024,
        execute: async () => ({ exitCode: 0, stdout: "second", stderr: "", durationMs: 1 })
      }
    } as const satisfies FleetRemoteHostCommandGovernanceStep;
    const steps = [firstStep, secondStep];
    const { store, governance: initial } = hostCommandGovernance();

    let preflightError: unknown;
    try {
      await initial.preflight(steps);
    } catch (error) {
      preflightError = error;
    }
    const approvalIds = (preflightError as {
      missingApprovals: Array<{ approvalId: string }>;
    }).missingApprovals.map((missing) => missing.approvalId);
    expect(approvalIds).toHaveLength(2);
    approvalIds.forEach((approvalId) => approveHostCommand(store, approvalId));

    const { governance: approved } = hostCommandGovernance({ store, approvalIds });
    await approved.preflight(steps);
    await expect(approved.invokeSsh(firstStep.input)).resolves.toMatchObject({ output: { stdout: "first" } });
    await expect(approved.invokeSsh(secondStep.input)).resolves.toMatchObject({ output: { stdout: "second" } });
  });

  it("resumes a completed governed step from its receipt-backed full result", async () => {
    const executablePath = realpathSync(process.execPath);
    const executableSha256 = await sha256HostFile(executablePath);
    const fullOutput = JSON.stringify({ payload: "x".repeat(512) });
    let firstExecutions = 0;
    const firstStep = {
      kind: "ssh",
      input: {
        executablePath,
        executableSha256,
        target: "fleet@example.test",
        script: {
          rendererId: "probe",
          params: { repoPath: "/opt/serai", envFile: "/opt/serai/fixture.env", providers: ["codex"] }
        },
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe,
        outputLimitBytes: 64 * 1024,
        execute: async () => {
          firstExecutions += 1;
          return { exitCode: 0, stdout: fullOutput, stderr: "", durationMs: 1 };
        }
      }
    } as const satisfies FleetRemoteHostCommandGovernanceStep;
    const secondStep = {
      kind: "ssh",
      input: {
        executablePath,
        executableSha256,
        target: "fleet@example.test",
        script: { rendererId: "store-assertion", params: { envFile: "/opt/serai/fixture.env" } },
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe,
        outputLimitBytes: 64 * 1024,
        execute: async () => ({ exitCode: 0, stdout: "second", stderr: "", durationMs: 1 })
      }
    } as const satisfies FleetRemoteHostCommandGovernanceStep;
    const steps = [firstStep, secondStep];
    const { store, governance: initial } = hostCommandGovernance();
    let preflightError: unknown;
    try {
      await initial.preflight(steps);
    } catch (error) {
      preflightError = error;
    }
    const approvalIds = (preflightError as {
      missingApprovals: Array<{ approvalId: string }>;
    }).missingApprovals.map((missing) => missing.approvalId);
    approvalIds.forEach((approvalId) => approveHostCommand(store, approvalId));

    const { governance: firstRun } = hostCommandGovernance({ store, approvalIds });
    await firstRun.preflight(steps);
    await firstRun.invokeSsh(firstStep.input);
    expect(firstExecutions).toBe(1);

    const { governance: retry } = hostCommandGovernance({ store, approvalIds });
    await retry.preflight(steps);
    await expect(retry.invokeSsh(firstStep.input)).resolves.toMatchObject({
      output: { stdout: fullOutput }
    });
    expect(firstExecutions).toBe(1);
    await expect(retry.invokeSsh(secondStep.input)).resolves.toMatchObject({ output: { stdout: "second" } });
  });

  itWithShellFixture("preflights every host-check probe before spawning any host", async () => {
    const secondHost = { ...host, name: "contabo-two", ssh: "contabo-two" };
    writeRegistry([host, secondHost]);
    const spawnLog = join(root, "host-check-spawns.log");
    process.env.SERAI_FLEET_SSH_PATH = writeExecutable("host-check-ssh", [
      `printf 'ssh:%s\\n' "$*" >> ${JSON.stringify(spawnLog)}`,
      "exit 0"
    ].join("\n"));
    const store = new InMemoryHubStore(createDemoDataset());

    const plan = await requiredHostCommandApprovalPlan(() => handleFleetRemoteCommand({
      command: "fleet:hosts",
      flags: { check: true, projectRoot: root, surface: "codex" },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [],
      runtimeStore: store,
      requireHostCommandGovernance: true
    }));

    expect(plan.resolvers).toEqual(["ssh-script-v1", "ssh-script-v1"]);
    expect(() => readFileSync(spawnLog, "utf8")).toThrow();
  });

  itWithShellFixture("preflights onboard before a policy denial can permit partial sync or provisioning", async () => {
    writeRegistry();
    const spawnLog = join(root, "onboard-preflight-spawns.log");
    process.env.SERAI_FLEET_GIT_PATH = writeExecutable("onboard-preflight-git", [
      `printf 'git:%s\\n' "$*" >> ${JSON.stringify(spawnLog)}`,
      "exit 0"
    ].join("\n"));
    process.env.SERAI_FLEET_SSH_PATH = writeExecutable("onboard-preflight-ssh", [
      `printf 'ssh:%s\\n' "$*" >> ${JSON.stringify(spawnLog)}`,
      "exit 0"
    ].join("\n"));
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleFleetRemoteCommand({
      command: "fleet:onboard",
      flags: { host: host.name, user: "user_avenox", projectRoot: root, surface: "codex" },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [],
      runtimeStore: store,
      requireHostCommandGovernance: true
    })).rejects.toMatchObject({ code: "fleet_remote_governance_blocked" });
    expect(() => readFileSync(spawnLog, "utf8")).toThrow();
  });

  itWithShellFixture("preflights readiness, artifact read, and remote launch as one exact plan", async () => {
    writeRegistry([{ ...host, providers: ["codex", "claude"] }]);
    const spawnLog = join(root, "remote-preflight-spawns.log");
    process.env.SERAI_FLEET_SSH_PATH = writeExecutable("remote-preflight-ssh", [
      `printf 'ssh:%s\\n' "$*" >> ${JSON.stringify(spawnLog)}`,
      "exit 0"
    ].join("\n"));
    const store = new InMemoryHubStore(createDemoDataset());

    const plan = await requiredHostCommandApprovalPlan(() => handleFleetRemoteCommand({
      command: "fleet:remote",
      flags: { host: host.name, projectRoot: root, surface: "codex" },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["fleet", "remote", "--host", host.name, "--", "launch", "--file", "fleets/lanes.json"],
      runtimeStore: store,
      requireHostCommandGovernance: true
    }));

    expect(plan.resolvers).toEqual(["ssh-script-v1", "ssh-script-v1", "ssh-script-v1"]);
    expect(() => readFileSync(spawnLog, "utf8")).toThrow();
    expect(existsSync(join(root, ".serai", "cache", "fleet-remote-launches"))).toBe(false);
  });

  itWithShellFixture("resumes collect discovery receipts before preflighting and executing its derived lane plan", async () => {
    writeRegistry();
    const spawnLog = join(root, "collect-preflight-spawns.log");
    const manifestFixture: RemoteCollectManifest = {
      fanOutGroupId: "group-1",
      lanes: [{
        laneId: "lane-a",
        baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        worktreePath: "/opt/serai-fleet/.serai/cache/fleets/group-1/lane-a",
        status: "completed"
      }]
    };
    process.env.SERAI_FLEET_SSH_PATH = writeExecutable("collect-preflight-ssh", [
      "case \"$*\" in",
      `  *conductor.journal.jsonl*) printf 'ssh:journal\\n' >> ${JSON.stringify(spawnLog)}; printf 'missing\\n' >&2; exit 1 ;;`,
      `  *manifest.json*) printf 'ssh:manifest\\n' >> ${JSON.stringify(spawnLog)}; printf '%s\\n' '${JSON.stringify(manifestFixture)}'; exit 0 ;;`,
      `  *__SERAI_COLLECT__*) printf 'ssh:collect\\n' >> ${JSON.stringify(spawnLog)}; printf '__SERAI_COLLECT__0\\t\\n'; exit 0 ;;`,
      "  *) exit 2 ;;",
      "esac"
    ].join("\n"));
    process.env.SERAI_FLEET_GIT_PATH = writeExecutable("collect-preflight-git", [
      "case \"$*\" in",
      `  *'remote get-url contabo-fleet'*) printf 'git:get-url\\n' >> ${JSON.stringify(spawnLog)}; printf 'ssh://contabo/opt/serai-fleet\\n'; exit 0 ;;`,
      "  *) exit 2 ;;",
      "esac"
    ].join("\n"));
    const store = new InMemoryHubStore(createDemoDataset());
    const invoke = (approvalIds?: string[]) => handleFleetRemoteCommand({
      command: "fleet:collect",
      flags: {
        host: host.name,
        manifest: ".serai/fleet/manifest.json",
        projectRoot: root,
        surface: "codex",
        ...(approvalIds ? { approvalSequence: approvalIds.join(",") } : {})
      },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [],
      runtimeStore: store,
      requireHostCommandGovernance: true
    });

    const discovery = await requiredHostCommandApprovalPlan(() => invoke());
    expect(discovery.resolvers).toEqual(["ssh-script-v1", "ssh-script-v1", "git-v1"]);
    expect(() => readFileSync(spawnLog, "utf8")).toThrow();
    discovery.approvalIds.forEach((approvalId) => approveHostCommand(store, approvalId));

    const derived = await requiredHostCommandApprovalPlan(() => invoke(discovery.approvalIds));
    expect(derived.resolvers).toEqual(["ssh-script-v1"]);
    const completeSequence = derived.retryApprovalSequence.split(",");
    expect(completeSequence.slice(0, 3)).toEqual(discovery.approvalIds);
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(3);
    derived.approvalIds.forEach((approvalId) => approveHostCommand(store, approvalId));

    await expect(invoke(completeSequence)).resolves.toMatchObject({
      group: "group-1",
      branches: [],
      suggestedOrder: []
    });
    const spawns = readFileSync(spawnLog, "utf8").trim().split("\n");
    expect(spawns).toHaveLength(4);
    expect(spawns).toEqual(["ssh:manifest", "ssh:journal", "git:get-url", "ssh:collect"]);
  });

  it("parses a valid registry", () => {
    writeRegistry();
    expect(loadHostsRegistry(root)).toEqual({ schemaVersion: 1, hosts: [host] });
  });

  it("parses an explicit mixed-provider host registry", () => {
    writeRegistry([claudeHost]);
    expect(loadHostsRegistry(root)).toEqual({ schemaVersion: 1, hosts: [claudeHost] });
  });

  it("treats a missing registry as an empty v1 registry", () => {
    // Read-only and executable-free, so it may live in TMPDIR — and must: the shared fixture root
    // sits inside the checkout, whose committed .serai/hosts.json the ancestor walk would find.
    const isolated = mkdtempSync(join(tmpdir(), "serai-fleet-remote-empty-"));
    ownedRegistryRoots.push(isolated);
    try {
      expect(loadHostsRegistry(isolated)).toEqual({ schemaVersion: 1, hosts: [] });
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it("resolves the nearest ancestor registry when invoked from a nested directory", async () => {
    writeRegistry();
    const nested = join(root, "apps", "cli", "fixture");
    mkdirSync(nested, { recursive: true });
    const previousCwd = process.cwd();
    process.chdir(nested);
    try {
      // process.cwd() is realpath-resolved (macOS /var -> /private/var), so anchor on the realpath.
      const realRoot = realpathSync(root);
      expect(resolveFleetRemoteRepoRoot(process.cwd())).toBe(realRoot);
      expect(loadHostsRegistry(process.cwd())).toEqual({ schemaVersion: 1, hosts: [host] });
      const output = await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:hosts",
        flags: {},
        workspaceId,
        argv: [],
        transport: new FakeTransport(() => { throw new Error("transport must not run"); })
      }) as { registryPath: string; hosts: FleetRemoteHost[] };

      expect(output.registryPath).toBe(join(realRoot, ".serai", "hosts.json"));
      expect(output.hosts).toEqual([expect.objectContaining(host)]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("stops the registry ancestor walk at the nearest Git worktree", () => {
    // The outer directory carries a registry of its own; a repository nested inside it must not
    // inherit it, nor have the outer directory become its fleet repository root.
    writeRegistry();
    const repo = join(root, "isolated-repo");
    const nested = join(repo, "apps", "cli");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    expect(resolveFleetRemoteRepoRoot(nested)).toBe(repo);
    expect(resolveFleetRemoteRepoRoot(repo)).toBe(repo);
    expect(loadHostsRegistry(nested)).toEqual({ schemaVersion: 1, hosts: [] });
    // The outer registry is still what its own directory resolves.
    expect(loadHostsRegistry(root)).toEqual({ schemaVersion: 1, hosts: [host] });
  });

  it("treats a `.git` file (linked worktree or submodule) as the same stop marker", () => {
    writeRegistry();
    const worktree = join(root, "linked-worktree");
    const nested = join(worktree, "packages", "core");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere/.git/worktrees/linked-worktree\n", "utf8");

    expect(resolveFleetRemoteRepoRoot(nested)).toBe(worktree);
    expect(loadHostsRegistry(nested)).toEqual({ schemaVersion: 1, hosts: [] });
  });

  it("still resolves a registry that sits at the Git root itself", () => {
    writeRegistry();
    const repo = join(root, "registered-repo");
    const nested = join(repo, "apps", "cli");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(repo, ".serai", "hosts.json"), `${JSON.stringify({ schemaVersion: 1, hosts: [claudeHost] })}\n`, "utf8");

    expect(resolveFleetRemoteRepoRoot(nested)).toBe(repo);
    expect(loadHostsRegistry(nested)).toEqual({ schemaVersion: 1, hosts: [claudeHost] });
  });

  describe("committed registry guard", () => {
    const committedRegistryRoot = checkoutRoot;

    it("anchors on a checkout that really carries a committed registry", () => {
      // Without this the trip tests below would prove nothing: the walk would stop elsewhere.
      expect(existsSync(join(committedRegistryRoot, ".serai", "hosts.json"))).toBe(true);
      expect(resolveFleetRemoteRepoRoot(root)).toBe(committedRegistryRoot);
    });

    it("refuses loadHostsRegistry from a fixture root that has no registry of its own", () => {
      let thrown: unknown;
      try {
        loadHostsRegistry(root);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FleetRemoteRegistryGuardError);
      expect((thrown as FleetRemoteRegistryGuardError).registryRoot).toBe(committedRegistryRoot);
      expect((thrown as Error).message).toMatch(/^fleet-remote test resolved the host registry root .* outside the fixture root\(s\) /);
      const trips = registryGuard.takeTrips();
      expect(trips).toHaveLength(1);
      expect(trips[0]).toBe(thrown);
    });

    it.each([
      { name: "an explicit --projectRoot", flags: () => ({ projectRoot: root }) },
      { name: "a blank --projectRoot falling back to the working directory", flags: () => ({ projectRoot: "  " }) },
      { name: "the working directory", flags: () => ({}) }
    ])("refuses the handler before it runs when the registry comes from $name", async ({ flags }) => {
      const nested = join(root, "apps", "cli", "fixture");
      mkdirSync(nested, { recursive: true });
      const previousCwd = process.cwd();
      const transport = new FakeTransport(() => { throw new Error("transport must not run"); });
      process.chdir(nested);
      try {
        await expect(handleFleetRemoteCommand({
          requireHostCommandGovernance: false,
          command: "fleet:hosts",
          flags: flags(),
          workspaceId,
          argv: [],
          transport
        })).rejects.toBeInstanceOf(FleetRemoteRegistryGuardError);
      } finally {
        process.chdir(previousCwd);
      }
      expect(transport.calls).toEqual([]);
      expect(registryGuard.takeTrips().map((trip) => trip.registryRoot)).toEqual([committedRegistryRoot]);
    });

    it("refuses the checkout itself and a directory the test does not own", () => {
      const foreign = mkdtempSync(join(tmpdir(), "serai-fleet-remote-foreign-"));
      try {
        expect(() => registryGuard.assertFixtureRegistry(checkoutRoot)).toThrow(FleetRemoteRegistryGuardError);
        expect(() => loadHostsRegistry(foreign)).toThrow(FleetRemoteRegistryGuardError);
        expect(registryGuard.takeTrips()).toHaveLength(2);
        ownedRegistryRoots.push(foreign);
        expect(loadHostsRegistry(foreign)).toEqual({ schemaVersion: 1, hosts: [] });
      } finally {
        rmSync(foreign, { recursive: true, force: true });
      }
    });

    it("accepts a fixture registry and reports nothing", () => {
      writeRegistry();
      expect(registryGuard.assertFixtureRegistry(join(root, "apps"))).toBe(realpathSync(root));
      expect(loadHostsRegistry(root)).toEqual({ schemaVersion: 1, hosts: [host] });
      expect(registryGuard.takeTrips()).toEqual([]);
    });

    it("keeps reporting a refusal the test swallowed until the suite collects it", () => {
      expect(() => loadHostsRegistry(root)).toThrow();
      // What afterEach asserts is empty; a test that does not drain it fails there.
      expect(registryGuard.takeTrips().map((trip) => trip.startDir)).toEqual([root]);
      expect(registryGuard.takeTrips()).toEqual([]);
    });
  });

  it("rejects unsupported schema versions with the stable code", () => {
    writeRegistry([], 2);
    expectErrorCode(() => loadHostsRegistry(root), "unsupported_hosts_schema");
  });

  it("rejects duplicate host names with the stable code", () => {
    writeRegistry([host, { ...host }]);
    expectErrorCode(() => loadHostsRegistry(root), "duplicate_host_name");
  });

  it.each([
    ["uppercase", { ...host, name: "Not-Kebab" }, "invalid_host_name"],
    ["empty ssh", { ...host, ssh: "" }, "invalid_host_ssh"],
    ["option-like ssh", { ...host, ssh: "-oProxyCommand=malicious" }, "invalid_host_ssh"],
    ["whitespace in ssh", { ...host, ssh: "fleet host" }, "invalid_host_ssh"],
    ["relative repoPath", { ...host, repoPath: "opt/serai-fleet" }, "invalid_host_path"],
    ["relative envFile", { ...host, envFile: "opt/serai-fleet/.env" }, "invalid_host_path"],
    ["unknown profile", { ...host, profile: "oversized" }, "invalid_host_profile"],
    ["maxLanes below range", { ...host, maxLanes: 0 }, "invalid_host_max_lanes"],
    ["maxLanes above range", { ...host, maxLanes: 33 }, "invalid_host_max_lanes"],
    ["fractional maxLanes", { ...host, maxLanes: 1.5 }, "invalid_host_max_lanes"],
    ["empty providers", { ...host, providers: [] }, "invalid_host_providers"],
    ["unknown provider", { ...host, providers: ["codex", "openclaw"] }, "invalid_host_providers"],
    ["duplicate provider", { ...host, providers: ["claude", "claude"] }, "invalid_host_providers"],
    ["non-array providers", { ...host, providers: "claude" }, "invalid_host_providers"]
  ])("rejects %s", (_label, invalidHost, code) => {
    writeRegistry([invalidHost]);
    expectErrorCode(() => loadHostsRegistry(root), code);
  });

  it("reports the invalid maxLanes host/value and inclusive range hint", () => {
    writeRegistry([{ ...host, maxLanes: 99 }]);
    try {
      loadHostsRegistry(root);
      throw new Error("Expected invalid_host_max_lanes");
    } catch (error) {
      expect(error).toMatchObject({
        code: "invalid_host_max_lanes",
        message: "Host \"contabo\" has invalid maxLanes value 99.",
        hint: "Set maxLanes to an integer from 1..32 inclusive."
      });
    }
  });

  it("rejects unknown host lookups and lists registered names", () => {
    const registry = { schemaVersion: 1 as const, hosts: [host, { ...host, name: "backup", ssh: "backup" }] };
    try {
      resolveHost(registry, "missing");
      throw new Error("Expected unknown_host");
    } catch (error) {
      expect(error).toMatchObject({ code: "unknown_host", hint: "Registered hosts: backup, contabo." });
    }
  });
});

describe("renderSyncCommands", () => {
  it("renders the complete fast-forward/install/build sequence and sources only the env path", () => {
    const rendered = renderSyncCommands(host);
    expect(rendered.steps.map((step) => step.name)).toEqual([
      "fetch",
      "checkout-main",
      "pull-main",
      "install",
      "build-core",
      "build-bench",
      "build-mcp-server",
      "build-cli-bundle",
      "harness-update"
    ]);
    expect(rendered.command).toContain("set -euo pipefail");
    expect(rendered.command).toContain("git pull --ff-only origin main");
    expect(rendered.command).toContain(". '/opt/serai-fleet/.env'");
    expect(rendered.command).toContain("corepack pnpm --filter @serai/cli build");
    expect(rendered.command).toContain("node apps/cli/dist/hub-cli.bundle.mjs update --surfaces codex --json");
    expect(rendered.command).not.toContain("claude-code");
    expect(rendered.command).toContain("__SERAI_HARNESS_WARN__");
    expect(rendered.command.indexOf("corepack pnpm --filter @serai/cli build")).toBeLessThan(
      rendered.command.indexOf("node apps/cli/dist/hub-cli.bundle.mjs update --surfaces codex --json")
    );
    expect(rendered.command).not.toMatch(/SERAI_[A-Z0-9_]+=/);
  });

  it("installs every declared provider surface without changing the default Codex command", () => {
    const mixed = renderSyncCommands(claudeHost);
    expect(mixed.command).toContain("node apps/cli/dist/hub-cli.bundle.mjs update --surfaces codex,claude-code --json");
    expect(renderSyncCommands(host).command).toContain("update --surfaces codex --json");
    expect(renderSyncCommands(host).command).not.toContain("claude-code");
  });

  it("adds the required commit check after fetch", () => {
    const rendered = renderSyncCommands(host, { require: requiredCommit.toUpperCase() });
    expect(rendered.steps.map((step) => step.name)).toEqual([
      "fetch",
      "require-sha",
      "require-origin-main",
      "checkout-main",
      "pull-main",
      "require-head",
      "install",
      "build-core",
      "build-bench",
      "build-mcp-server",
      "build-cli-bundle",
      "harness-update"
    ]);
    expect(rendered.command).toContain(`git cat-file -e '${requiredCommit}^{commit}'`);
    expect(rendered.command).toContain("__SERAI_ERROR__require_sha_mismatch");
    expect(rendered.command).toContain("git rev-parse 'origin/main^{commit}'");
    expect(rendered.command).toContain("git rev-parse 'HEAD^{commit}'");
    expect(rendered.command.indexOf("git fetch origin")).toBeLessThan(rendered.command.indexOf("git cat-file -e"));
    expect(rendered.command.indexOf("require_sha_mismatch")).toBeLessThan(rendered.command.indexOf("git checkout main"));
  });

  it.each([
    "origin/main",
    "main",
    "v1.2.3",
    "HEAD~1",
    "deadbeef",
    `${requiredCommit}^{}`
  ])("rejects mutable or abbreviated require target %s", (require) => {
    expectErrorCode(() => renderSyncCommands(host, { require }), "invalid_require_sha");
  });
});

describe("fleet sync handler", () => {
  it("refuses a local HEAD that is not an ancestor of origin/main", async () => {
    writeRegistry();
    const gitCalls: string[][] = [];
    const localGit: LocalGitRunner = (args) => {
      gitCalls.push(args);
      return result({ code: args[0] === "merge-base" ? 1 : 0 });
    };
    const transport = new FakeTransport(() => result());

    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:sync",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit
    }), "unpushed_local_main");

    expect(gitCalls).toEqual([
      ["fetch", "origin", "main"],
      ["merge-base", "--is-ancestor", "HEAD", "origin/main"]
    ]);
    expect(transport.calls).toHaveLength(0);
  });

  it("bypasses the local push check only with --skipPushCheck", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({
      stdout: "__SERAI_BEFORE__aaa111\n__SERAI_AFTER__bbb222\n"
    }));
    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:sync",
      flags: { projectRoot: root, host: "contabo", skipPushCheck: true },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit: () => { throw new Error("local git must not run"); }
    });

    expect(output).toMatchObject({ host: "contabo", beforeSha: "aaa111", afterSha: "bbb222" });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.opts).toEqual({ timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.sync });
  });

  it("maps a failed required commit check to require_sha_missing", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ code: 44, stderr: "__SERAI_ERROR__require_sha_missing\n" }));
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:sync",
      flags: { projectRoot: root, host: "contabo", skipPushCheck: true, require: requiredCommit },
      workspaceId,
      argv: [],
      transport
    }), "require_sha_missing");
  });

  it("maps an origin/main or final HEAD mismatch to require_sha_mismatch", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ code: 45, stderr: "__SERAI_ERROR__require_sha_mismatch\n" }));
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:sync",
      flags: { projectRoot: root, host: "contabo", skipPushCheck: true, require: requiredCommit },
      workspaceId,
      argv: [],
      transport
    }), "require_sha_mismatch");
  });

  it.each(["origin/main", "HEAD~1", "deadbeef"])(
    "rejects non-immutable --require %s before local or remote execution",
    async (require) => {
      writeRegistry();
      const transport = new FakeTransport(() => {
        throw new Error("remote transport must not run");
      });
      let localGitCalled = false;

      await expectAsyncErrorCode(
        () =>
          handleFleetRemoteCommand({
            requireHostCommandGovernance: false,
            command: "fleet:sync",
            flags: { projectRoot: root, host: "contabo", require },
            workspaceId,
            argv: [],
            transport,
            localGit: () => {
              localGitCalled = true;
              return result();
            }
          }),
        "invalid_require_sha"
      );

      expect(localGitCalled).toBe(false);
      expect(transport.calls).toHaveLength(0);
    }
  );
});

const ownerUserId = "5e1a0044-0000-4000-8000-000000000044";
const onboardSyncStdout = "__SERAI_BEFORE__aaa111\n__SERAI_AFTER__bbb222\n";
const onboardProbeStdout = "bbb222\nv22.0.0\ncodex-cli 1.2.3\ntrue\n1750000000\ntrue\nfalse\ntrue\ntrue\n0\n";
const claudeProbeStdout = `${onboardProbeStdout}claude-code 2.1.220\ntrue\ntrue\n`;

function onboardTransport(overrides: {
  sync?: RemoteTransportResult;
  store?: RemoteTransportResult;
  mint?: RemoteTransportResult;
  update?: RemoteTransportResult;
  skills?: RemoteTransportResult;
  probe?: RemoteTransportResult;
} = {}): FakeTransport {
  return new FakeTransport((_target, command) => {
    if (command.includes("__SERAI_BEFORE__")) {
      return overrides.sync ?? result({ stdout: onboardSyncStdout });
    }
    if (command.includes("__SERAI_STORE_OK__")) {
      return overrides.store ?? result({ stdout: "__SERAI_STORE_OK__1\n" });
    }
    if (command.includes("scripts/fleet-host-mint-token.mjs")) {
      return overrides.mint ?? result({
        stdout: `${JSON.stringify({
          expiresAt: "2026-07-17T18:00:00.000Z",
          jti: "5e1a0049-0000-4000-8000-000000000049",
          token: "TOP_SECRET_TOKEN_MUST_NOT_LEAK"
        })}\n`
      });
    }
    if (command.includes(" sync-skills --pull --apply --json")) {
      return overrides.skills ?? result({ stdout: "{\"pulled\":2}\n" });
    }
    if (command.includes(" update --surfaces ")) {
      return overrides.update ?? result({ stdout: "{\"changed\":true,\"healed\":[{},{}],\"skipped\":[{}]}\n" });
    }
    if (command.includes("git -C '/opt/serai-fleet' rev-parse --short HEAD")) {
      return overrides.probe ?? result({ stdout: onboardProbeStdout });
    }
    throw new Error(`Unexpected onboard command: ${command}`);
  });
}

describe("fleet onboard handler", () => {
  it("runs the five provisioning steps in order and returns only safe mint metadata", async () => {
    writeRegistry();
    const transport = onboardTransport();

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit: () => { throw new Error("local git must not run"); }
    }) as Record<string, unknown>;

    expect(transport.calls).toHaveLength(5);
    expect(transport.calls[0]?.command).toContain("git fetch origin");
    expect(transport.calls[1]?.command).toContain("__SERAI_STORE_OK__1");
    expect(transport.calls[1]?.command).toContain('${SUPABASE_SERVICE_ROLE_KEY:-}');
    expect(transport.calls[1]?.command).toContain('[ "${SERAI_RUNTIME_MODE:-}" != demo ]');
    expect(transport.calls[1]?.command).not.toMatch(/SERAI_[A-Z0-9_]+=/);
    expect(transport.calls[2]?.command).toContain("scripts/fleet-host-mint-token.mjs");
    expect(transport.calls[2]?.command).toContain(`--user '${ownerUserId}'`);
    expect(transport.calls[2]?.command).toContain(`--actor '${actorId}'`);
    expect(transport.calls[2]?.command).toContain("--expires-seconds 21600");
    expect(transport.calls[3]?.command).toContain("update --surfaces codex --json");
    expect(transport.calls[3]?.command).toContain(`. '${host.envFile}'`);
    expect(transport.calls[4]?.command).toContain("$HOME/.local/bin/hub");
    expect(transport.calls.map((call) => call.opts?.timeoutMs)).toEqual([
      FLEET_REMOTE_TIMEOUT_BUDGETS.sync,
      FLEET_REMOTE_TIMEOUT_BUDGETS.probe,
      FLEET_REMOTE_TIMEOUT_BUDGETS.mint,
      FLEET_REMOTE_TIMEOUT_BUDGETS.write,
      FLEET_REMOTE_TIMEOUT_BUDGETS.probe
    ]);
    expect(output).toMatchObject({
      host: "contabo",
      sync: {
        beforeSha: "aaa111",
        afterSha: "bbb222",
        steps: expect.arrayContaining([expect.objectContaining({ name: "harness-update", ok: true })]),
        durationMs: expect.any(Number)
      },
      storeEnvReady: true,
      mint: {
        expiresAt: "2026-07-17T18:00:00.000Z",
        jti: "5e1a0049-0000-4000-8000-000000000049"
      },
      harness: { changed: true, healed: 2, skipped: 1 },
      gate: {
        bundlePresent: true,
        hubShimExec: true,
        agentTokenPresent: false,
        storeEnvReady: true,
        hubTokenPresent: true
      },
      onboarded: true
    });
    expect(JSON.stringify(output)).not.toContain("TOP_SECRET_TOKEN_MUST_NOT_LEAK");
  });

  it("installs and gates the Claude surface for a declared mixed-provider host", async () => {
    writeRegistry([claudeHost]);
    const transport = onboardTransport({ probe: result({ stdout: claudeProbeStdout }) });

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      actorId,
      argv: [],
      transport,
      localGit: () => { throw new Error("local git must not run"); }
    }) as { gate: Record<string, unknown> };

    expect(transport.calls[0]?.command).toContain("update --surfaces codex,claude-code --json");
    expect(transport.calls[3]?.command).toContain("update --surfaces codex,claude-code --json");
    expect(transport.calls[4]?.command).toContain("claude auth status --json");
    expect(output.gate).toMatchObject({
      claudeVersion: "claude-code 2.1.220",
      claudeBinaryReady: true,
      claudeAuthReady: true,
      claudeAgentTokenPresent: true
    });
  });

  it.each([
    ["binary", `${onboardProbeStdout}missing\nfalse\ntrue\n`, "claudeBinaryReady"],
    ["auth", `${onboardProbeStdout}claude-code 2.1.220\nfalse\ntrue\n`, "claudeAuthReady"],
    ["surface identity", `${onboardProbeStdout}claude-code 2.1.220\ntrue\nfalse\n`, "claudeAgentTokenPresent"]
  ])("fails onboarding when Claude %s readiness is missing", async (_label, stdout, assertion) => {
    writeRegistry([claudeHost]);
    try {
      await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:onboard",
        flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
        workspaceId,
        actorId,
        argv: [],
        transport: onboardTransport({ probe: result({ stdout }) }),
        localGit: () => { throw new Error("local git must not run"); }
      });
      throw new Error("Expected onboard_gate_failed");
    } catch (error) {
      expect(error).toMatchObject({ code: "onboard_gate_failed" });
      expect((error as Error).message).toContain(assertion);
    }
  });

  it("requires the owner user flag with the stable missing_required_flags code", async () => {
    writeRegistry();
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", skipPushCheck: true },
      workspaceId,
      actorId,
      argv: [],
      transport: new FakeTransport(() => { throw new Error("transport must not run"); })
    }), "missing_required_flags");
  });

  it("requires an actor from --actor or the bound input identity", async () => {
    writeRegistry();
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      argv: [],
      transport: new FakeTransport(() => { throw new Error("transport must not run"); })
    }), "onboard_actor_missing");
  });

  it.each([
    [44, "onboard_env_missing"],
    [45, "onboard_store_env_unsatisfied"]
  ])("maps store assertion exit %i to %s", async (code, expectedCode) => {
    writeRegistry();
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      actorId,
      argv: [],
      transport: onboardTransport({ store: result({ code }) })
    }), expectedCode);
  });

  it("maps a failed mint to onboard_mint_failed", async () => {
    writeRegistry();
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      actorId,
      argv: [],
      transport: onboardTransport({ mint: result({ code: 1, stderr: "mint failed\n" }) })
    }), "onboard_mint_failed");
  });

  it("maps a failed harness update to onboard_update_failed", async () => {
    writeRegistry();
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
      workspaceId,
      actorId,
      argv: [],
      transport: onboardTransport({ update: result({ code: 1, stderr: "update failed\n" }) })
    }), "onboard_update_failed");
  });

  it("names every failed required gate assertion", async () => {
    writeRegistry();
    const probe = result({ stdout: "bbb222\nv22.0.0\ncodex-cli 1.2.3\nfalse\n0\nfalse\ntrue\nfalse\nfalse\n0\n" });
    try {
      await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:onboard",
        flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
        workspaceId,
        actorId,
        argv: [],
        transport: onboardTransport({ probe })
      });
      throw new Error("Expected onboard_gate_failed");
    } catch (error) {
      expect(error).toMatchObject({ code: "onboard_gate_failed" });
      expect((error as Error).message).toContain("bundlePresent, hubShimExec, storeEnvReady, hubTokenPresent");
    }
  });

  it("tolerates a failed optional skill pull and reports its warning", async () => {
    writeRegistry();
    const transport = onboardTransport({ skills: result({ code: 7, stderr: "pull failed\n" }) });
    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:onboard",
      flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true, syncSkills: true },
      workspaceId,
      actorId,
      argv: [],
      transport
    }) as Record<string, unknown>;

    expect(transport.calls).toHaveLength(6);
    expect(transport.calls[4]?.command).toContain("sync-skills --pull --apply --json");
    expect(transport.calls[4]?.opts).toEqual({ timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.write });
    expect(transport.calls[5]?.command).toContain("rev-parse --short HEAD");
    expect(output).toMatchObject({ skillsPull: { warning: "sync-skills exited with code 7." }, onboarded: true });
  });
});

describe("renderRemoteFleetCommand", () => {
  it.each(["plan", "launch", "run", "attend", "status", "doctor", "halt", "resume"])("allows %s", (verb) => {
    expect(renderRemoteFleetCommand(host, verb, [])).toContain(` fleet ${verb}`);
  });

  it.each(["collect", "unknown", ""])("rejects unsupported verb %j", (verb) => {
    expectErrorCode(() => renderRemoteFleetCommand(host, verb, []), "unsupported_remote_verb");
  });

  it("shell-quotes passthrough args containing spaces and quotes", () => {
    const command = renderRemoteFleetCommand(host, "plan", ["--file", "lane plan.json", "Taha's lane"]);
    expect(command).toContain("'lane plan.json'");
    expect(command).toContain("'Taha'\\''s lane'");
  });

  it.each(["run", "resume"])("applies the systemd slice only to %s", (verb) => {
    expect(renderRemoteFleetCommand(host, verb, [])).toContain("systemd-run --scope --slice='serai-fleet.slice' --collect --quiet");
  });

  it("does not apply the slice to non-spawning verbs", () => {
    expect(renderRemoteFleetCommand(host, "status", [])).not.toContain("systemd-run");
  });

  it("does not apply systemd-run when the host has no slice", () => {
    const { slice: _slice, ...withoutSlice } = host;
    expect(renderRemoteFleetCommand(withoutSlice, "run", [])).not.toContain("systemd-run");
  });

  it("uses the injected transport and preserves the -- passthrough boundary", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result());
    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "status", "--manifest", "/tmp/fleet one.json"],
      transport
    });

    expect(output).toMatchObject({ host: "contabo", verb: "status", code: 0 });
    expect(output).toMatchObject({
      receiptMetadata: {
        transportBoundary: {
          localSshProcess: "absolute-executable-argv",
          localShell: false,
          remoteCommand: "quoted-shell-string",
          remoteShell: true
        }
      }
    });
    expect(transport.calls).toEqual([expect.objectContaining({
      target: "contabo",
      opts: { stream: true, timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.remoteVerb },
      command: expect.stringContaining("'/tmp/fleet one.json'")
    })]);
  });

  it("propagates the transport timeout flag in the remote result", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ code: 124, timedOut: true }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "status"],
      transport
    });

    expect(output).toMatchObject({ host: "contabo", verb: "status", code: 124, timedOut: true });
  });

  it("adopts an identical in-flight remote launch instead of spawning twice", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    let launchCalls = 0;
    let releaseFirstLaunch!: (value: RemoteTransportResult) => void;
    const firstLaunch = new Promise<RemoteTransportResult>((resolveLaunch) => {
      releaseFirstLaunch = resolveLaunch;
    });
    const transport = new FakeTransport((_target, command) => {
      if (!command.includes(" fleet launch ")) return result();
      launchCalls += 1;
      return launchCalls === 1 ? firstLaunch : result();
    });
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    const first = handleFleetRemoteCommand(input);
    while (launchCalls === 0) await new Promise((resolveWait) => setTimeout(resolveWait, 1));
    try {
      const adopted = await handleFleetRemoteCommand(input);
      // Adoption is not success: nothing was launched by the second call, so it
      // must not exit 0, and it must tell the operator where the marker lives.
      expect(adopted).toMatchObject({
        host: "contabo",
        verb: "launch",
        code: 75,
        adopted: true,
        inFlight: true,
        launchIdentity: expect.stringMatching(/^[0-9a-f]{64}$/)
      });
      expect((adopted as { humanLines: string[] }).humanLines.join("\n")).toMatch(/marker/i);
      expect(launchCalls).toBe(1);
    } finally {
      releaseFirstLaunch(result());
    }
    await first;
  });

  it("adopts a timed-out remote launch as unresolved without starting it again", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    const transport = new FakeTransport(() => result({ code: 124, timedOut: true }));
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    const timedOut = await handleFleetRemoteCommand(input);
    const adopted = await handleFleetRemoteCommand(input);

    expect(timedOut).toMatchObject({ code: 124, timedOut: true });
    expect(adopted).toMatchObject({
      host: "contabo",
      verb: "launch",
      code: 124,
      timedOut: true,
      adopted: true,
      inFlight: true,
      launchIdentity: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    expect(transport.calls).toHaveLength(1);
  });

  it("adopts an ambiguous ssh-255 launch as uncertain instead of spawning twice", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    const transport = new FakeTransport(() => result({ code: 255, stderr: "FAKE_TEST_TRANSPORT_FAILURE" }));
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    const failed = await handleFleetRemoteCommand(input);
    const adopted = await handleFleetRemoteCommand(input);

    expect(failed).toMatchObject({ code: 255 });
    expect(failed).not.toHaveProperty("timedOut");
    expect(adopted).toMatchObject({
      host: "contabo",
      verb: "launch",
      code: 1,
      uncertain: true,
      adopted: true,
      inFlight: true,
      launchIdentity: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    expect(adopted).not.toHaveProperty("timedOut");
    expect(transport.calls).toHaveLength(1);
  });

  // A concluded remote failure (we HAVE the remote's exit code) must not persist a
  // marker: that turned one malformed lanes.json into a permanent launch lock.
  it("retries fresh after a concluded remote launch failure instead of adopting it", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    let launches = 0;
    const transport = new FakeTransport((_target, command) => {
      if (!command.includes(" fleet launch ")) return result();
      launches += 1;
      return launches === 1 ? result({ code: 2, stderr: "FAKE_TEST_BAD_LANES_FILE" }) : result();
    });
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    const failed = await handleFleetRemoteCommand(input);
    const retried = await handleFleetRemoteCommand(input);

    expect(failed).toMatchObject({ code: 2 });
    expect(retried).toMatchObject({ code: 0 });
    expect(retried).not.toHaveProperty("adopted");
    expect(launches).toBe(2);
  });

  it("expires a stale single-flight marker and launches fresh past the TTL", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    let launches = 0;
    const transport = new FakeTransport((_target, command) => {
      if (!command.includes(" fleet launch ")) return result();
      launches += 1;
      return launches === 1 ? result({ code: 124, timedOut: true }) : result();
    });
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    await handleFleetRemoteCommand(input);
    const markerDir = join(root, ".serai", "cache", "fleet-remote-launches");
    const markerFiles = readdirSync(markerDir).filter((name) => name.endsWith(".json"));
    expect(markerFiles).toHaveLength(1);
    const markerPath = join(markerDir, markerFiles[0]!);
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    const ancient = new Date(Date.now() - 3 * 86_400_000).toISOString();
    writeFileSync(markerPath, `${JSON.stringify({ ...marker, startedAt: ancient, updatedAt: ancient })}\n`, "utf8");

    const retried = await handleFleetRemoteCommand(input);
    expect(retried).toMatchObject({ code: 0 });
    expect(retried).not.toHaveProperty("adopted");
    expect(launches).toBe(2);
  });

  it("adopts a thrown remote launch as uncertain instead of invoking transport again", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    const transport = new FakeTransport(() => {
      throw new Error("FAKE_TEST_TRANSPORT_THROW");
    });
    const input = {
      requireHostCommandGovernance: false,
      command: "fleet:remote" as const,
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--spawn", "--file", "lanes.json"],
      transport
    };

    await expect(handleFleetRemoteCommand(input)).rejects.toThrow("FAKE_TEST_TRANSPORT_THROW");
    const adopted = await handleFleetRemoteCommand(input);

    expect(adopted).toMatchObject({
      host: "contabo",
      verb: "launch",
      code: 1,
      uncertain: true,
      adopted: true,
      inFlight: true,
      launchIdentity: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    expect(adopted).not.toHaveProperty("timedOut");
    expect(transport.calls).toHaveLength(1);
  });

  it.each([60_000, 86_400_000])("honors a bounded remote verb timeout override of %i", async (timeoutMs) => {
    writeRegistry();
    process.env.SERAI_FLEET_REMOTE_TIMEOUT_MS = String(timeoutMs);
    const transport = new FakeTransport(() => result());

    await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "status"],
      transport
    });

    expect(transport.calls[0]?.opts).toEqual({ stream: true, timeoutMs });
  });

  it.each(["", "59999", "86400001", "1.5", "not-a-number"])(
    "rejects invalid remote verb timeout override %j before transport execution",
    async (configured) => {
      writeRegistry();
      process.env.SERAI_FLEET_REMOTE_TIMEOUT_MS = configured;
      const transport = new FakeTransport(() => result());

      await expectAsyncErrorCode(() => handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:remote",
        flags: { projectRoot: root, host: "contabo" },
        workspaceId,
        argv: ["fleet", "remote", "--host", "contabo", "--", "status"],
        transport
      }), "invalid_fleet_remote_timeout");
      expect(transport.calls).toHaveLength(0);
    }
  );

  it("appends the host profile to launch when no profile is forwarded", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result());

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "fleets/lanes.json"],
      transport
    });

    expect(output).toMatchObject({ forwardedProfile: true });
    expect(transport.calls[1]?.command).toContain("fleet launch '--file' 'fleets/lanes.json' '--profile' 'server'");
  });

  it("preserves an explicitly forwarded profile", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result());

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--profile", "workstation", "--file", "fleets/lanes.json"],
      transport
    });

    expect(output).toMatchObject({ forwardedProfile: false });
    expect(transport.calls[1]?.command).toContain("fleet launch '--profile' 'workstation' '--file' 'fleets/lanes.json'");
    expect(transport.calls[1]?.command).not.toContain("'server'");
  });

  it("does not forward the host profile to status", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result());

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "status", "--manifest", "manifest.json"],
      transport
    });

    expect(output).toMatchObject({ forwardedProfile: false });
    expect(transport.calls[0]?.command).not.toContain("--profile");
  });

  it("refuses a launch whose lanes file exceeds the host maxLanes", async () => {
    writeRegistry([{ ...host, maxLanes: 2 }]);
    const transport = new FakeTransport(() => result({ stdout: JSON.stringify([{}, {}, {}]) }));

    try {
      await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:remote",
        flags: { projectRoot: root, host: "contabo" },
        workspaceId,
        argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "fleets/lanes.json"],
        transport
      });
      throw new Error("Expected max_lanes_exceeded");
    } catch (error) {
      expect(error).toMatchObject({
        code: "max_lanes_exceeded",
        message: "Host \"contabo\" received 3 lanes, exceeding its maxLanes limit of 2.",
        hint: "Split the fleet or raise maxLanes in .serai/hosts.json."
      });
    }
    expect(transport.calls).toEqual([{
      target: "contabo",
      command: expect.stringContaining("realpath '/opt/serai-fleet/fleets/lanes.json'"),
      opts: { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read }
    }]);
  });

  it("allows a launch at the host maxLanes limit", async () => {
    writeRegistry([{ ...host, maxLanes: 2 }]);
    const transport = new FakeTransport((_target, command) => command.includes("__serai_artifact_target")
      ? result({ stdout: JSON.stringify([{}, {}]) })
      : result());

    await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "fleets/lanes.json"],
      transport
    });

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.command).toContain("realpath '/opt/serai-fleet/fleets/lanes.json'");
    expect(transport.calls[1]?.command).toContain("fleet launch");
  });

  it("passes through launch when the lanes file is unreadable", async () => {
    writeRegistry([{ ...host, maxLanes: 2 }]);
    const transport = new FakeTransport((_target, command) => command.includes("__serai_artifact_target")
      ? result({ code: 1, stderr: "missing" })
      : result());

    await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "/opt/serai-fleet/fleets/missing-lanes.json"],
      transport
    });

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.command).toContain("realpath '/opt/serai-fleet/fleets/missing-lanes.json'");
    expect(transport.calls[1]?.command).toContain("fleet launch");
  });

  it("does not read the lanes file when the host has no maxLanes", async () => {
    writeRegistry([{ ...host, maxLanes: undefined }]);
    const transport = new FakeTransport(() => result());

    await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "lanes.json"],
      transport
    });

    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.command).toContain("fleet launch");
  });

  it.each([
    ["binary", `${onboardProbeStdout}missing\nfalse\ntrue\n`, "claudeBinaryReady"],
    ["authentication", `${onboardProbeStdout}claude-code 2.1.220\nfalse\ntrue\n`, "claudeAuthReady"],
    ["surface identity", `${onboardProbeStdout}claude-code 2.1.220\ntrue\nfalse\n`, "claudeAgentTokenPresent"]
  ])("refuses a Claude-declared launch when %s readiness is missing", async (_label, stdout, assertion) => {
    writeRegistry([claudeHost]);
    const transport = new FakeTransport(() => result({ stdout }));

    try {
      await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:remote",
        flags: { projectRoot: root, host: "contabo" },
        workspaceId,
        argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "lanes.json"],
        transport
      });
      throw new Error("Expected claude_host_not_ready");
    } catch (error) {
      expect(error).toMatchObject({ code: "claude_host_not_ready" });
      expect((error as Error).message).toContain(assertion);
    }
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.command).toContain("claude auth status --json");
    expect(transport.calls[0]?.command).not.toContain("fleet launch");
  });

  it("launches on a Claude-ready host after the fail-closed provider probe", async () => {
    writeRegistry([{ ...claudeHost, maxLanes: undefined }]);
    const transport = new FakeTransport((_target, command) => command.includes("rev-parse --short HEAD")
      ? result({ stdout: claudeProbeStdout })
      : result());

    await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:remote",
      flags: { projectRoot: root, host: "contabo" },
      workspaceId,
      argv: ["fleet", "remote", "--host", "contabo", "--", "launch", "--file", "lanes.json"],
      transport
    });

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.command).toContain("claude auth status --json");
    expect(transport.calls[0]?.opts).toEqual({ timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe });
    expect(transport.calls[1]?.command).toContain("fleet launch");
    expect(transport.calls[1]?.opts).toEqual({ stream: true, timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.remoteVerb });
  });
});

describe("fleet collect", () => {
  const manifest: RemoteCollectManifest = {
    fanOutGroupId: "group-1",
    lanes: [
      { laneId: "lane-a", baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worktreePath: "/opt/fleet/lane-a", settledAt: "2026-07-16T11:00:00.000Z" },
      { laneId: "lane-b", baseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", worktreePath: "/opt/fleet/lane-b", spawnedAt: "2026-07-16T09:00:00.000Z" },
      { laneId: "lane-c", baseCommit: "cccccccccccccccccccccccccccccccccccccccc", worktreePath: "/opt/fleet/lane-c", spawnedAt: "2026-07-16T10:00:00.000Z", status: "completed" }
    ]
  };

  itWithShellFixture("records the verified git executable hash after the collect git transport runs", async () => {
    writeRegistry();
    const sshPath = writeExecutable("collect-receipt-ssh", "exit 0");
    const gitPath = writeExecutable(
      "collect-receipt-git",
      "printf 'ssh://contabo/opt/serai-fleet\\n'"
    );
    process.env.SERAI_FLEET_SSH_PATH = sshPath;
    process.env.SERAI_FLEET_GIT_PATH = gitPath;
    const gitExecutableSha256 = await sha256HostFile(realpathSync(gitPath));
    const transport = new FakeTransport(() => result({
      stdout: `${JSON.stringify({ fanOutGroupId: "group-receipt", lanes: [] })}\n`
    }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: {
        projectRoot: root,
        host: "contabo",
        manifest: "/opt/serai-fleet/.serai/fleet/manifest.json",
        includeUnsettled: true
      },
      workspaceId,
      argv: [],
      transport
    }) as { receiptMetadata: Record<string, unknown> };

    expect(output.receiptMetadata).toMatchObject({
      transportBoundary: expect.any(Object),
      gitExecutableSha256
    });
  });

  describe("git executable hash on the collect receipt", () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    async function collectWithGitHashes(hashes: Array<string | undefined>): Promise<Record<string, unknown>> {
      writeRegistry();
      const calls: string[][] = [];
      // `remote get-url` misses, so collect also runs `remote add`: two git calls, one hash each.
      const localGit: LocalGitRunner = (args) => {
        const gitSha256 = hashes[calls.length];
        calls.push(args);
        return result({
          code: args[1] === "get-url" ? 2 : 0,
          ...(gitSha256 === undefined ? {} : { gitSha256 })
        });
      };
      const output = await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:collect",
        flags: {
          projectRoot: root,
          host: "contabo",
          manifest: "/opt/serai-fleet/.serai/fleet/manifest.json",
          includeUnsettled: true
        },
        workspaceId,
        argv: [],
        transport: new FakeTransport(() => result({
          stdout: `${JSON.stringify({ fanOutGroupId: "group-receipt", lanes: [] })}\n`
        })),
        localGit
      }) as { receiptMetadata: Record<string, unknown> };
      expect(calls.map((args) => args.slice(0, 2))).toEqual([["remote", "get-url"], ["remote", "add"]]);
      return output.receiptMetadata;
    }

    it("records the hash every git call of the collect agreed on", async () => {
      expect(await collectWithGitHashes([hashA, hashA])).toMatchObject({ gitExecutableSha256: hashA });
    });

    it.each([
      ["the executable changed between two git calls", [hashA, hashB]],
      ["only a later call reported a hash", [undefined, hashA]],
      ["only an earlier call reported a hash", [hashA, undefined]],
      ["the reported value is not a lowercase sha256", ["A".repeat(64), "A".repeat(64)]],
      ["the reported value is too short", ["a".repeat(63), "a".repeat(63)]]
    ] as Array<[string, Array<string | undefined>]>)("names no hash when %s", async (_label, hashes) => {
      const metadata = await collectWithGitHashes(hashes);
      expect(metadata).toHaveProperty("transportBoundary");
      expect(metadata).not.toHaveProperty("gitExecutableSha256");
    });
  });

  it("renders an ahead-count guard and branch publication command per lane", () => {
    const rendered = renderCollectBranchCommands(host, manifest);
    expect(rendered).toHaveLength(3);
    expect(rendered[0]).toMatchObject({ laneId: "lane-a", branch: "fleet/group-1/lane-a", publish: true });
    expect(rendered[0]?.command).toContain("rev-list 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa..HEAD' --count");
    expect(rendered[0]?.command).toContain("if [ \"$__serai_count\" -gt 0 ]");
    expect(rendered[0]?.command).toContain("branch -f 'fleet/group-1/lane-a' HEAD");
    expect(rendered[1]).toMatchObject({ laneId: "lane-b", publish: false });
    expect(rendered[1]?.command).not.toContain("branch -f");
    expect(rendered[2]).toMatchObject({ laneId: "lane-c", publish: true });
    expect(rendered[2]?.command).toContain("branch -f 'fleet/group-1/lane-c' HEAD");
  });

  it("flips a conductor-settled manifest row from skipped to collectable", () => {
    const before = renderCollectBranchCommands(host, {
      ...manifest,
      lanes: [{ ...manifest.lanes[1]!, status: "spawned" }]
    });
    const after = renderCollectBranchCommands(host, {
      ...manifest,
      lanes: [{ ...manifest.lanes[1]!, status: "settled", settledAt: "2026-07-16T11:30:00.000Z" }]
    });

    expect(before[0]).toMatchObject({ laneId: "lane-b", publish: false });
    expect(after[0]).toMatchObject({ laneId: "lane-b", publish: true });
    expect(after[0]?.command).toContain("branch -f 'fleet/group-1/lane-b' HEAD");
  });

  it("builds SSH git URLs for aliases and user@host targets", () => {
    expect(buildGitFleetRemoteUrl(host)).toBe("ssh://contabo/opt/serai-fleet");
    expect(buildGitFleetRemoteUrl({ ...host, ssh: "fleet@example.com" })).toBe("ssh://fleet@example.com/opt/serai-fleet");
  });

  it("fails journal recovery closed on corrupt records and non-finished conductor state", () => {
    const stale: RemoteCollectManifest = {
      fanOutGroupId: "group-1",
      lanes: [{
        laneId: "lane-b",
        taskId: "10000000-0000-4000-8000-000000000001",
        baseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        worktreePath: "/opt/fleet/lane-b",
        status: "spawned"
      }]
    };
    const meta = encodeConductorJournalEntry({
      v: 1,
      kind: "meta",
      at: "2026-07-16T09:00:00.000Z",
      group: { fanOutGroupId: "group-1", workspaceId, projectId, actorId, surface: "codex" },
      policy: parseConductorPolicy({ respawn: { maxRespawns: 0 } }),
      manifestPath: "/opt/serai-fleet/.serai/fleet/manifest.json"
    });
    const registered = encodeConductorJournalEntry({
      v: 1,
      kind: "event",
      at: "2026-07-16T09:00:01.000Z",
      event: {
        kind: "lanes-registered",
        at: "2026-07-16T09:00:01.000Z",
        lanes: [{
          laneId: "lane-b",
          taskId: "10000000-0000-4000-8000-000000000001",
          worktreePath: "/opt/fleet/lane-b"
        }]
      }
    });
    const completion = encodeConductorJournalEntry({
      v: 1,
      kind: "event",
      at: "2026-07-16T11:00:00.000Z",
      event: {
        kind: "completion",
        at: "2026-07-16T11:00:00.000Z",
        taskId: "10000000-0000-4000-8000-000000000001",
        runStatus: "succeeded"
      }
    });
    const corrupt = recoverCollectManifestFromJournal(
      stale,
      "/opt/fleet/conductor.journal.jsonl",
      [meta, registered, "{corrupt-middle", completion].join("\n")
    );
    expect(corrupt.recovery.status).toBe("ignored");
    expect(corrupt.recovery.recoveredLaneIds).toEqual([]);
    expect(corrupt.recovery.warnings.join(" ")).toContain("fail-closed");
    expect(corrupt.manifest.lanes[0]?.status).toBe("spawned");

    const stalled = encodeConductorJournalEntry({
      v: 1,
      kind: "event",
      at: "2026-07-16T10:00:00.000Z",
      event: {
        kind: "stall",
        at: "2026-07-16T10:00:00.000Z",
        taskId: "10000000-0000-4000-8000-000000000001",
        stallKind: "silent",
        stalledSince: "2026-07-16T09:30:00.000Z"
      }
    });
    const running = recoverCollectManifestFromJournal(
      stale,
      "/opt/fleet/conductor.journal.jsonl",
      [meta, registered, stalled].join("\n")
    );
    expect(running.recovery.status).toBe("ignored");
    expect(running.recovery.recoveredLaneIds).toEqual([]);
    expect(running.recovery.warnings.join(" ")).toContain("phase is running");
    expect(running.manifest.lanes[0]?.status).toBe("spawned");

    const terminalJournal = [meta, registered, completion].join("\n");
    const taskMismatch = recoverCollectManifestFromJournal(
      { ...stale, lanes: [{ ...stale.lanes[0]!, taskId: "20000000-0000-4000-8000-000000000002" }] },
      "/opt/fleet/conductor.journal.jsonl",
      terminalJournal
    );
    expect(taskMismatch.recovery.status).toBe("ignored");
    expect(taskMismatch.recovery.recoveredLaneIds).toEqual([]);
    expect(taskMismatch.recovery.warnings).toContain("journal task for lane lane-b does not match manifest task");

    const worktreeMismatch = recoverCollectManifestFromJournal(
      { ...stale, lanes: [{ ...stale.lanes[0]!, worktreePath: "/opt/fleet/different-lane" }] },
      "/opt/fleet/conductor.journal.jsonl",
      terminalJournal
    );
    expect(worktreeMismatch.recovery.status).toBe("ignored");
    expect(worktreeMismatch.recovery.recoveredLaneIds).toEqual([]);
    expect(worktreeMismatch.recovery.warnings).toContain("journal worktree for lane lane-b does not match manifest worktree");
  });

  it.each([
    ["unsafe group", { ...manifest, fanOutGroupId: "../group" }],
    ["unsafe lane", { ...manifest, lanes: [{ ...manifest.lanes[0]!, laneId: "lane/escape" }] }],
    ["abbreviated base commit", { ...manifest, lanes: [{ ...manifest.lanes[0]!, baseCommit: "abc123" }] }]
  ])("rejects %s before executing lane commands", async (_label, invalidManifest) => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ stdout: `${JSON.stringify(invalidManifest)}\n` }));
    await expectAsyncErrorCode(() => handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: { projectRoot: root, host: "contabo", manifest: "/opt/serai-fleet/.serai/fleet/manifest.json" },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport
    }), "invalid_remote_manifest");
    expect(transport.calls).toHaveLength(1);
  });

  it("resolves a relative manifest path against the host repoPath", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ stdout: `${JSON.stringify({ ...manifest, lanes: [] })}\n` }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: { projectRoot: root, host: "contabo", manifest: ".serai/fleet/manifest.json" },
      workspaceId,
      argv: [],
      transport,
      localGit: () => result()
    }) as { manifestPath: string };

    expect(transport.calls[0]?.command).toContain("realpath '/opt/serai-fleet/.serai/fleet/manifest.json'");
    expect(output.manifestPath).toBe("/opt/serai-fleet/.serai/fleet/manifest.json");
  });

  it("preserves an absolute manifest path", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({ stdout: `${JSON.stringify({ ...manifest, lanes: [] })}\n` }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: { projectRoot: root, host: "contabo", manifest: "/opt/serai-fleet/.serai/cache/fleets/group/manifest.json" },
      workspaceId,
      argv: [],
      transport,
      localGit: () => result()
    }) as { manifestPath: string };

    expect(transport.calls[0]?.command).toContain("realpath '/opt/serai-fleet/.serai/cache/fleets/group/manifest.json'");
    expect(output.manifestPath).toBe("/opt/serai-fleet/.serai/cache/fleets/group/manifest.json");
  });

  it("publishes only settled lanes by default and reports ahead unsettled lanes", async () => {
    writeRegistry();
    const responses = [
      result({ stdout: `${JSON.stringify(manifest)}\n` }),
      result({ code: 1, stderr: "journal not found" }),
      result({ stdout: "__SERAI_COLLECT__2\taaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n" }),
      result({ stdout: "__SERAI_COLLECT__3\t\n" }),
      result({ stdout: "__SERAI_COLLECT__1\tcccccccccccccccccccccccccccccccccccccccc\n" })
    ];
    const transport = new FakeTransport(() => responses.shift() ?? result({ code: 1, stderr: "unexpected call" }));
    const gitCalls: string[][] = [];
    const localGit: LocalGitRunner = (args) => {
      gitCalls.push(args);
      if (args[0] === "remote" && args[1] === "get-url") return result({ code: 2, stderr: "missing" });
      return result();
    };

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: { projectRoot: root, host: "contabo", manifest: "/opt/serai-fleet/.serai/fleet/manifest.json" },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit
    }) as {
      branches: Array<{ laneId: string; aheadCount: number }>;
      skippedUnsettled: Array<{ laneId: string; aheadCount: number }>;
      journalRecovery: { status: string; recoveredLaneIds: string[] };
      fetchRemote: string;
      suggestedOrder: string[];
    };

    expect(output.branches).toEqual([
      expect.objectContaining({ laneId: "lane-a", aheadCount: 2 }),
      expect.objectContaining({ laneId: "lane-c", aheadCount: 1 })
    ]);
    expect(output.skippedUnsettled).toEqual([{ laneId: "lane-b", aheadCount: 3 }]);
    expect(output.journalRecovery).toMatchObject({ status: "unavailable", recoveredLaneIds: [] });
    expect(output.fetchRemote).toBe("contabo-fleet");
    expect(output.suggestedOrder).toEqual(["lane-c", "lane-a"]);
    expect(transport.calls.map((call) => call.opts?.timeoutMs)).toEqual([
      FLEET_REMOTE_TIMEOUT_BUDGETS.read,
      FLEET_REMOTE_TIMEOUT_BUDGETS.read,
      FLEET_REMOTE_TIMEOUT_BUDGETS.collectLane,
      FLEET_REMOTE_TIMEOUT_BUDGETS.collectLane,
      FLEET_REMOTE_TIMEOUT_BUDGETS.collectLane
    ]);
    expect(gitCalls).toContainEqual(["remote", "add", "contabo-fleet", "ssh://contabo/opt/serai-fleet"]);
    expect(gitCalls).toContainEqual([
      "fetch",
      "contabo-fleet",
      "+refs/heads/fleet/group-1/*:refs/remotes/contabo-fleet/fleet/group-1/*"
    ]);
  });

  it("recovers terminal lanes from the conductor journal when the manifest is stale", async () => {
    writeRegistry();
    const staleManifest: RemoteCollectManifest = {
      fanOutGroupId: "group-1",
      lanes: [{
        laneId: "lane-b",
        taskId: "10000000-0000-4000-8000-000000000001",
        baseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        worktreePath: "/opt/fleet/lane-b",
        spawnedAt: "2026-07-16T09:00:00.000Z",
        status: "spawned"
      }]
    };
    const journalEntries: ConductorJournalEntry[] = [
      {
        v: 1,
        kind: "meta",
        at: "2026-07-16T09:00:00.000Z",
        group: { fanOutGroupId: "group-1", workspaceId, projectId, actorId, surface: "codex" },
        policy: parseConductorPolicy({}),
        manifestPath: "/opt/serai-fleet/.serai/fleet/manifest.json"
      },
      {
        v: 1,
        kind: "event",
        at: "2026-07-16T09:00:01.000Z",
        event: {
          kind: "lanes-registered",
          at: "2026-07-16T09:00:01.000Z",
          lanes: [{
            laneId: "lane-b",
            taskId: "10000000-0000-4000-8000-000000000001",
            worktreePath: "/opt/fleet/lane-b"
          }]
        }
      },
      {
        v: 1,
        kind: "event",
        at: "2026-07-16T11:00:00.000Z",
        event: {
          kind: "completion",
          at: "2026-07-16T11:00:00.000Z",
          taskId: "10000000-0000-4000-8000-000000000001",
          runStatus: "succeeded"
        }
      }
    ];
    const responses = [
      result({ stdout: `${JSON.stringify(staleManifest)}\n` }),
      result({ stdout: `${journalEntries.map(encodeConductorJournalEntry).join("\n")}\n` }),
      result({ stdout: "__SERAI_COLLECT__4\tbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n" })
    ];
    const transport = new FakeTransport(() => responses.shift() ?? result({ code: 1, stderr: "unexpected call" }));
    const localGit: LocalGitRunner = (args) => args[0] === "remote" && args[1] === "get-url"
      ? result({ code: 2, stderr: "missing" })
      : result();

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: { projectRoot: root, host: "contabo", manifest: "/opt/serai-fleet/.serai/fleet/manifest.json" },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit
    }) as {
      branches: Array<{ laneId: string; settledAt?: string }>;
      skippedUnsettled: Array<{ laneId: string }>;
      journalRecovery: { path: string; status: string; recoveredLaneIds: string[]; warnings: string[] };
    };

    expect(output.branches).toEqual([
      expect.objectContaining({ laneId: "lane-b", settledAt: "2026-07-16T11:00:00.000Z" })
    ]);
    expect(output.skippedUnsettled).toEqual([]);
    expect(output.journalRecovery).toEqual({
      path: "/opt/serai-fleet/.serai/fleet/conductor.journal.jsonl",
      status: "recovered",
      recoveredLaneIds: ["lane-b"],
      warnings: []
    });
    expect(transport.calls[1]?.command).toContain("realpath '/opt/serai-fleet/.serai/fleet/conductor.journal.jsonl'");
    expect(transport.calls[2]?.command).toContain("branch -f 'fleet/group-1/lane-b' HEAD");
  });

  it("publishes an ahead unsettled lane with --includeUnsettled", async () => {
    writeRegistry();
    const responses = [
      result({ stdout: `${JSON.stringify(manifest)}\n` }),
      result({ stdout: "__SERAI_COLLECT__0\t\n" }),
      result({ stdout: "__SERAI_COLLECT__4\tbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n" }),
      result({ stdout: "__SERAI_COLLECT__0\t\n" })
    ];
    const transport = new FakeTransport(() => responses.shift() ?? result({ code: 1, stderr: "unexpected call" }));
    const localGit: LocalGitRunner = (args) => args[0] === "remote" && args[1] === "get-url"
      ? result({ code: 2, stderr: "missing" })
      : result();

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:collect",
      flags: {
        projectRoot: root,
        host: "contabo",
        manifest: "/opt/serai-fleet/.serai/fleet/manifest.json",
        includeUnsettled: true
      },
      workspaceId,
      projectId,
      actorId,
      argv: [],
      transport,
      localGit
    }) as {
      branches: Array<{ laneId: string; aheadCount: number }>;
      skippedUnsettled: Array<{ laneId: string; aheadCount: number }>;
    };

    expect(output.branches).toEqual([expect.objectContaining({ laneId: "lane-b", aheadCount: 4 })]);
    expect(output.skippedUnsettled).toEqual([]);
    expect(transport.calls[2]?.command).toContain("branch -f 'fleet/group-1/lane-b' HEAD");
  });
});

describe("fleet hosts handler transport injection", () => {
  it("returns local validation status without probing unless --check is set", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => { throw new Error("transport must not run"); });
    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<{ valid: boolean }> };

    expect(output.hosts).toEqual([expect.objectContaining({ name: "contabo", valid: true })]);
    expect(output.hosts[0]).not.toHaveProperty("providers");
    expect(transport.calls).toHaveLength(0);
  });

  it("degrades one unreachable host without failing the whole --check verb", async () => {
    writeRegistry([
      host,
      { ...host, name: "backup", ssh: "backup", slice: undefined }
    ]);
    const transport = new FakeTransport((target) => target === "contabo"
      ? result({ stdout: "5eaebdef\nv22.0.0\ncodex-cli 1.2.3\ntrue\n1750000000\ntrue\ntrue\ntrue\ntrue\n" })
      : result({ code: 255, stderr: "first line\nconnection refused\n" }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root, check: true },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<Record<string, unknown>> };

    expect(output.hosts).toEqual([
      expect.objectContaining({
        name: "contabo",
        valid: true,
        reachable: true,
        headSha: "5eaebdef",
        nodeVersion: "v22.0.0",
        codexVersion: "codex-cli 1.2.3",
        bundlePresent: true,
        codexAuthMtime: "2025-06-15T15:06:40.000Z",
        hubShimExec: true,
        agentTokenPresent: true,
        storeEnvReady: true,
        hubTokenPresent: true
      }),
      expect.objectContaining({
        name: "backup",
        valid: true,
        reachable: false,
        error: "first line\nconnection refused"
      })
    ]);
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls.map((call) => call.opts)).toEqual([
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe },
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
    ]);
    expect(transport.calls[0]?.command).toContain("git -C '/opt/serai-fleet' rev-parse --short HEAD");
    expect(transport.calls[0]?.command).toContain("node --version");
    expect(transport.calls[0]?.command).toContain("codex --version");
    expect(transport.calls[0]?.command).toContain("test -f '/opt/serai-fleet/apps/cli/dist/hub-cli.bundle.mjs'");
    expect(transport.calls[0]?.command).toContain("stat -c %Y \"${CODEX_HOME:-$HOME/.codex}/auth.json\"");
    expect(transport.calls[0]?.command).toContain(". '/opt/serai-fleet/.env'");
    expect(transport.calls[0]?.command).toContain('test -x "$HOME/.local/bin/hub"');
    expect(transport.calls[0]?.command).toContain('test -f "$HOME/.serai/agent.codex.json"');
    expect(transport.calls[0]?.command).toContain('${SUPABASE_SERVICE_ROLE_KEY:-}');
    expect(transport.calls[0]?.command).toContain('${SERAI_HUB_TOKEN:-}');
    expect(transport.calls[0]?.command).not.toMatch(/SERAI_[A-Z0-9_]+=/);
    expect(output.hosts[0]).not.toHaveProperty("claudeVersion");
  });

  it("queues a 40-host check without exceeding the eight-call ssh cap", async () => {
    const hosts = Array.from({ length: 40 }, (_, index) => ({
      ...host,
      name: `host-${String(index).padStart(2, "0")}`,
      ssh: `fixture-${index}`
    }));
    writeRegistry(hosts);
    let active = 0;
    let peak = 0;
    const transport = new FakeTransport(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      active -= 1;
      return result({ stdout: onboardProbeStdout });
    });

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root, check: true },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<{ name: string }> };

    expect(FLEET_REMOTE_MAX_CONCURRENT_SSH).toBe(8);
    expect(peak).toBe(FLEET_REMOTE_MAX_CONCURRENT_SSH);
    expect(transport.calls).toHaveLength(40);
    expect(transport.calls.every((call) => call.opts?.timeoutMs === FLEET_REMOTE_TIMEOUT_BUDGETS.probe)).toBe(true);
    expect(output.hosts.map((checkedHost) => checkedHost.name)).toEqual(hosts.map((checkedHost) => checkedHost.name));
  });

  it("reports explicit Claude readiness without emitting auth output", async () => {
    writeRegistry([claudeHost]);
    const transport = new FakeTransport(() => result({ stdout: claudeProbeStdout }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root, check: true },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<Record<string, unknown>> };

    expect(output.hosts[0]).toMatchObject({
      providers: ["codex", "claude"],
      claudeVersion: "claude-code 2.1.220",
      claudeBinaryReady: true,
      claudeAuthReady: true,
      claudeAgentTokenPresent: true
    });
    expect(transport.calls[0]?.command).toContain("claude --version");
    expect(transport.calls[0]?.command).toContain("claude auth status --json >/dev/null 2>&1");
    expect(transport.calls[0]?.command).toContain('test -f "$HOME/.serai/agent.claude-code.json"');
  });

  describe("codex models_cache readiness (G063)", () => {
    it.each([
      ["0", "healthy", 0, true],
      ["3", "stale", 3, false],
      ["absent", "absent", null, true],
      ["unreadable", "unreadable", null, false],
      ["not-declared", "not-declared", null, true],
      ["", "unknown", null, false],
      ["nonsense", "unknown", null, false],
      [undefined, "unknown", null, false]
    ])("classifies probe line %s", (raw, state, stale, healthy) => {
      expect(codexModelsCacheHealthFromProbe(raw as string | undefined)).toEqual({
        codexModelsCacheState: state,
        codexModelsCacheStaleEntries: stale,
        codexModelsCacheHealthy: healthy
      });
    });

    it("probes the models cache and surfaces the count on `fleet hosts --check`", async () => {
      writeRegistry();
      const transport = new FakeTransport(() => result({
        stdout: "5eaebdef\nv22.0.0\ncodex-cli 1.2.3\ntrue\n0\ntrue\nfalse\ntrue\ntrue\n2\n"
      }));

      const output = await handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:hosts",
        flags: { projectRoot: root, check: true },
        workspaceId,
        argv: [],
        transport
      }) as { hosts: Array<Record<string, unknown>> };

      expect(transport.calls[0]?.command).toContain("models_cache.json");
      expect(transport.calls[0]?.command).toContain("supports_reasoning_summaries");
      expect(output.hosts[0]).toMatchObject({
        codexModelsCacheState: "stale",
        codexModelsCacheStaleEntries: 2,
        codexModelsCacheHealthy: false
      });
    });

    it("fails the onboard readiness gate on a self-inconsistent models cache", async () => {
      writeRegistry();
      const staleProbe = result({
        stdout: "bbb222\nv22.0.0\ncodex-cli 1.2.3\ntrue\n1750000000\ntrue\nfalse\ntrue\ntrue\n7\n"
      });

      await expect(handleFleetRemoteCommand({
        requireHostCommandGovernance: false,
        command: "fleet:onboard",
        flags: { projectRoot: root, host: "contabo", user: ownerUserId, skipPushCheck: true },
        workspaceId,
        actorId,
        argv: [],
        transport: onboardTransport({ probe: staleProbe }),
        localGit: () => { throw new Error("local git must not run"); }
      })).rejects.toThrow(/failed readiness assertions: codexModelsCacheHealthy/);
    });
  });

  it("does not require Codex on a host that declares only Claude", async () => {
    writeRegistry([{ ...host, providers: ["claude"] }]);
    const transport = new FakeTransport(() => result({
      stdout: "5eaebdef\nv22.0.0\nnot-declared\ntrue\n0\ntrue\nfalse\ntrue\ntrue\nnot-declared\nclaude-code 2.1.220\ntrue\ntrue\n"
    }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root, check: true },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<Record<string, unknown>> };

    expect(transport.calls[0]?.command).not.toContain("codex --version");
    expect(transport.calls[0]?.command).not.toContain("agent.codex.json");
    expect(output.hosts[0]).toMatchObject({
      providers: ["claude"],
      claudeBinaryReady: true,
      claudeAuthReady: true,
      claudeAgentTokenPresent: true
    });
  });

  it("reports a missing codex auth mtime as null", async () => {
    writeRegistry();
    const transport = new FakeTransport(() => result({
      stdout: "5eaebdef\nv22.0.0\ncodex-cli 1.2.3\ntrue\n0\n"
    }));

    const output = await handleFleetRemoteCommand({
      requireHostCommandGovernance: false,
      command: "fleet:hosts",
      flags: { projectRoot: root, check: true },
      workspaceId,
      argv: [],
      transport
    }) as { hosts: Array<Record<string, unknown>> };

    expect(output.hosts[0]).toMatchObject({
      codexAuthMtime: null,
      hubShimExec: false,
      agentTokenPresent: false,
      storeEnvReady: false,
      hubTokenPresent: false
    });
  });
});
