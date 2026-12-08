import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, posix, resolve, win32 as win32Path } from "node:path";
import { hostname } from "node:os";
import {
  FLEET_REMOTE_SSH_BASE_ARGS_V0,
  FLEET_SUPERVISOR_PROFILES,
  buildFleetGitSshCommandV0,
  executeHostCommandTicketV0,
  fleetSshScriptRequestArgvV1,
  invokeToolThroughHub,
  normalizeHostCommandV0,
  readCompletedHostCommandExecutionResultV0,
  renderFleetSshScriptV1,
  replayConductorJournal,
  revalidateHostCommandExecutionScopeV0,
  sha256,
  type AgentSurface,
  type FleetRemoteVerbV1,
  type FleetSshScriptRequestV1,
  type HostCommandExecutionResultV0,
  type HostCommandRequestV0,
  type FleetSupervisorProfile,
  type HostCommandResolverProfileV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandExecutionTicketV0,
  type NormalizedHostCommandDescriptorV0,
  type HubStore,
  type UUID
} from "@serai/core";
import { findGitRoot } from "../agent-config.js";
import { WIN32_TRUSTED_GIT_CANDIDATES } from "../bypass-marker.js";
import { requireFlags } from "../cli-required-flags.js";
import { assertSurface } from "../cli-validators.js";
import { getLaneProviderAdapter } from "../fleet-provider-adapters.js";

export type FleetRemoteCommand = "fleet:hosts" | "fleet:sync" | "fleet:onboard" | "fleet:remote" | "fleet:collect";
export type FleetRemoteLaneProvider = "codex" | "claude";

export interface FleetRemoteHost {
  name: string;
  ssh: string;
  repoPath: string;
  envFile: string;
  profile: FleetSupervisorProfile;
  providers?: FleetRemoteLaneProvider[];
  slice?: string;
  maxLanes?: number;
  notes?: string;
}

export interface HostsRegistry {
  schemaVersion: 1;
  hosts: FleetRemoteHost[];
}

export interface RemoteTransportResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated?: true;
  timedOut?: true;
  sshPath?: string;
  sshSha256?: string;
  gitPath?: string;
  gitSha256?: string;
  hostCommandResolverId?: "ssh-script-v1" | "git-v1";
  hostCommandDescriptorHash?: string;
  hostCommandReceiptId?: string;
}

export interface RemoteTransportRunOptions {
  stream?: boolean;
  timeoutMs?: number;
  outputCapBytes?: number;
  hostCommand?: FleetSshScriptRequestV1;
}

export interface RemoteTransport {
  run(
    target: string,
    command: string,
    opts?: RemoteTransportRunOptions
  ): Promise<RemoteTransportResult>;
}

export type LocalGitRunner = (
  args: string[],
  cwd: string,
  opts?: Pick<RemoteTransportRunOptions, "timeoutMs" | "outputCapBytes">
) => RemoteTransportResult | Promise<RemoteTransportResult>;

export interface FleetRemoteVerbInput {
  command: FleetRemoteCommand;
  flags: Record<string, unknown>;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  argv: string[];
  transport?: RemoteTransport;
  localGit?: LocalGitRunner;
  runtimeStore?: HubStore;
  requireHostCommandGovernance?: boolean;
}

export interface RenderedSyncCommands {
  command: string;
  steps: Array<{ name: string; command: string }>;
}

interface FleetSyncResult {
  host: string;
  beforeSha: string;
  afterSha: string;
  requireSatisfied?: true;
  steps: Array<{ name: string; ok: true; durationMs: number }>;
  durationMs: number;
}

export interface RemoteCollectManifestLane {
  laneId: string;
  taskId?: string;
  baseCommit: string;
  worktreePath: string;
  spawnedAt?: string;
  settledAt?: string;
  status?: string;
}

export interface RemoteCollectManifest {
  fanOutGroupId: string;
  lanes: RemoteCollectManifestLane[];
}

export interface RenderedCollectBranchCommand {
  laneId: string;
  branch: string;
  command: string;
  publish: boolean;
  spawnedAt?: string;
  settledAt?: string;
}

const REMOTE_FLEET_VERBS = new Set(["plan", "launch", "run", "attend", "status", "doctor", "halt", "resume"]);
const TERMINAL_MANIFEST_LANE_STATUSES = new Set(["blocked", "cancelled", "completed", "failed", "quarantined", "settled", "succeeded"]);
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_REF_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FULL_COMMIT_SHA = /^[0-9a-fA-F]{40}$/;
const FLEET_REMOTE_LANE_PROVIDERS = ["codex", "claude"] as const satisfies readonly FleetRemoteLaneProvider[];
const SPAWNING_REMOTE_FLEET_VERBS = new Set(["launch", "run", "resume"]);
const W0_SSH_CANDIDATES = ["/usr/bin/ssh", "/usr/local/bin/ssh", "/opt/homebrew/bin/ssh"] as const;
const W0_GIT_CANDIDATES = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"] as const;

export const W0_SSH_BASE_ARGS = FLEET_REMOTE_SSH_BASE_ARGS_V0;

export const FLEET_REMOTE_TRANSPORT_BOUNDARY = {
  localSshProcess: "absolute-executable-argv",
  localShell: false,
  remoteCommand: "quoted-shell-string",
  remoteShell: true
} as const;

export const FLEET_REMOTE_DEFAULT_TIMEOUT_MS = 120_000;
export const FLEET_REMOTE_OUTPUT_CAP_BYTES = 4 * 1024 * 1024;
export const FLEET_REMOTE_KILL_GRACE_MS = 500;
export const FLEET_REMOTE_MAX_CONCURRENT_SSH = 8;

export const FLEET_REMOTE_TIMEOUT_BUDGETS = {
  probe: 60_000,
  read: 30_000,
  mint: 120_000,
  write: 300_000,
  collectLane: 120_000,
  sync: 1_800_000,
  remoteVerb: 21_600_000
} as const satisfies Record<string, number>;

function isSafeRefComponent(value: string): boolean {
  return SAFE_REF_COMPONENT.test(value)
    && !value.includes("..")
    && !value.endsWith(".")
    && !value.endsWith(".lock");
}

function fail(code: string, message: string, hint: string): never {
  throw Object.assign(new Error(message), { code, hint });
}

/**
 * Windows install directories whose contents only an administrator can replace under the default
 * ACLs. They are fixed literals, the same posture as the trusted Git list in bypass-marker.ts:
 * `%SystemRoot%` and `%ProgramFiles%` are chosen by whoever controls the process environment, and
 * Node cannot read an ACL, so a root taken from the environment would be trusted on its say-so.
 * The whole of `C:\Windows` or `C:\Program Files` is deliberately not trusted either: both contain
 * directories ordinary users can write to. A Windows installed on another drive, or ssh/git
 * installed anywhere else (a per-user install, scoop, a portable copy), is refused.
 */
export const WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES: readonly string[] = Object.freeze([
  "C:\\Windows\\System32\\OpenSSH",
  "C:\\Program Files\\OpenSSH",
  "C:\\Program Files\\Git",
  "C:\\Program Files (x86)\\Git"
]);

const W0_WIN32_SSH_CANDIDATES: readonly string[] = Object.freeze([
  "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
  "C:\\Program Files\\OpenSSH\\ssh.exe",
  "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
  "C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe"
]);

/** The platform and filesystem reads the executable check runs against; injectable so the win32 branch is testable on any host. */
export interface FleetExecutableHost {
  platform: NodeJS.Platform;
  /** Must resolve every link and, on Windows, return the final long-form path. */
  realpathSync: (path: string) => string;
  statSync: (path: string) => { isFile(): boolean; mode: number };
}

const nodeFleetExecutableHost: FleetExecutableHost = {
  platform: process.platform,
  // The native call returns the final path of the opened file on Windows (links, junctions, 8.3
  // short names and letter case resolved), which is the identity the directory check needs.
  realpathSync: process.platform === "win32" ? (path) => realpathSync.native(path) : (path) => realpathSync(path),
  statSync: (path) => statSync(path)
};

/**
 * Windows reports no execute or group/world-write bits, so the POSIX proof ("executable, and nobody
 * else can replace it or a directory above it") cannot be read from `stat`. What can be established
 * without ACL inspection is location: the resolved file must be a regular `.exe` inside one of the
 * fixed administrator-owned install directories. `.cmd` and `.bat` are refused: the transport spawns
 * an executable with an argument vector and no shell, which cannot run a batch file.
 */
function secureWindowsExecutableRealpath(candidate: string, host: FleetExecutableHost): string {
  const realpath = win32Path.normalize(host.realpathSync(candidate));
  if (!host.statSync(realpath).isFile() || !/\.exe$/i.test(realpath)) {
    throw new Error(`${realpath} is not a regular .exe file`);
  }
  // ASCII letters only: two names that differ in anything else are two different directories.
  const fold = (value: string): string => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const folded = fold(realpath);
  const trusted = WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES
    .some((directory) => folded.startsWith(`${fold(directory)}\\`));
  if (!trusted) {
    throw new Error(
      `${realpath} is outside the protected install directories (${WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES.join(", ")})`
    );
  }
  return realpath;
}

function secureExecutableRealpath(candidate: string, host: FleetExecutableHost): string {
  if (host.platform === "win32") return secureWindowsExecutableRealpath(candidate, host);
  const realpath = host.realpathSync(candidate);
  const executable = host.statSync(realpath);
  if (!executable.isFile() || (executable.mode & 0o111) === 0) {
    throw new Error(`${realpath} is not a regular executable file`);
  }

  let current = realpath;
  while (true) {
    const stat = host.statSync(current);
    if ((stat.mode & 0o022) !== 0) {
      throw new Error(`${current} is group- or world-writable`);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return realpath;
}

function isNormalizedAbsoluteExecutablePath(configured: string, host: FleetExecutableHost): boolean {
  if (host.platform !== "win32") return Boolean(configured) && isAbsolute(configured) && resolve(configured) === configured;
  // A drive-letter path only: `\\server\share\...` and device paths are never a protected local directory.
  return /^[A-Za-z]:\\/.test(configured) && win32Path.resolve(configured) === configured;
}

function secureExecutableHint(variable: string, host: FleetExecutableHost): string {
  return host.platform === "win32"
    ? `Point ${variable} at an .exe inside a protected install directory: ${WIN32_TRUSTED_FLEET_EXECUTABLE_DIRECTORIES.join(", ")}.`
    : `Point ${variable} at a regular executable whose file and parent directories are not group- or world-writable.`;
}

/** `host` is a test seam; every production caller omits it. */
export function resolveFleetSshExecutable(
  env: NodeJS.ProcessEnv = process.env,
  host: FleetExecutableHost = nodeFleetExecutableHost
): string {
  const configured = env.SERAI_FLEET_SSH_PATH;
  if (configured !== undefined) {
    if (!isNormalizedAbsoluteExecutablePath(configured, host)) {
      fail(
        "invalid_ssh_executable",
        "SERAI_FLEET_SSH_PATH must name a normalized absolute path.",
        "Set SERAI_FLEET_SSH_PATH to a secure absolute ssh executable path."
      );
    }
    try {
      return secureExecutableRealpath(configured, host);
    } catch (error) {
      fail(
        "invalid_ssh_executable",
        `SERAI_FLEET_SSH_PATH is not a secure executable: ${error instanceof Error ? error.message : String(error)}`,
        secureExecutableHint("SERAI_FLEET_SSH_PATH", host)
      );
    }
  }

  for (const candidate of host.platform === "win32" ? W0_WIN32_SSH_CANDIDATES : W0_SSH_CANDIDATES) {
    try {
      return secureExecutableRealpath(candidate, host);
    } catch {
      // An unavailable or insecure default candidate is skipped in favor of the next fixed path.
    }
  }
  fail(
    "ssh_executable_unresolved",
    "Could not resolve a secure absolute ssh executable.",
    "Install ssh at a standard path or set SERAI_FLEET_SSH_PATH to a secure absolute executable path."
  );
}

/** `host` is a test seam; every production caller omits it. */
export function resolveFleetGitExecutable(
  env: NodeJS.ProcessEnv = process.env,
  host: FleetExecutableHost = nodeFleetExecutableHost
): string {
  const configured = env.SERAI_FLEET_GIT_PATH;
  if (configured !== undefined) {
    if (!isNormalizedAbsoluteExecutablePath(configured, host)) {
      fail(
        "invalid_git_executable",
        "SERAI_FLEET_GIT_PATH must name a normalized absolute path.",
        "Set SERAI_FLEET_GIT_PATH to a secure absolute git executable path."
      );
    }
    try {
      return secureExecutableRealpath(configured, host);
    } catch (error) {
      fail(
        "invalid_git_executable",
        `SERAI_FLEET_GIT_PATH is not a secure executable: ${error instanceof Error ? error.message : String(error)}`,
        secureExecutableHint("SERAI_FLEET_GIT_PATH", host)
      );
    }
  }

  for (const candidate of host.platform === "win32" ? WIN32_TRUSTED_GIT_CANDIDATES : W0_GIT_CANDIDATES) {
    try {
      return secureExecutableRealpath(candidate, host);
    } catch {
      // An unavailable or insecure default candidate is skipped in favor of the next fixed path.
    }
  }
  fail(
    "git_executable_unresolved",
    "Could not resolve a secure absolute git executable.",
    "Install git at a standard path or set SERAI_FLEET_GIT_PATH to a secure absolute executable path."
  );
}

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export interface FleetRemoteHostCommandGovernanceInput {
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  approvalId?: UUID;
  approvalIds?: UUID[];
  allowedSshDestinations: string[];
  allowedArtifactRootsByDestination: Record<string, string[]>;
  allowedGitDestinations: string[];
}

interface FleetRemoteSshGovernanceStep {
  kind: "ssh";
  input: {
    executablePath: string;
    executableSha256: string;
    target: string;
    script: FleetSshScriptRequestV1;
    timeoutMs: number;
    outputLimitBytes: number;
    execute: (descriptor: NormalizedHostCommandDescriptorV0) => Promise<HostCommandExecutionResultV0>;
  };
}

interface FleetRemoteGitGovernanceStep {
  kind: "git";
  input: {
    executablePath: string;
    executableSha256: string;
    sshExecutablePath: string;
    sshExecutableSha256: string;
    argv: string[];
    workingDirectory: string;
    timeoutMs: number;
    outputLimitBytes: number;
    execute: (descriptor: NormalizedHostCommandDescriptorV0) => Promise<HostCommandExecutionResultV0>;
  };
}

export type FleetRemoteHostCommandGovernanceStep =
  | FleetRemoteSshGovernanceStep
  | FleetRemoteGitGovernanceStep;

interface PreparedFleetRemoteHostCommandStep {
  request: HostCommandRequestV0;
  profile: HostCommandResolverProfileV0;
  adapter: HostCommandRuntimeAdapterV0;
  descriptorHash: string;
  approvalId?: UUID;
  resumed?: {
    output: HostCommandExecutionResultV0;
    receiptId: UUID;
  };
}

interface MissingFleetRemoteApproval {
  index: number;
  resolverId: string;
  approvalId: UUID;
  decideCommand: string;
}

interface FleetRemoteHostCommandInvocation {
  request: HostCommandRequestV0;
  profile: HostCommandResolverProfileV0;
  execute: (descriptor: NormalizedHostCommandDescriptorV0) => Promise<HostCommandExecutionResultV0>;
}

export class FleetRemoteHostCommandGovernance {
  private approvalCursor = 0;
  private preflightedSteps: PreparedFleetRemoteHostCommandStep[] | undefined;

  constructor(private readonly input: FleetRemoteHostCommandGovernanceInput) {
    if (input.approvalId && input.approvalIds) {
      fail(
        "invalid_approval_sequence",
        "Fleet host-command governance received both one approval id and an approval sequence.",
        "Pass either approvalId for one spawn or approvalIds for an ordered multi-spawn operation."
      );
    }
    if (input.approvalIds && new Set(input.approvalIds).size !== input.approvalIds.length) {
      fail(
        "invalid_approval_sequence",
        "Fleet host-command approval sequences cannot reuse an approval id.",
        "Provide one distinct exact approval id for every governed spawn."
      );
    }
  }

  async invokeSsh(input: {
    executablePath: string;
    executableSha256: string;
    target: string;
    script: FleetSshScriptRequestV1;
    timeoutMs: number;
    outputLimitBytes: number;
    execute: (descriptor: NormalizedHostCommandDescriptorV0) => Promise<HostCommandExecutionResultV0>;
  }): Promise<{
    output: HostCommandExecutionResultV0;
    receiptId: string;
    descriptorHash: string;
  }> {
    return await this.invoke(this.sshStep(input));
  }

  async invokeGit(input: FleetRemoteGitGovernanceStep["input"]): Promise<{
    output: HostCommandExecutionResultV0;
    receiptId: string;
    descriptorHash: string;
  }> {
    return await this.invoke(this.gitStep(input));
  }

  async preflight(
    steps: FleetRemoteHostCommandGovernanceStep[],
    options: { allowFollowingSteps?: boolean } = {}
  ): Promise<void> {
    const planStart = this.preflightedSteps?.length ?? 0;
    if (this.preflightedSteps && this.approvalCursor !== planStart) {
      fail(
        "fleet_remote_governance_phase_incomplete",
        "Fleet host-command governance cannot preflight a later phase before every earlier planned step is invoked or resumed.",
        "Finish the current exact plan phase before deriving the next phase."
      );
    }
    const approvalCount = this.input.approvalIds?.length ?? (this.input.approvalId ? 1 : 0);
    if (options.allowFollowingSteps !== true && approvalCount > planStart + steps.length) {
      fail(
        "invalid_approval_sequence",
        `--approvalSequence contains ${approvalCount} ids for a ${planStart + steps.length}-step governed spawn plan.`,
        "Pass exactly one approval id per planned spawn, in order."
      );
    }

    const prepared = await Promise.all(steps.map(async (step) =>
      await this.prepare(step.kind === "ssh" ? this.sshStep(step.input) : this.gitStep(step.input))
    ));
    const sequence: Array<UUID | undefined> = prepared.map((_step, index) => this.approvalIdAt(planStart + index));
    const missing: MissingFleetRemoteApproval[] = [];

    for (const [phaseIndex, step] of prepared.entries()) {
      const index = planStart + phaseIndex;
      const approvalId = sequence[phaseIndex];
      const approval = approvalId
        ? this.input.runtimeStore.snapshot().approvals.find((candidate) => candidate.id === approvalId)
        : undefined;
      const exact = approval && this.exactApprovalForStep(approval, step);
      const resumed = exact && approval.consumedReceiptId
        ? this.resumedStep(approval.id, approval.consumedReceiptId, step)
        : undefined;
      if (approval && resumed) {
        step.approvalId = approval.id;
        step.resumed = resumed;
        continue;
      }
      if (approval && exact && approval.status === "approved" && !approval.consumedReceiptId && !approval.consumptionReservationId) {
        step.approvalId = approval.id;
        continue;
      }
      if (approval && exact && approval.status === "pending" && !approval.consumedReceiptId && !approval.consumptionReservationId) {
        sequence[phaseIndex] = approval.id;
        missing.push(this.missingApproval(index, step, approval.id));
        continue;
      }
      const routed = await this.route(step, undefined);
      if (routed.decision !== "needs_approval" || !routed.approval?.id) {
        this.failRoutedDecision(routed);
      }
      sequence[phaseIndex] = routed.approval.id;
      missing.push(this.missingApproval(index, step, routed.approval.id));
    }

    if (missing.length > 0) {
      const retryApprovalSequence = [
        ...Array.from({ length: planStart }, (_unused, index) => this.approvalIdAt(index) ?? ""),
        ...sequence.map((approvalId) => approvalId ?? "")
      ].join(",");
      const commands = missing.map((item) => item.decideCommand).join("\n");
      throw Object.assign(
        new Error(
          `Fleet remote preflight requires ${missing.length} exact approval${missing.length === 1 ? "" : "s"}; no host command was spawned or consumed.`
        ),
        {
          code: "fleet_remote_host_command_approvals_required",
          hint: `${commands}\nThen retry once with --approvalSequence ${retryApprovalSequence}`,
          missingApprovals: missing,
          retryApprovalSequence
        }
      );
    }

    this.preflightedSteps = [...(this.preflightedSteps ?? []), ...prepared];
    if (planStart === 0) this.approvalCursor = 0;
  }

  assertPlanComplete(): void {
    const planned = this.preflightedSteps?.length ?? 0;
    const approvalCount = this.input.approvalIds?.length ?? (this.input.approvalId ? 1 : 0);
    if (this.approvalCursor !== planned || approvalCount > planned) {
      fail(
        "invalid_approval_sequence",
        `Fleet host-command operation completed ${this.approvalCursor} of ${planned} planned steps with ${approvalCount} supplied approvals.`,
        "Retry with exactly one ordered approval id per derived governed step."
      );
    }
  }

  private sshStep(input: FleetRemoteSshGovernanceStep["input"]): FleetRemoteHostCommandInvocation {
    return {
      request: {
        version: 0,
        command: "fleet-ssh-script",
        argv: fleetSshScriptRequestArgvV1(input.target, input.script),
        timeoutMs: input.timeoutMs
      },
      profile: {
        resolverId: "ssh-script-v1",
        executablePath: input.executablePath,
        executableSha256: input.executableSha256,
        allowedDestinations: this.input.allowedSshDestinations,
        allowedArtifactRoots: this.input.allowedArtifactRootsByDestination[input.target] ?? [],
        outputLimitBytes: input.outputLimitBytes
      },
      execute: input.execute
    };
  }

  private gitStep(input: FleetRemoteGitGovernanceStep["input"]): FleetRemoteHostCommandInvocation {
    return {
      request: {
        version: 0,
        command: "fleet-git",
        argv: input.argv,
        timeoutMs: input.timeoutMs
      },
      profile: {
        resolverId: "git-v1",
        executablePath: input.executablePath,
        executableSha256: input.executableSha256,
        boundFiles: [{ path: input.sshExecutablePath, sha256: input.sshExecutableSha256 }],
        allowedDestinations: this.input.allowedGitDestinations,
        workingDirectory: input.workingDirectory,
        outputLimitBytes: input.outputLimitBytes
      },
      execute: input.execute
    };
  }

  private async prepare(input: FleetRemoteHostCommandInvocation): Promise<PreparedFleetRemoteHostCommandStep> {
    const scope = this.scope();
    const adapter: HostCommandRuntimeAdapterV0 = {
      hostId: () => hostname(),
      normalize: async (request, normalizedScope) => await normalizeHostCommandV0({
        request,
        scope: normalizedScope,
        runtime: {
          hostId: () => hostname(),
          profiles: () => [input.profile],
          realpath: (path) => realpathSync(path),
          sha256File: (path) => fileSha256(path)
        }
      }),
      executeClaimed: async (claim) => {
        const startedAt = Date.now();
        try {
          if (
            claim.descriptorHash !== sha256(claim.descriptor) ||
            claim.descriptor.argvHash !== sha256(claim.descriptor.argv) ||
            claim.descriptor.resolverId !== input.profile.resolverId
          ) {
            return { durationMs: Date.now() - startedAt, error: "execution_scope_drift" };
          }
          await revalidateHostCommandExecutionScopeV0({
            descriptor: claim.descriptor,
            runtime: {
              hostId: () => hostname(),
              realpath: (path) => realpathSync(path),
              sha256File: (path) => fileSha256(path)
            }
          });
          return await input.execute(claim.descriptor);
        } catch {
          return { durationMs: Date.now() - startedAt, error: "execution_scope_drift" };
        }
      }
    };
    const normalized = await adapter.normalize(input.request, scope);
    return {
      request: input.request,
      profile: input.profile,
      adapter,
      descriptorHash: normalized.descriptorHash
    };
  }

  private async route(step: PreparedFleetRemoteHostCommandStep, approvalId?: UUID) {
    return await invokeToolThroughHub({
      store: this.input.runtimeStore,
      ...this.scope(),
      hostCommand: step.request,
      approvalId
    }, { hostCommandAdapter: step.adapter });
  }

  private async invoke(input: FleetRemoteHostCommandInvocation): Promise<{ output: HostCommandExecutionResultV0; receiptId: string; descriptorHash: string }> {
    const approvalIndex = this.approvalCursor;
    this.approvalCursor += 1;
    const current = await this.prepare(input);
    const preflighted = this.preflightedSteps?.[approvalIndex];
    if (this.preflightedSteps) {
      if (!preflighted || preflighted.descriptorHash !== current.descriptorHash) {
        fail(
          "fleet_remote_governance_plan_drift",
          `Fleet host-command step ${approvalIndex + 1} no longer matches its preflighted descriptor.`,
          "Re-run the fleet verb from preflight; do not execute a changed spawn plan."
        );
      }
      if (preflighted.resumed) {
        return {
          output: preflighted.resumed.output,
          receiptId: preflighted.resumed.receiptId,
          descriptorHash: preflighted.descriptorHash
        };
      }
      if (!preflighted.approvalId) {
        fail(
          "fleet_remote_governance_plan_incomplete",
          `Fleet host-command step ${approvalIndex + 1} has no preflighted approval.`,
          "Approve every listed step and retry with the complete approval sequence."
        );
      }
      const routed = await this.route(current, preflighted.approvalId);
      if (routed.decision !== "host_execution_ticket" || !routed.hostCommandTicket || !routed.normalizedHostCommand) {
        this.failRoutedDecision(routed);
      }
      if (routed.normalizedHostCommand.descriptorHash !== current.descriptorHash) {
        fail(
          "fleet_remote_governance_plan_drift",
          `Fleet host-command step ${approvalIndex + 1} changed while issuing its just-in-time ticket.`,
          "Discard the changed plan and re-run fleet preflight."
        );
      }
      return await this.executeTicket(
        this.executionTicket(routed.hostCommandTicket, current),
        current.adapter,
        current.descriptorHash
      );
    }

    const approvalId = this.approvalIdAt(approvalIndex);
    const routed = await this.route(current, approvalId);
    if (!("decision" in routed)) {
      fail("fleet_remote_governance_failed", "Fleet host-command routing returned an invalid decision.", "Inspect the governed invocation receipt before retrying.");
    }
    if (routed.decision === "needs_approval") {
      throw Object.assign(
        new Error("Fleet host command requires mandatory human approval before spawn."),
        {
          code: "fleet_remote_host_command_needs_approval",
          hint: routed.approval?.id
            ? `Approve ${routed.approval.id}. Multi-spawn production verbs preflight every exact step and return a complete --approvalSequence.`
            : "Approve the exact host command. Multi-spawn production verbs return one complete ordered approval sequence before spawning.",
          approvalId: routed.approval?.id,
          resumeHandle: routed.resumeHandle,
          approvalSequenceIndex: approvalIndex
        }
      );
    }
    if (routed.decision !== "host_execution_ticket" || !routed.hostCommandTicket || !routed.normalizedHostCommand) {
      fail(
        "fleet_remote_governance_blocked",
        `Fleet host-command routing denied spawn: ${routed.reason}`,
        "Inspect policy and approval receipts before retrying."
      );
    }
    return await this.executeTicket(
      this.executionTicket(routed.hostCommandTicket, current),
      current.adapter,
      routed.normalizedHostCommand.descriptorHash
    );
  }

  private executionTicket(
    ticket: NonNullable<Awaited<ReturnType<typeof invokeToolThroughHub>>["hostCommandTicket"]>,
    step: PreparedFleetRemoteHostCommandStep
  ): HostCommandExecutionTicketV0 {
    if (ticket.resolverId !== step.profile.resolverId) {
      fail(
        "fleet_remote_governance_plan_drift",
        "Fleet host-command ticket resolver does not match its preflighted step.",
        "Discard the mismatched ticket and re-run the fleet verb from preflight."
      );
    }
    return { ...ticket, resolverId: step.profile.resolverId };
  }

  private async executeTicket(
    ticket: HostCommandExecutionTicketV0,
    adapter: HostCommandRuntimeAdapterV0,
    descriptorHash: string
  ): Promise<{ output: HostCommandExecutionResultV0; receiptId: string; descriptorHash: string }> {
    const executed = await executeHostCommandTicketV0({
      store: this.input.runtimeStore,
      scope: this.scope(),
      ticket,
      adapter
    });
    if (executed.decision === "blocked" || !executed.output) {
      fail(
        "fleet_remote_governance_blocked",
        `Fleet host-command ticket could not execute: ${executed.reason}`,
        "Inspect the one-time ticket claim receipt before retrying."
      );
    }
    return {
      output: executed.output,
      receiptId: executed.receipt.id,
      descriptorHash
    };
  }

  private approvalIdAt(index: number): UUID | undefined {
    return this.input.approvalIds
      ? this.input.approvalIds[index]
      : index === 0
        ? this.input.approvalId
        : undefined;
  }

  private exactApprovalForStep(
    approval: ReturnType<HubStore["snapshot"]>["approvals"][number],
    step: PreparedFleetRemoteHostCommandStep
  ): boolean {
    const scope = this.scope();
    return approval.workspaceId === scope.workspaceId &&
      approval.projectId === scope.projectId &&
      approval.actorId === scope.actorId &&
      approval.surface === scope.surface &&
      approval.sessionId === scope.sessionId &&
      approval.runId === scope.runId &&
      approval.toolName === `host.command.${step.profile.resolverId}` &&
      approval.inputHash === step.descriptorHash;
  }

  private resumedStep(
    approvalId: UUID,
    receiptId: UUID,
    step: PreparedFleetRemoteHostCommandStep
  ): PreparedFleetRemoteHostCommandStep["resumed"] | undefined {
    const receipt = this.input.runtimeStore.snapshot().receipts.find((candidate) => candidate.id === receiptId);
    const scope = this.scope();
    if (
      !receipt || (receipt.status !== "executed" && receipt.status !== "failed") || receipt.approvalId !== approvalId ||
      receipt.workspaceId !== scope.workspaceId || receipt.projectId !== scope.projectId ||
      receipt.actorId !== scope.actorId || receipt.sessionId !== scope.sessionId ||
      receipt.metadata?.hostCommand !== true ||
      receipt.metadata?.descriptorHash !== step.descriptorHash ||
      receipt.metadata?.resolverId !== step.profile.resolverId
    ) return undefined;
    const persistedOutput = readCompletedHostCommandExecutionResultV0({
      store: this.input.runtimeStore,
      scope,
      approvalId,
      receiptId,
      descriptorHash: step.descriptorHash,
      resolverId: step.profile.resolverId
    });
    if (persistedOutput) return { output: persistedOutput, receiptId };
    let output: HostCommandExecutionResultV0 | undefined;
    const digest = receipt.safeSummary?.resultDigest;
    if (digest && !digest.endsWith("…")) {
      try {
        const parsed = JSON.parse(digest) as { output?: HostCommandExecutionResultV0 };
        if (parsed.output && typeof parsed.output === "object") output = parsed.output;
      } catch {
        // The receipt hashes the complete result; a bounded summary is optional resume UX only.
      }
    }
    return {
      output: output ?? {
        exitCode: receipt.status === "failed" ? 1 : 0,
        stdout: "",
        stderr: "",
        durationMs: typeof receipt.metadata?.executorDurationMs === "number"
          ? receipt.metadata.executorDurationMs
          : 0
      },
      receiptId
    };
  }

  private missingApproval(
    index: number,
    step: PreparedFleetRemoteHostCommandStep,
    approvalId: UUID
  ): MissingFleetRemoteApproval {
    return {
      index,
      resolverId: step.profile.resolverId,
      approvalId,
      decideCommand: `hub approval decide --approval ${approvalId} --decision approve --reason "fleet remote preflight step ${index + 1}" --ownerOverride --json`
    };
  }

  private failRoutedDecision(routed: Awaited<ReturnType<typeof invokeToolThroughHub>>): never {
    const reason = "reason" in routed ? routed.reason : "invalid routed decision";
    fail(
      "fleet_remote_governance_blocked",
      `Fleet host-command routing denied preflight: ${reason}`,
      "Inspect policy and approval receipts before retrying."
    );
  }

  private scope() {
    return {
      workspaceId: this.input.workspaceId,
      projectId: this.input.projectId,
      actorId: this.input.actorId,
      surface: this.input.surface,
      sessionId: this.input.sessionId,
      runId: this.input.runId
    };
  }
}

function remoteVerbTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.SERAI_FLEET_REMOTE_TIMEOUT_MS;
  if (configured === undefined) return FLEET_REMOTE_TIMEOUT_BUDGETS.remoteVerb;
  const timeoutMs = Number(configured);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 86_400_000) {
    fail(
      "invalid_fleet_remote_timeout",
      "SERAI_FLEET_REMOTE_TIMEOUT_MS must be an integer from 60000 to 86400000.",
      "Set SERAI_FLEET_REMOTE_TIMEOUT_MS to a wall-clock budget between one minute and 24 hours."
    );
  }
  return timeoutMs;
}

function requireFullCommitSha(value: string): string {
  const trimmed = value.trim();
  if (!FULL_COMMIT_SHA.test(trimmed)) {
    fail(
      "invalid_require_sha",
      "fleet sync --require must be one immutable 40-character commit SHA.",
      "Resolve origin/main to a full commit with `git rev-parse origin/main^{commit}` and pass that exact SHA."
    );
  }
  return trimmed.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function stderrTail(stderr: string, code: number): string {
  const lines = stderr.trim().split("\n").filter(Boolean);
  return lines.slice(-5).join("\n") || `ssh exited with code ${code}`;
}

function findHostsRegistryRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(current, ".serai", "hosts.json"))) return current;
    if (existsSync(join(current, ".git"))) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

export function resolveFleetRemoteRepoRoot(startDir: string): string {
  const resolved = resolve(startDir);
  return findHostsRegistryRoot(resolved) ?? findGitRoot(resolved) ?? resolved;
}

function registryPath(startDir: string): string {
  return join(resolveFleetRemoteRepoRoot(startDir), ".serai", "hosts.json");
}

function parseOptionalString(record: Record<string, unknown>, key: string, hostName: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    fail("invalid_hosts_registry", `Host "${hostName}" has an invalid ${key} value.`, `Set ${key} to a non-empty string or remove it.`);
  }
  return value.trim();
}

function parseHostProviders(value: unknown, hostName: string): FleetRemoteLaneProvider[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.some((provider) => typeof provider !== "string" || !FLEET_REMOTE_LANE_PROVIDERS.includes(provider as FleetRemoteLaneProvider))
    || new Set(value).size !== value.length
  ) {
    fail(
      "invalid_host_providers",
      `Host "${hostName}" has an invalid providers value.`,
      `Set providers to a non-empty unique array containing only: ${FLEET_REMOTE_LANE_PROVIDERS.join(", ")}.`
    );
  }
  return value as FleetRemoteLaneProvider[];
}

function parseHost(value: unknown, index: number, seenNames: Set<string>): FleetRemoteHost {
  if (!isRecord(value)) {
    fail("invalid_hosts_registry", `Host registry entry ${index} must be an object.`, "Fix .serai/hosts.json and retry.");
  }

  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!KEBAB_CASE.test(name)) {
    fail("invalid_host_name", `Host registry entry ${index} has invalid name "${name}".`, "Use a unique kebab-case host name.");
  }
  if (seenNames.has(name)) {
    fail("duplicate_host_name", `Host registry contains duplicate host name "${name}".`, "Give every registered host a unique name.");
  }
  seenNames.add(name);

  const ssh = typeof value.ssh === "string" ? value.ssh.trim() : "";
  if (!ssh || ssh.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(ssh)) {
    fail(
      "invalid_host_ssh",
      `Host "${name}" has an invalid ssh target.`,
      "Set ssh to one SSH alias or user@host value without whitespace, control characters, or a leading dash; never store credentials here."
    );
  }

  const repoPath = typeof value.repoPath === "string" ? value.repoPath : "";
  const envFile = typeof value.envFile === "string" ? value.envFile : "";
  if (!posix.isAbsolute(repoPath) || !posix.isAbsolute(envFile)) {
    fail("invalid_host_path", `Host "${name}" must use absolute POSIX repoPath and envFile paths.`, "Set both paths to absolute remote paths beginning with /.");
  }

  const profile = typeof value.profile === "string" ? value.profile : "";
  if (!(FLEET_SUPERVISOR_PROFILES as readonly string[]).includes(profile)) {
    fail("invalid_host_profile", `Host "${name}" has unsupported profile "${profile}".`, `Use one of: ${FLEET_SUPERVISOR_PROFILES.join(", ")}.`);
  }

  const maxLanes = value.maxLanes;
  if (maxLanes !== undefined && (!Number.isInteger(maxLanes) || Number(maxLanes) < 1 || Number(maxLanes) > 32)) {
    fail(
      "invalid_host_max_lanes",
      `Host "${name}" has invalid maxLanes value ${JSON.stringify(maxLanes)}.`,
      "Set maxLanes to an integer from 1..32 inclusive."
    );
  }
  const slice = parseOptionalString(value, "slice", name);
  const notes = parseOptionalString(value, "notes", name);
  const providers = parseHostProviders(value.providers, name);

  return {
    name,
    ssh,
    repoPath,
    envFile,
    profile: profile as FleetSupervisorProfile,
    ...(providers ? { providers } : {}),
    ...(slice ? { slice } : {}),
    ...(maxLanes === undefined ? {} : { maxLanes: Number(maxLanes) }),
    ...(notes ? { notes } : {})
  };
}

function hostProviders(host: FleetRemoteHost): readonly FleetRemoteLaneProvider[] {
  return host.providers ?? ["codex"];
}

function hostHarnessSurfaceList(host: FleetRemoteHost): Array<"codex" | "claude-code"> {
  return hostProviders(host).map((provider) => {
    const adapter = getLaneProviderAdapter(provider);
    if (!adapter) {
      fail("invalid_host_providers", `Host "${host.name}" has unsupported provider "${provider}".`, "Repair .serai/hosts.json and retry.");
    }
    if (adapter.surface !== "codex" && adapter.surface !== "claude-code") {
      fail("invalid_host_providers", `Host "${host.name}" resolved unsupported surface "${adapter.surface}".`, "Repair the fleet provider adapter and retry.");
    }
    return adapter.surface;
  });
}

function hostHarnessSurfaces(host: FleetRemoteHost): string {
  return hostHarnessSurfaceList(host).join(",");
}

export function loadHostsRegistry(repoRoot: string): HostsRegistry {
  const path = registryPath(repoRoot);
  if (!existsSync(path)) return { schemaVersion: 1, hosts: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    fail(
      "invalid_hosts_registry",
      `Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
      "Fix .serai/hosts.json so it contains valid JSON."
    );
  }
  if (!isRecord(parsed)) {
    fail("invalid_hosts_registry", `${path} must contain a JSON object.`, "Use the schemaVersion/hosts registry shape documented by hub fleet hosts.");
  }
  if (parsed.schemaVersion !== 1) {
    fail("unsupported_hosts_schema", `Unsupported hosts registry schemaVersion ${JSON.stringify(parsed.schemaVersion)}.`, "Set schemaVersion to 1.");
  }
  if (!Array.isArray(parsed.hosts)) {
    fail("invalid_hosts_registry", `${path} must contain a hosts array.`, "Set hosts to an array of host registry entries.");
  }
  const seenNames = new Set<string>();
  return {
    schemaVersion: 1,
    hosts: parsed.hosts.map((host, index) => parseHost(host, index, seenNames))
  };
}

export function resolveHost(registry: HostsRegistry, name: string): FleetRemoteHost {
  const host = registry.hosts.find((candidate) => candidate.name === name);
  if (host) return host;
  const names = registry.hosts.map((candidate) => candidate.name).sort();
  fail(
    "unknown_host",
    `Unknown fleet host "${name}".`,
    names.length > 0 ? `Registered hosts: ${names.join(", ")}.` : "No hosts are registered in .serai/hosts.json."
  );
}

export function renderSyncCommands(host: FleetRemoteHost, opts: { require?: string } = {}): RenderedSyncCommands {
  const requiredCommit = opts.require === undefined ? undefined : requireFullCommitSha(opts.require);
  const steps: Array<{ name: string; command: string }> = [
    { name: "fetch", command: "git fetch origin" },
    ...(requiredCommit
      ? [{
          name: "require-sha",
          command: `git cat-file -e ${shellQuote(`${requiredCommit}^{commit}`)} || { printf '__SERAI_ERROR__require_sha_missing\\n' >&2; exit 44; }`
        }, {
          name: "require-origin-main",
          command: `test "$(git rev-parse ${shellQuote("origin/main^{commit}")})" = "$(git rev-parse ${shellQuote(`${requiredCommit}^{commit}`)})" || { printf '__SERAI_ERROR__require_sha_mismatch\\n' >&2; exit 45; }`
        }]
      : []),
    { name: "checkout-main", command: "git checkout main" },
    { name: "pull-main", command: "git pull --ff-only origin main" },
    ...(requiredCommit
      ? [{
          name: "require-head",
          command: `test "$(git rev-parse ${shellQuote("HEAD^{commit}")})" = "$(git rev-parse ${shellQuote(`${requiredCommit}^{commit}`)})" || { printf '__SERAI_ERROR__require_sha_mismatch\\n' >&2; exit 45; }`
        }]
      : []),
    { name: "install", command: "corepack pnpm install --prefer-offline" },
    { name: "build-core", command: "corepack pnpm --filter @serai/core build" },
    { name: "build-bench", command: "corepack pnpm --filter @serai/bench build" },
    { name: "build-mcp-server", command: "corepack pnpm --filter @serai/mcp-server build" },
    { name: "build-cli-bundle", command: "corepack pnpm --filter @serai/cli build" },
    {
      name: "harness-update",
      command: `node apps/cli/dist/hub-cli.bundle.mjs update --surfaces ${hostHarnessSurfaces(host)} --json || printf '__SERAI_HARNESS_WARN__%s\\n' "$?" >&2`
    }
  ];
  const command = renderFleetSshScriptV1(syncHostCommand(host, requiredCommit));
  return { command, steps };
}

function syncHostCommand(host: FleetRemoteHost, requiredCommit?: string): FleetSshScriptRequestV1 {
  return {
    rendererId: "sync",
    params: {
      repoPath: host.repoPath,
      envFile: host.envFile,
      surfaces: hostHarnessSurfaceList(host),
      ...(requiredCommit === undefined ? {} : { requiredCommit })
    }
  };
}

function remoteFleetHostCommand(host: FleetRemoteHost, verb: string, args: string[]): FleetSshScriptRequestV1 {
  if (!REMOTE_FLEET_VERBS.has(verb)) {
    fail(
      "unsupported_remote_verb",
      `Unsupported remote fleet verb "${verb}".`,
      `Use one of: ${[...REMOTE_FLEET_VERBS].join(", ")}. Use fleet collect for collection.`
    );
  }
  return {
    rendererId: "fleet-command",
    params: {
      repoPath: host.repoPath,
      envFile: host.envFile,
      verb: verb as FleetRemoteVerbV1,
      args,
      ...(host.slice ? { slice: host.slice } : {})
    }
  } as FleetSshScriptRequestV1;
}

export function renderRemoteFleetCommand(host: FleetRemoteHost, verb: string, args: string[]): string {
  return renderFleetSshScriptV1(remoteFleetHostCommand(host, verb, args));
}

function parseCollectManifest(raw: string): RemoteCollectManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    fail(
      "invalid_remote_manifest",
      `Remote fleet manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "Pass --manifest with an absolute path to a valid remote fleet manifest."
    );
  }
  const fanOutGroupId = isRecord(parsed) && typeof parsed.fanOutGroupId === "string"
    ? parsed.fanOutGroupId
    : "";
  if (!isRecord(parsed) || !isSafeRefComponent(fanOutGroupId) || !Array.isArray(parsed.lanes)) {
    fail(
      "invalid_remote_manifest",
      "Remote fleet manifest has an invalid fanOutGroupId or lanes value.",
      "Pass a manifest written by hub fleet launch with a Git-safe fanOutGroupId."
    );
  }
  const lanes = parsed.lanes.map((lane, index): RemoteCollectManifestLane => {
    if (
      !isRecord(lane)
      || typeof lane.laneId !== "string"
      || !isSafeRefComponent(lane.laneId)
      || typeof lane.baseCommit !== "string"
      || !FULL_COMMIT_SHA.test(lane.baseCommit)
      || typeof lane.worktreePath !== "string"
      || !posix.isAbsolute(lane.worktreePath)
    ) {
      fail(
        "invalid_remote_manifest",
        `Remote fleet manifest lane ${index} is invalid.`,
        "Each lane needs a Git-safe laneId, a full commit SHA, and an absolute worktreePath."
      );
    }
    return {
      laneId: lane.laneId,
      ...(typeof lane.taskId === "string" ? { taskId: lane.taskId } : {}),
      baseCommit: lane.baseCommit,
      worktreePath: lane.worktreePath,
      ...(typeof lane.spawnedAt === "string" ? { spawnedAt: lane.spawnedAt } : {}),
      ...(typeof lane.settledAt === "string" ? { settledAt: lane.settledAt } : {}),
      ...(typeof lane.status === "string" ? { status: lane.status } : {})
    };
  });
  return { fanOutGroupId, lanes };
}

function collectLaneIsSettled(lane: RemoteCollectManifestLane): boolean {
  return Boolean(lane.settledAt?.trim()) || TERMINAL_MANIFEST_LANE_STATUSES.has(lane.status?.trim().toLowerCase() ?? "");
}

interface CollectJournalRecovery {
  path: string;
  status: "recovered" | "matched" | "ignored" | "unavailable";
  recoveredLaneIds: string[];
  warnings: string[];
}

export function recoverCollectManifestFromJournal(
  manifest: RemoteCollectManifest,
  journalPath: string,
  journalText: string
): { manifest: RemoteCollectManifest; recovery: CollectJournalRecovery } {
  const replay = replayConductorJournal(journalText.split("\n"));
  const warnings = [...replay.warnings];
  if (warnings.length > 0) {
    warnings.push("journal recovery is fail-closed when replay reports any corrupt or ambiguous record");
    return {
      manifest,
      recovery: { path: journalPath, status: "ignored", recoveredLaneIds: [], warnings }
    };
  }
  if (!replay.state) {
    warnings.push("journal has no replayable conductor state");
    return {
      manifest,
      recovery: { path: journalPath, status: "ignored", recoveredLaneIds: [], warnings }
    };
  }
  if (replay.state.group.fanOutGroupId !== manifest.fanOutGroupId) {
    warnings.push(
      `journal group ${replay.state.group.fanOutGroupId} does not match manifest group ${manifest.fanOutGroupId}`
    );
    return {
      manifest,
      recovery: { path: journalPath, status: "ignored", recoveredLaneIds: [], warnings }
    };
  }
  if (replay.state.phase !== "finished") {
    warnings.push(`journal conductor phase is ${replay.state.phase}; terminal finished state is required for recovery`);
    return {
      manifest,
      recovery: { path: journalPath, status: "ignored", recoveredLaneIds: [], warnings }
    };
  }

  const recoveredLaneIds: string[] = [];
  const lanes = manifest.lanes.map((lane): RemoteCollectManifestLane => {
    if (collectLaneIsSettled(lane)) return lane;
    const journalLane = replay.state?.lanes[lane.laneId];
    if (!journalLane || journalLane.status !== "settled") {
      return lane;
    }
    if (lane.taskId && journalLane.taskId !== lane.taskId) {
      warnings.push(`journal task for lane ${lane.laneId} does not match manifest task`);
      return lane;
    }
    if (journalLane.worktreePath && journalLane.worktreePath !== lane.worktreePath) {
      warnings.push(`journal worktree for lane ${lane.laneId} does not match manifest worktree`);
      return lane;
    }
    recoveredLaneIds.push(lane.laneId);
    return {
      ...lane,
      status: journalLane.status,
      ...(journalLane.settledAt ? { settledAt: journalLane.settledAt } : {})
    };
  });
  return {
    manifest: { ...manifest, lanes },
    recovery: {
      path: journalPath,
      status: recoveredLaneIds.length > 0 ? "recovered" : warnings.length > 0 ? "ignored" : "matched",
      recoveredLaneIds,
      warnings
    }
  };
}

export function renderCollectBranchCommands(
  _host: FleetRemoteHost,
  manifest: RemoteCollectManifest,
  opts: { includeUnsettled?: boolean } = {}
): RenderedCollectBranchCommand[] {
  return manifest.lanes.map((lane) => {
    const branch = `fleet/${manifest.fanOutGroupId}/${lane.laneId}`;
    const publish = opts.includeUnsettled === true || collectLaneIsSettled(lane);
    const command = renderFleetSshScriptV1(collectLaneHostCommand(manifest, lane, publish));
    return {
      laneId: lane.laneId,
      branch,
      command,
      publish,
      ...(lane.spawnedAt ? { spawnedAt: lane.spawnedAt } : {}),
      ...(lane.settledAt ? { settledAt: lane.settledAt } : {})
    };
  });
}

function collectLaneHostCommand(
  manifest: RemoteCollectManifest,
  lane: RemoteCollectManifestLane,
  publish: boolean
): FleetSshScriptRequestV1 {
  return {
    rendererId: "collect-lane",
    params: {
      worktreePath: lane.worktreePath,
      baseCommit: lane.baseCommit.toLowerCase(),
      branch: `fleet/${manifest.fanOutGroupId}/${lane.laneId}`,
      publish
    }
  };
}

function hostArtifactRoots(host: FleetRemoteHost): string[] {
  return [
    posix.join(host.repoPath, "fleets"),
    posix.join(host.repoPath, ".serai", "fleet"),
    posix.join(host.repoPath, ".serai", "cache", "fleets")
  ];
}

function artifactReadHostCommand(host: FleetRemoteHost, path: string): FleetSshScriptRequestV1 {
  const artifactRoot = hostArtifactRoots(host).find((root) => {
    const relative = posix.relative(root, path);
    return Boolean(relative) && relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
  });
  if (!artifactRoot) {
    fail(
      "invalid_remote_artifact_path",
      `Remote artifact path "${path}" is outside the host's approved fleet artifact roots.`,
      `Use an artifact beneath ${hostArtifactRoots(host).join(" or ")}.`
    );
  }
  return { rendererId: "read-file", params: { artifactRoot, path } };
}

export function buildGitFleetRemoteUrl(host: FleetRemoteHost): string {
  const target = host.ssh.trim();
  return `ssh://${target}${host.repoPath}`;
}

interface BoundedSink {
  push(chunk: Buffer): void;
  text(): string;
  readonly truncated: boolean;
}

function boundedSink(cap: number): BoundedSink {
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  return {
    push(chunk) {
      const remaining = Math.max(0, cap - kept);
      if (remaining > 0) {
        const accepted = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(Buffer.from(accepted));
        kept += accepted.length;
      }
      if (chunk.length > remaining) truncated = true;
    },
    text() {
      const body = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${body}\n[serai truncated remote output after ${cap} bytes]\n` : body;
    },
    get truncated() {
      return truncated;
    }
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct child if the process group is already gone or unavailable.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The forced-settle timer bounds the call even if both kill paths fail.
  }
}

export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("mapBounded limit must be a positive integer");
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(limit, items.length) },
    () => worker()
  ));
  return results;
}

async function runFleetSshScript(
  transport: RemoteTransport,
  target: string,
  hostCommand: FleetSshScriptRequestV1,
  options: Omit<RemoteTransportRunOptions, "hostCommand"> = {}
): Promise<RemoteTransportResult> {
  return await transport.run(target, renderFleetSshScriptV1(hostCommand), { ...options, hostCommand });
}

async function executeFleetHostCommandDescriptor(
  descriptor: NormalizedHostCommandDescriptorV0,
  options: { stream?: boolean; label: "ssh" | "local git" }
): Promise<HostCommandExecutionResultV0> {
  const startedAt = Date.now();
  return await new Promise((resolveResult) => {
    const settle = (result: Omit<HostCommandExecutionResultV0, "durationMs">): void => {
      resolveResult({ durationMs: Date.now() - startedAt, ...result });
    };
    let child: ChildProcess;
    try {
      child = spawn(descriptor.executablePath, descriptor.argv, {
        ...(descriptor.workingDirectory ? { cwd: descriptor.workingDirectory } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        shell: false,
        windowsHide: true,
        ...(descriptor.environment ? { env: { ...process.env, ...descriptor.environment } } : {})
      });
    } catch (error) {
      settle({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    const stdout = boundedSink(descriptor.outputLimitBytes);
    const stderr = boundedSink(descriptor.outputLimitBytes);
    let settled = false;
    let timedOut = false;
    let termTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout;
    const finish = (exitCode: number, extraStderr = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (termTimer) clearTimeout(termTimer);
      if (forceTimer) clearTimeout(forceTimer);
      settle({
        exitCode,
        stdout: stdout.text(),
        stderr: `${stderr.text()}${extraStderr}`,
        ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
        ...(timedOut ? { error: "timed_out" } : {})
      });
    };
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      termTimer = setTimeout(() => {
        killGroup(child, "SIGKILL");
        forceTimer = setTimeout(() => {
          finish(124, `\n[serai] ${options.label} timed out\n`);
        }, FLEET_REMOTE_KILL_GRACE_MS);
      }, FLEET_REMOTE_KILL_GRACE_MS);
    }, descriptor.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      if (options.stream) process.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      if (options.stream) process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      if (timedOut) return;
      finish(1, error.message);
    });
    child.on("close", (code) => {
      if (timedOut) return;
      finish(code ?? 1);
    });
  });
}

function fleetRemoteSshGovernanceStep(
  target: string,
  script: FleetSshScriptRequestV1,
  opts: Pick<RemoteTransportRunOptions, "stream" | "timeoutMs" | "outputCapBytes"> = {}
): FleetRemoteSshGovernanceStep {
  const executablePath = resolveFleetSshExecutable();
  const executableSha256 = fileSha256(executablePath);
  return {
    kind: "ssh",
    input: {
      executablePath,
      executableSha256,
      target,
      script,
      timeoutMs: opts.timeoutMs ?? FLEET_REMOTE_DEFAULT_TIMEOUT_MS,
      outputLimitBytes: opts.outputCapBytes ?? FLEET_REMOTE_OUTPUT_CAP_BYTES,
      execute: async (descriptor) => await executeFleetHostCommandDescriptor(descriptor, {
        stream: opts.stream,
        label: "ssh"
      })
    }
  };
}

function fleetRemoteGitGovernanceStep(
  argv: string[],
  cwd: string,
  opts: Pick<RemoteTransportRunOptions, "timeoutMs" | "outputCapBytes"> = {}
): FleetRemoteGitGovernanceStep {
  const executablePath = resolveFleetGitExecutable();
  const executableSha256 = fileSha256(executablePath);
  const sshExecutablePath = resolveFleetSshExecutable();
  const sshExecutableSha256 = fileSha256(sshExecutablePath);
  return {
    kind: "git",
    input: {
      executablePath,
      executableSha256,
      sshExecutablePath,
      sshExecutableSha256,
      argv,
      workingDirectory: realpathSync(cwd),
      timeoutMs: opts.timeoutMs ?? FLEET_REMOTE_TIMEOUT_BUDGETS.write,
      outputLimitBytes: opts.outputCapBytes ?? FLEET_REMOTE_OUTPUT_CAP_BYTES,
      execute: async (descriptor) => await executeFleetHostCommandDescriptor(descriptor, { label: "local git" })
    }
  };
}

function remoteResultFromExecution(
  output: HostCommandExecutionResultV0,
  executable: { sshPath?: string; sshSha256?: string; gitPath?: string; gitSha256?: string },
  governance?: { resolverId: "ssh-script-v1" | "git-v1"; descriptorHash: string; receiptId: string }
): RemoteTransportResult {
  const timedOut = output.error === "timed_out";
  return {
    code: output.exitCode ?? (timedOut ? 124 : 1),
    stdout: output.stdout ?? "",
    stderr: `${output.stderr ?? ""}${!timedOut && output.error ? output.error : ""}`,
    ...executable,
    ...(output.truncated ? { truncated: true as const } : {}),
    ...(timedOut ? { timedOut: true as const } : {}),
    ...(governance ? {
      hostCommandResolverId: governance.resolverId,
      hostCommandDescriptorHash: governance.descriptorHash,
      hostCommandReceiptId: governance.receiptId
    } : {})
  };
}

export class SshRemoteTransport implements RemoteTransport {
  constructor(private readonly governance?: FleetRemoteHostCommandGovernance) {}

  async run(target: string, command: string, opts: RemoteTransportRunOptions = {}): Promise<RemoteTransportResult> {
    const step = opts.hostCommand
      ? fleetRemoteSshGovernanceStep(target, opts.hostCommand, opts)
      : undefined;
    const sshPath = step?.input.executablePath ?? resolveFleetSshExecutable();
    const sshSha256 = step?.input.executableSha256 ?? fileSha256(sshPath);
    const timeoutMs = step?.input.timeoutMs ?? opts.timeoutMs ?? FLEET_REMOTE_DEFAULT_TIMEOUT_MS;
    const cap = step?.input.outputLimitBytes ?? opts.outputCapBytes ?? FLEET_REMOTE_OUTPUT_CAP_BYTES;
    if (this.governance) {
      if (!opts.hostCommand || !step || renderFleetSshScriptV1(opts.hostCommand) !== command) {
        fail(
          "unsupported_host_command_shape",
          "Governed fleet SSH requires one closed renderer request matching the remote command.",
          "Use a reviewed fleet SSH renderer id with validated parameters."
        );
      }
      const governed = await this.governance.invokeSsh(step.input);
      return remoteResultFromExecution(
        governed.output,
        { sshPath, sshSha256 },
        { resolverId: "ssh-script-v1", descriptorHash: governed.descriptorHash, receiptId: governed.receiptId }
      );
    }
    const argv = [...W0_SSH_BASE_ARGS, target, command];
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      version: 0,
      resolverId: "ssh-script-v1",
      hostId: hostname(),
      executablePath: sshPath,
      executableSha256: sshSha256,
      argv,
      argvHash: sha256(argv),
      boundFiles: [],
      credentials: [],
      timeoutMs,
      outputLimitBytes: cap,
      riskLevel: "external",
      inspection: { family: "ungoverned-test-only-fleet-ssh" }
    };
    const output = await executeFleetHostCommandDescriptor(descriptor, { stream: opts.stream, label: "ssh" });
    return remoteResultFromExecution(output, { sshPath, sshSha256 });
  }
}

export async function runLocalGit(
  args: string[],
  cwd: string,
  opts: Pick<RemoteTransportRunOptions, "timeoutMs" | "outputCapBytes"> = {},
  governance?: FleetRemoteHostCommandGovernance
): Promise<RemoteTransportResult> {
  const step = fleetRemoteGitGovernanceStep(args, cwd, opts);
  const gitPath = step.input.executablePath;
  const gitSha256 = step.input.executableSha256;
  const sshPath = step.input.sshExecutablePath;
  const sshSha256 = step.input.sshExecutableSha256;
  const timeoutMs = step.input.timeoutMs;
  const cap = step.input.outputLimitBytes;
  const workingDirectory = step.input.workingDirectory;
  const environment = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: buildFleetGitSshCommandV0(sshPath)
  };
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: "git-v1",
    hostId: hostname(),
    executablePath: gitPath,
    executableSha256: gitSha256,
    argv: [...args],
    argvHash: sha256(args),
    boundFiles: [{ path: sshPath, sha256: sshSha256 }],
    credentials: [],
    timeoutMs,
    outputLimitBytes: cap,
    riskLevel: "external",
    inspection: { family: "fleet-git" },
    workingDirectory,
    environment
  };
  const governed = governance
    ? await governance.invokeGit(step.input)
    : undefined;
  const output = governed?.output ?? await executeFleetHostCommandDescriptor(descriptor, { label: "local git" });
  const result = remoteResultFromExecution(
    output,
    { gitPath, gitSha256 },
    governed ? { resolverId: "git-v1", descriptorHash: governed.descriptorHash, receiptId: governed.receiptId } : undefined
  );

  if (result.timedOut) {
    fail(
      "local_git_timed_out",
      `Local git exceeded its ${timeoutMs}ms wall-clock budget.`,
      "Inspect the local git process and remote connectivity before retrying."
    );
  }
  if (result.truncated) {
    fail(
      "local_git_output_exceeded",
      `Local git exceeded its ${cap}-byte output cap.`,
      "Reduce git output or inspect the command directly before retrying."
    );
  }
  return result;
}

function repoRootFromFlags(flags: Record<string, unknown>): string {
  const startDir = typeof flags.projectRoot === "string" && flags.projectRoot.trim() ? flags.projectRoot : process.cwd();
  return resolveFleetRemoteRepoRoot(startDir);
}

function requiredHost(flags: Record<string, unknown>, verb: string): string {
  requireFlags(flags, [{ name: "host", description: "--host <name>" }], verb);
  return String(flags.host).trim();
}

function probeHostCommand(host: FleetRemoteHost): FleetSshScriptRequestV1 {
  return {
    rendererId: "probe",
    params: {
      repoPath: host.repoPath,
      envFile: host.envFile,
      providers: [...hostProviders(host)]
    }
  };
}

export function codexModelsCacheHealthFromProbe(raw: string | undefined): {
  codexModelsCacheState: "healthy" | "stale" | "unreadable" | "absent" | "not-declared" | "unknown";
  codexModelsCacheStaleEntries: number | null;
  codexModelsCacheHealthy: boolean;
} {
  const value = (raw ?? "").trim();
  if (value === "not-declared") {
    return { codexModelsCacheState: "not-declared", codexModelsCacheStaleEntries: null, codexModelsCacheHealthy: true };
  }
  if (value === "absent") {
    return { codexModelsCacheState: "absent", codexModelsCacheStaleEntries: null, codexModelsCacheHealthy: true };
  }
  if (value === "unreadable") {
    return { codexModelsCacheState: "unreadable", codexModelsCacheStaleEntries: null, codexModelsCacheHealthy: false };
  }
  if (/^\d+$/.test(value)) {
    const stale = Number(value);
    return {
      codexModelsCacheState: stale === 0 ? "healthy" : "stale",
      codexModelsCacheStaleEntries: stale,
      codexModelsCacheHealthy: stale === 0
    };
  }
  // A probe line we cannot classify must not silently pass the gate.
  return { codexModelsCacheState: "unknown", codexModelsCacheStaleEntries: null, codexModelsCacheHealthy: false };
}


function reachableProbeRow(host: FleetRemoteHost, stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split("\n");
  const codexAuthMtimeSeconds = Number(lines[4] ?? 0);
  return {
    ...host,
    valid: true,
    reachable: true,
    headSha: lines[0] ?? "",
    nodeVersion: lines[1] ?? "",
    codexVersion: lines[2] ?? "",
    bundlePresent: lines[3] === "true",
    codexAuthMtime: Number.isInteger(codexAuthMtimeSeconds) && codexAuthMtimeSeconds > 0
      ? new Date(codexAuthMtimeSeconds * 1000).toISOString()
      : null,
    hubShimExec: lines[5] === "true",
    agentTokenPresent: lines[6] === "true",
    storeEnvReady: lines[7] === "true",
    hubTokenPresent: lines[8] === "true",
    ...codexModelsCacheHealthFromProbe(lines[9]),
    ...(hostProviders(host).includes("claude")
      ? {
          claudeVersion: lines[10] === "missing" ? null : lines[10] ?? null,
          claudeBinaryReady: Boolean(lines[10]) && lines[10] !== "missing",
          claudeAuthReady: lines[11] === "true",
          claudeAgentTokenPresent: lines[12] === "true"
        }
      : {})
  };
}

function failedClaudeReadinessAssertions(gate: Record<string, unknown>): string[] {
  return ["claudeBinaryReady", "claudeAuthReady", "claudeAgentTokenPresent"]
    .filter((assertion) => gate[assertion] !== true);
}

async function assertRemoteSpawnReadiness(host: FleetRemoteHost, transport: RemoteTransport): Promise<void> {
  if (!hostProviders(host).includes("claude")) return;
  const probe = await runFleetSshScript(
    transport,
    host.ssh,
    probeHostCommand(host),
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
  );
  if (probe.code !== 0) {
    fail(
      "claude_host_not_ready",
      `Claude readiness probe failed on host "${host.name}".`,
      `Remote probe exited with code ${probe.code}; repair Claude binary, authentication, and surface identity before launching.`
    );
  }
  const failed = failedClaudeReadinessAssertions(reachableProbeRow(host, probe.stdout));
  if (failed.length > 0) {
    fail(
      "claude_host_not_ready",
      `Host "${host.name}" failed Claude readiness assertions: ${failed.join(", ")}.`,
      "Provision the Claude binary, authenticate Claude Code, and pre-provision agent.claude-code.json before launching."
    );
  }
}

async function handleHosts(
  input: FleetRemoteVerbInput,
  registry: HostsRegistry,
  transport: RemoteTransport,
  governance?: FleetRemoteHostCommandGovernance
): Promise<unknown> {
  const path = registryPath(repoRootFromFlags(input.flags));
  if (input.flags.check !== true) {
    return {
      schemaVersion: registry.schemaVersion,
      registryPath: path,
      hosts: registry.hosts.map((host) => ({ ...host, valid: true }))
    };
  }
  if (governance) {
    await governance.preflight(registry.hosts.map((host) => fleetRemoteSshGovernanceStep(
      host.ssh,
      probeHostCommand(host),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
    )));
  }
  const hosts = await mapBounded(registry.hosts, FLEET_REMOTE_MAX_CONCURRENT_SSH, async (host) => {
    const result = await runFleetSshScript(
      transport,
      host.ssh,
      probeHostCommand(host),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
    );
    if (result.code !== 0) {
      return { ...host, valid: true, reachable: false, error: stderrTail(result.stderr, result.code) };
    }
    return reachableProbeRow(host, result.stdout);
  });
  return { schemaVersion: registry.schemaVersion, registryPath: path, hosts };
}

function parseMarker(stdout: string, marker: string): string {
  return stdout.match(new RegExp(`^${marker}(.+)$`, "m"))?.[1]?.trim() ?? "";
}

function fleetSyncGovernancePlan(
  host: FleetRemoteHost,
  repoRoot: string,
  requireSha: string | undefined,
  skipPushCheck: boolean
): FleetRemoteHostCommandGovernanceStep[] {
  return [
    ...(skipPushCheck
      ? []
      : [
          fleetRemoteGitGovernanceStep(["fetch", "origin", "main"], repoRoot),
          fleetRemoteGitGovernanceStep(["merge-base", "--is-ancestor", "HEAD", "origin/main"], repoRoot)
        ]),
    fleetRemoteSshGovernanceStep(
      host.ssh,
      syncHostCommand(host, requireSha),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.sync }
    )
  ];
}

async function handleSync(
  input: FleetRemoteVerbInput,
  registry: HostsRegistry,
  transport: RemoteTransport,
  localGit: LocalGitRunner,
  governance?: FleetRemoteHostCommandGovernance
): Promise<FleetSyncResult> {
  const host = resolveHost(registry, requiredHost(input.flags, "fleet sync"));
  const repoRoot = repoRootFromFlags(input.flags);
  const requireSha =
    typeof input.flags.require === "string" && input.flags.require.trim()
      ? requireFullCommitSha(input.flags.require)
      : undefined;
  const skipPushCheck = input.flags.skipPushCheck === true;
  if (governance) {
    await governance.preflight(fleetSyncGovernancePlan(host, repoRoot, requireSha, skipPushCheck));
  }
  if (!skipPushCheck) {
    const fetch = await localGit(["fetch", "origin", "main"], repoRoot);
    if (fetch.code !== 0) {
      fail("local_git_fetch_failed", "fleet sync could not fetch origin/main.", stderrTail(fetch.stderr, fetch.code));
    }
    const ancestor = await localGit(["merge-base", "--is-ancestor", "HEAD", "origin/main"], repoRoot);
    if (ancestor.code !== 0) {
      fail("unpushed_local_main", "Local HEAD is not an ancestor of origin/main.", "push main first");
    }
  }

  const rendered = renderSyncCommands(host, { ...(requireSha ? { require: requireSha } : {}) });
  const startedAt = Date.now();
  const result = await runFleetSshScript(
    transport,
    host.ssh,
    syncHostCommand(host, requireSha),
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.sync }
  );
  const durationMs = Date.now() - startedAt;
  if (result.code !== 0) {
    if (result.stderr.includes("__SERAI_ERROR__require_sha_missing")) {
      fail("require_sha_missing", `Required commit "${requireSha}" is missing on host "${host.name}".`, "Push the required commit to origin and retry fleet sync.");
    }
    if (result.stderr.includes("__SERAI_ERROR__require_sha_mismatch")) {
      fail("require_sha_mismatch", `Host "${host.name}" origin/main does not equal required commit "${requireSha}".`, "Refresh the required SHA from origin/main and retry; fleet sync never advances past its launch fence.");
    }
    fail("remote_sync_failed", `fleet sync failed on host "${host.name}".`, stderrTail(result.stderr, result.code));
  }

  const steps = rendered.steps.map((step) => {
    const duration = Number(parseMarker(result.stdout, `__SERAI_STEP__${step.name}:`));
    return { name: step.name, ok: true as const, durationMs: Number.isFinite(duration) ? duration : 0 };
  });
  return {
    host: host.name,
    beforeSha: parseMarker(result.stdout, "__SERAI_BEFORE__"),
    afterSha: parseMarker(result.stdout, "__SERAI_AFTER__"),
    ...(requireSha ? { requireSatisfied: true } : {}),
    steps,
    durationMs
  };
}

function storeAssertionHostCommand(host: FleetRemoteHost): FleetSshScriptRequestV1 {
  return { rendererId: "store-assertion", params: { envFile: host.envFile } };
}

function remoteJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout.trim()) as unknown;
  } catch {
    return undefined;
  }
}

async function handleOnboard(
  input: FleetRemoteVerbInput,
  registry: HostsRegistry,
  transport: RemoteTransport,
  localGit: LocalGitRunner,
  governance?: FleetRemoteHostCommandGovernance
): Promise<unknown> {
  try {
    requireFlags(input.flags, [
      { name: "host", description: "--host <name>" },
      { name: "user", description: "--user <uuid>" }
    ], "fleet onboard");
  } catch (error) {
    fail(
      "missing_required_flags",
      error instanceof Error ? error.message : "fleet onboard requires --host <name> and --user <uuid>.",
      "Pass the registered host name and owner user UUID."
    );
  }

  const host = resolveHost(registry, String(input.flags.host).trim());
  const user = String(input.flags.user).trim();
  const actor = typeof input.flags.actor === "string" && input.flags.actor.trim()
    ? input.flags.actor.trim()
    : input.actorId?.trim();
  if (!actor) {
    fail("onboard_actor_missing", "fleet onboard requires an actor UUID.", "Pass --actor <uuid> or invoke through a bound actor identity.");
  }
  const expiresSeconds = Number(input.flags.expiresSeconds ?? 21_600);
  if (!Number.isInteger(expiresSeconds) || expiresSeconds < 60 || expiresSeconds > 86_400) {
    fail("onboard_mint_failed", "fleet onboard expiresSeconds must be an integer from 60 to 86400.", "Pass --expiresSeconds within the token mint range.");
  }

  const repoRoot = repoRootFromFlags(input.flags);
  const requireSha = typeof input.flags.require === "string" && input.flags.require.trim()
    ? requireFullCommitSha(input.flags.require)
    : undefined;
  const skipPushCheck = input.flags.skipPushCheck === true;
  const mintHostCommand = {
    rendererId: "mint-token",
    params: { repoPath: host.repoPath, envFile: host.envFile, userId: user, actorId: actor, expiresSeconds }
  } as const satisfies FleetSshScriptRequestV1;
  if (governance) {
    await governance.preflight([
      ...fleetSyncGovernancePlan(host, repoRoot, requireSha, skipPushCheck),
      fleetRemoteSshGovernanceStep(host.ssh, storeAssertionHostCommand(host), {
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe
      }),
      fleetRemoteSshGovernanceStep(host.ssh, mintHostCommand, {
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.mint
      }),
      fleetRemoteSshGovernanceStep(host.ssh, {
        rendererId: "harness-update",
        params: { repoPath: host.repoPath, envFile: host.envFile, surfaces: hostHarnessSurfaceList(host) }
      }, { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.write }),
      ...(input.flags.syncSkills === true
        ? [fleetRemoteSshGovernanceStep(host.ssh, {
            rendererId: "sync-skills",
            params: { repoPath: host.repoPath, envFile: host.envFile }
          }, { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.write })]
        : []),
      fleetRemoteSshGovernanceStep(host.ssh, probeHostCommand(host), {
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe
      })
    ]);
  }

  const sync = await handleSync(input, registry, transport, localGit);

  const store = await runFleetSshScript(
    transport,
    host.ssh,
    storeAssertionHostCommand(host),
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
  );
  if (store.code === 44) {
    fail("onboard_env_missing", `Host "${host.name}" is missing its configured env file.`, `Create ${host.envFile} and retry fleet onboard.`);
  }
  if (store.code !== 0 || parseMarker(store.stdout, "__SERAI_STORE_OK__") !== "1") {
    fail(
      "onboard_store_env_unsatisfied",
      `Host "${host.name}" does not have a durable non-demo store configuration.`,
      "Configure the Supabase service role key and URL in the host env file, then retry."
    );
  }

  const mintResult = await runFleetSshScript(
    transport,
    host.ssh,
    mintHostCommand,
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.mint }
  );
  const minted = remoteJson(mintResult.stdout);
  if (
    mintResult.code !== 0
    || !isRecord(minted)
    || typeof minted.expiresAt !== "string"
    || typeof minted.jti !== "string"
  ) {
    fail("onboard_mint_failed", `Token mint failed on host "${host.name}".`, `Remote mint exited with code ${mintResult.code}.`);
  }

  const harnessResult = await runFleetSshScript(
    transport,
    host.ssh,
    {
      rendererId: "harness-update",
      params: { repoPath: host.repoPath, envFile: host.envFile, surfaces: hostHarnessSurfaceList(host) }
    },
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.write }
  );
  const harnessJson = remoteJson(harnessResult.stdout);
  if (
    harnessResult.code !== 0
    || !isRecord(harnessJson)
    || typeof harnessJson.changed !== "boolean"
    || !Array.isArray(harnessJson.healed)
    || !Array.isArray(harnessJson.skipped)
  ) {
    fail("onboard_update_failed", `Harness update failed on host "${host.name}".`, `Remote update exited with code ${harnessResult.code}.`);
  }

  let skillsPull: unknown;
  if (input.flags.syncSkills === true) {
    const skillsResult = await runFleetSshScript(
      transport,
      host.ssh,
      { rendererId: "sync-skills", params: { repoPath: host.repoPath, envFile: host.envFile } },
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.write }
    );
    const parsedSkills = remoteJson(skillsResult.stdout);
    skillsPull = skillsResult.code === 0 && parsedSkills !== undefined
      ? parsedSkills
      : { warning: `sync-skills exited with code ${skillsResult.code}.` };
  }

  const gateResult = await runFleetSshScript(
    transport,
    host.ssh,
    probeHostCommand(host),
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe }
  );
  if (gateResult.code !== 0) {
    fail("onboard_gate_failed", `Readiness probe failed on host "${host.name}".`, `Remote probe exited with code ${gateResult.code}.`);
  }
  const gate = reachableProbeRow(host, gateResult.stdout);
  const requiredGateAssertions = [
    "bundlePresent",
    "hubShimExec",
    "storeEnvReady",
    "hubTokenPresent",
    // A self-inconsistent models_cache does not fail a lane at spawn; it stalls or
    // mass-kills lanes hours in, which is exactly what a readiness gate exists to
    // catch BEFORE the fleet is committed.
    "codexModelsCacheHealthy",
    ...(hostProviders(host).includes("claude")
      ? ["claudeBinaryReady", "claudeAuthReady", "claudeAgentTokenPresent"]
      : [])
  ] as const;
  const failedGateAssertions = requiredGateAssertions.filter((assertion) => gate[assertion] !== true);
  if (failedGateAssertions.length > 0) {
    fail(
      "onboard_gate_failed",
      `Host "${host.name}" failed readiness assertions: ${failedGateAssertions.join(", ")}.`,
      "Repair the failed host readiness assertions and retry fleet onboard."
    );
  }

  return {
    host: host.name,
    sync: {
      beforeSha: sync.beforeSha,
      afterSha: sync.afterSha,
      steps: sync.steps,
      durationMs: sync.durationMs
    },
    storeEnvReady: true,
    mint: { expiresAt: minted.expiresAt, jti: minted.jti },
    harness: {
      changed: harnessJson.changed,
      healed: harnessJson.healed.length,
      skipped: harnessJson.skipped.length
    },
    ...(input.flags.syncSkills === true ? { skillsPull } : {}),
    gate,
    onboarded: true
  };
}

function remoteVerbAndArgs(argv: string[]): { verb: string; args: string[] } {
  const separator = argv.indexOf("--");
  const verb = separator >= 0 ? argv[separator + 1]?.trim() ?? "" : "";
  if (!verb) {
    fail("unsupported_remote_verb", "fleet remote requires an existing fleet verb after --.", "Example: hub fleet remote --host <host> -- status --manifest <path>.");
  }
  return { verb, args: argv.slice(separator + 2) };
}

function forwardedFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1]?.trim() : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

interface RemoteLaunchFlight {
  schemaVersion: 1;
  identity: string;
  state: "in_flight" | "timed_out" | "uncertain";
  host: string;
  startedAt: string;
  updatedAt: string;
}

function remoteLaunchIdentity(
  input: FleetRemoteVerbInput,
  host: FleetRemoteHost,
  forwardedArgs: string[]
): string {
  return createHash("sha256").update(JSON.stringify({
    schemaVersion: 1,
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    host: host.name,
    ssh: host.ssh,
    repoPath: host.repoPath,
    verb: "launch",
    args: forwardedArgs
  })).digest("hex");
}

function parseRemoteLaunchFlight(path: string, identity: string): RemoteLaunchFlight {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    fail(
      "remote_launch_single_flight_invalid",
      `Remote launch single-flight marker "${path}" is unreadable or malformed.`,
      "Inspect the marker and remote fleet state before removing it manually."
    );
  }
  if (
    !isRecord(parsed)
    || parsed.schemaVersion !== 1
    || parsed.identity !== identity
    || !["in_flight", "timed_out", "uncertain"].includes(String(parsed.state))
    || typeof parsed.host !== "string"
    || typeof parsed.startedAt !== "string"
    || typeof parsed.updatedAt !== "string"
  ) {
    fail(
      "remote_launch_single_flight_invalid",
      `Remote launch single-flight marker "${path}" does not match the requested launch identity.`,
      "Inspect the marker and remote fleet state before removing it manually."
    );
  }
  return parsed as unknown as RemoteLaunchFlight;
}

function acquireRemoteLaunchFlight(
  repoRoot: string,
  identity: string,
  host: FleetRemoteHost
): { owned: true; path: string; flight: RemoteLaunchFlight } | { owned: false; path: string; flight: RemoteLaunchFlight } {
  const directory = join(repoRoot, ".serai", "cache", "fleet-remote-launches");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${identity}.json`);
  const now = new Date().toISOString();
  const flight: RemoteLaunchFlight = {
    schemaVersion: 1,
    identity,
    state: "in_flight",
    host: host.name,
    startedAt: now,
    updatedAt: now
  };
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return { owned: false, path, flight: parseRemoteLaunchFlight(path, identity) };
    }
    throw error;
  }
  try {
    writeFileSync(descriptor, `${JSON.stringify(flight)}\n`, "utf8");
  } catch (error) {
    closeSync(descriptor);
    try {
      unlinkSync(path);
    } catch {
      // Preserve the original write failure; a later retry validates any surviving marker.
    }
    throw error;
  }
  closeSync(descriptor);
  return { owned: true, path, flight };
}

function updateRemoteLaunchFlight(
  path: string,
  flight: RemoteLaunchFlight,
  state: "timed_out" | "uncertain"
): void {
  const next: RemoteLaunchFlight = {
    ...flight,
    state,
    updatedAt: new Date().toISOString()
  };
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

function clearRemoteLaunchFlight(path: string, identity: string): void {
  parseRemoteLaunchFlight(path, identity);
  unlinkSync(path);
}

function remoteTransportReceiptMetadata(result?: RemoteTransportResult): Record<string, unknown> {
  return {
    transportBoundary: FLEET_REMOTE_TRANSPORT_BOUNDARY,
    ...(result?.sshPath ? { sshExecutablePath: result.sshPath } : {}),
    ...(result?.sshSha256 ? { sshExecutableSha256: result.sshSha256 } : {}),
    ...(result?.gitSha256 && /^[0-9a-f]{64}$/.test(result.gitSha256)
      ? { gitExecutableSha256: result.gitSha256 }
      : {}),
    ...(result?.hostCommandResolverId ? { hostCommandResolverId: result.hostCommandResolverId } : {}),
    ...(result?.hostCommandDescriptorHash ? { hostCommandDescriptorHash: result.hostCommandDescriptorHash } : {}),
    ...(result?.hostCommandReceiptId ? { hostCommandReceiptId: result.hostCommandReceiptId } : {})
  };
}

async function handleRemote(
  input: FleetRemoteVerbInput,
  registry: HostsRegistry,
  transport: RemoteTransport,
  governance?: FleetRemoteHostCommandGovernance
): Promise<unknown> {
  const host = resolveHost(registry, requiredHost(input.flags, "fleet remote"));
  const { verb, args } = remoteVerbAndArgs(input.argv);
  // Only the local flag controls streaming; --json after -- belongs to the remote verb.
  const json = input.flags.json === true;
  const forwardedProfile = (verb === "plan" || verb === "launch" || verb === "run") && !args.includes("--profile");
  const forwardedArgs = forwardedProfile ? [...args, "--profile", host.profile] : args;
  const lanesFile = verb === "launch" && host.maxLanes !== undefined
    ? forwardedFlagValue(forwardedArgs, "--file")
    : undefined;
  const lanesPath = lanesFile
    ? posix.isAbsolute(lanesFile) ? lanesFile : posix.resolve(host.repoPath, lanesFile)
    : undefined;
  const remoteHostCommand = remoteFleetHostCommand(host, verb, forwardedArgs);
  if (governance) {
    await governance.preflight([
      ...(SPAWNING_REMOTE_FLEET_VERBS.has(verb) && hostProviders(host).includes("claude")
        ? [fleetRemoteSshGovernanceStep(host.ssh, probeHostCommand(host), {
            timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.probe
          })]
        : []),
      ...(lanesPath && host.maxLanes !== undefined
        ? [fleetRemoteSshGovernanceStep(host.ssh, artifactReadHostCommand(host, lanesPath), {
            timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read
          })]
        : []),
      fleetRemoteSshGovernanceStep(host.ssh, remoteHostCommand, {
        stream: !json,
        timeoutMs: remoteVerbTimeoutMs()
      })
    ]);
  }
  if (SPAWNING_REMOTE_FLEET_VERBS.has(verb)) {
    await assertRemoteSpawnReadiness(host, transport);
  }
  if (lanesFile && host.maxLanes !== undefined) {
    const lanesRead = await runFleetSshScript(
      transport,
      host.ssh,
      artifactReadHostCommand(host, lanesPath!),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read }
    );
    if (lanesRead.code === 0) {
      let lanes: unknown;
      try {
        lanes = JSON.parse(lanesRead.stdout) as unknown;
      } catch {
        lanes = undefined;
      }
      if (Array.isArray(lanes) && lanes.length > host.maxLanes) {
        fail(
          "max_lanes_exceeded",
          `Host "${host.name}" received ${lanes.length} lanes, exceeding its maxLanes limit of ${host.maxLanes}.`,
          "Split the fleet or raise maxLanes in .serai/hosts.json."
        );
      }
    }
  }
  const guardedLaunch = verb === "launch" && forwardedArgs.includes("--spawn");
  const launchIdentity = guardedLaunch ? remoteLaunchIdentity(input, host, forwardedArgs) : undefined;
  let reservation = launchIdentity
    ? acquireRemoteLaunchFlight(repoRootFromFlags(input.flags), launchIdentity, host)
    : undefined;
  if (reservation && !reservation.owned) {
    // A marker is only trustworthy for a bounded window: a SIGKILLed CLI leaves
    // in_flight forever, and timed_out/uncertain say nothing once the remote
    // attempt is long over. Past 2x the remote verb budget, expire it and retry.
    const markerAgeMs = Date.now() - Date.parse(reservation.flight.updatedAt);
    if (Number.isFinite(markerAgeMs) && markerAgeMs > 2 * remoteVerbTimeoutMs()) {
      clearRemoteLaunchFlight(reservation.path, reservation.flight.identity);
      reservation = acquireRemoteLaunchFlight(repoRootFromFlags(input.flags), launchIdentity!, host);
    }
  }
  if (reservation && !reservation.owned) {
    const timedOut = reservation.flight.state === "timed_out";
    const uncertain = reservation.flight.state === "uncertain";
    // in_flight adoption is NOT success: nothing was launched by this call. 75
    // (EX_TEMPFAIL) tells the caller to re-run once the in-flight attempt settles.
    const code = timedOut ? 124 : uncertain ? 1 : 75;
    process.exitCode = code;
    return {
      host: host.name,
      verb,
      code,
      forwardedProfile,
      adopted: true,
      inFlight: true,
      ...(timedOut ? { timedOut: true as const } : {}),
      ...(uncertain ? { uncertain: true as const } : {}),
      launchIdentity,
      receiptMetadata: remoteTransportReceiptMetadata(),
      humanLines: [
        `Adopted a ${reservation.flight.state.replace("_", "-")} launch for this identity (started ${reservation.flight.startedAt}); nothing was launched by this call.`,
        `Marker: ${reservation.path} — expires ${new Date(Date.parse(reservation.flight.updatedAt) + 2 * remoteVerbTimeoutMs()).toISOString()}; remove it only if you know the prior attempt is dead.`
      ]
    };
  }

  let result: RemoteTransportResult;
  try {
    result = await runFleetSshScript(transport, host.ssh, remoteHostCommand, {
      stream: !json,
      timeoutMs: remoteVerbTimeoutMs()
    });
  } catch (error) {
    if (reservation?.owned) updateRemoteLaunchFlight(reservation.path, reservation.flight, "uncertain");
    throw error;
  }
  if (reservation?.owned) {
    if (result.timedOut) updateRemoteLaunchFlight(reservation.path, reservation.flight, "timed_out");
    // ssh's own 255 is ambiguous (the connection may have died after the remote
    // command started); every other non-zero exit is a CONCLUDED remote failure —
    // persisting a marker for it turned one bad lanes.json into a permanent lock.
    else if (result.code === 255) updateRemoteLaunchFlight(reservation.path, reservation.flight, "uncertain");
    else clearRemoteLaunchFlight(reservation.path, reservation.flight.identity);
  }
  if (result.code !== 0) process.exitCode = result.code;
  return {
    host: host.name,
    verb,
    code: result.code,
    forwardedProfile,
    // The runner already bounds these captures. Return them through the normal CLI
    // scrub/serialization boundary instead of mixing remote bytes into local JSON.
    ...(json ? {
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.truncated ? { truncated: true as const } : {})
    } : {}),
    ...(result.timedOut ? { timedOut: true as const } : {}),
    ...(launchIdentity ? { launchIdentity } : {}),
    receiptMetadata: remoteTransportReceiptMetadata(result),
    humanLines: []
  };
}

function parsedCollectResult(stdout: string): { aheadCount: number; sha: string } {
  const match = stdout.match(/__SERAI_COLLECT__(\d+)\t([0-9a-fA-F]*)/);
  if (!match) {
    fail("collect_remote_failed", "Remote collect command returned an invalid result.", "Verify the remote worktree and retry fleet collect.");
  }
  return { aheadCount: Number(match[1]), sha: match[2] ?? "" };
}

async function ensureFleetRemote(localGit: LocalGitRunner, repoRoot: string, remote: string, url: string): Promise<void> {
  const current = await localGit(["remote", "get-url", remote], repoRoot);
  if (current.code !== 0) {
    const added = await localGit(["remote", "add", remote, url], repoRoot);
    if (added.code !== 0) fail("collect_remote_setup_failed", `Could not add git remote "${remote}".`, stderrTail(added.stderr, added.code));
    return;
  }
  if (current.stdout.trim() !== url) {
    const updated = await localGit(["remote", "set-url", remote, url], repoRoot);
    if (updated.code !== 0) fail("collect_remote_setup_failed", `Could not update git remote "${remote}".`, stderrTail(updated.stderr, updated.code));
  }
}

function orderTimestamp(branch: { settledAt?: string; spawnedAt?: string }): number {
  const parsed = Date.parse(branch.settledAt ?? branch.spawnedAt ?? "");
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

async function handleCollect(
  input: FleetRemoteVerbInput,
  registry: HostsRegistry,
  transport: RemoteTransport,
  localGit: LocalGitRunner,
  governance?: FleetRemoteHostCommandGovernance
): Promise<unknown> {
  let gitTransportResult: RemoteTransportResult | undefined;
  // Every local git call re-resolves and re-hashes the executable. One collect makes several, so
  // the receipt names a hash only when all of them ran the same verified binary: a single value
  // must never stand for a run in which the executable changed between calls.
  const gitExecutableHashes = new Set<string | undefined>();
  const runGit: LocalGitRunner = async (args, cwd, opts) => {
    const result = await localGit(args, cwd, opts);
    gitExecutableHashes.add(result.gitSha256);
    gitTransportResult = result;
    return result;
  };
  requireFlags(input.flags, [
    { name: "host", description: "--host <name>" },
    { name: "manifest", description: "--manifest <remote-path>" }
  ], "fleet collect");
  const host = resolveHost(registry, String(input.flags.host).trim());
  const requestedManifestPath = String(input.flags.manifest).trim();
  if (!requestedManifestPath) {
    fail("invalid_remote_manifest_path", "Remote manifest path is empty.", "Pass a remote path to --manifest.");
  }
  const manifestPath = posix.isAbsolute(requestedManifestPath)
    ? requestedManifestPath
    : posix.resolve(host.repoPath, requestedManifestPath);
  const includeUnsettled = input.flags.includeUnsettled === true;
  const journalPath = posix.join(posix.dirname(manifestPath), "conductor.journal.jsonl");
  const fetchRemote = `${host.name}-fleet`;
  const repoRoot = repoRootFromFlags(input.flags);
  const fetchRemoteUrl = buildGitFleetRemoteUrl(host);
  if (governance) {
    await governance.preflight([
      fleetRemoteSshGovernanceStep(host.ssh, artifactReadHostCommand(host, manifestPath), {
        timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read
      }),
      ...(!includeUnsettled
        ? [fleetRemoteSshGovernanceStep(host.ssh, artifactReadHostCommand(host, journalPath), {
            timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read
          })]
        : []),
      fleetRemoteGitGovernanceStep(["remote", "get-url", fetchRemote], repoRoot)
    ], { allowFollowingSteps: true });
  }
  const manifestRead = await runFleetSshScript(
    transport,
    host.ssh,
    artifactReadHostCommand(host, manifestPath),
    { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read }
  );
  if (manifestRead.code !== 0) {
    fail("collect_remote_failed", `Could not read remote manifest "${manifestPath}".`, stderrTail(manifestRead.stderr, manifestRead.code));
  }
  let manifest = parseCollectManifest(manifestRead.stdout);
  let journalRecovery: CollectJournalRecovery | undefined;
  const journalRead = !includeUnsettled && governance
    ? await runFleetSshScript(
      transport,
      host.ssh,
      artifactReadHostCommand(host, journalPath),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read }
    )
    : undefined;
  if (!includeUnsettled && manifest.lanes.some((lane) => !collectLaneIsSettled(lane))) {
    const effectiveJournalRead = journalRead ?? await runFleetSshScript(
      transport,
      host.ssh,
      artifactReadHostCommand(host, journalPath),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.read }
    );
    if (effectiveJournalRead.code === 0) {
      const recovered = recoverCollectManifestFromJournal(manifest, journalPath, effectiveJournalRead.stdout);
      manifest = recovered.manifest;
      journalRecovery = recovered.recovery;
    } else {
      journalRecovery = {
        path: journalPath,
        status: "unavailable",
        recoveredLaneIds: [],
        warnings: [stderrTail(effectiveJournalRead.stderr, effectiveJournalRead.code)]
      };
    }
  }
  const currentRemote = governance
    ? await runGit(["remote", "get-url", fetchRemote], repoRoot)
    : undefined;
  const commands = renderCollectBranchCommands(host, manifest, { includeUnsettled });
  const remoteSetupArgv = currentRemote === undefined
    ? undefined
    : currentRemote.code !== 0
      ? ["remote", "add", fetchRemote, fetchRemoteUrl]
      : currentRemote.stdout.trim() !== fetchRemoteUrl
        ? ["remote", "set-url", fetchRemote, fetchRemoteUrl]
        : undefined;
  if (governance) {
    await governance.preflight([
      ...commands.map((rendered, index) => fleetRemoteSshGovernanceStep(
        host.ssh,
        collectLaneHostCommand(manifest, manifest.lanes[index]!, rendered.publish),
        { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.collectLane }
      )),
      ...(remoteSetupArgv ? [fleetRemoteGitGovernanceStep(remoteSetupArgv, repoRoot)] : [])
    ], { allowFollowingSteps: true });
  }
  const collected: Array<{
    laneId: string;
    branch: string;
    sha: string;
    aheadCount: number;
    spawnedAt?: string;
    settledAt?: string;
    index: number;
  }> = [];
  const skippedUnsettled: Array<{ laneId: string; aheadCount: number }> = [];
  for (const [index, rendered] of commands.entries()) {
    const lane = manifest.lanes[index]!;
    const result = await runFleetSshScript(
      transport,
      host.ssh,
      collectLaneHostCommand(manifest, lane, rendered.publish),
      { timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.collectLane }
    );
    if (result.code !== 0) {
      fail("collect_remote_failed", `Could not collect lane "${rendered.laneId}".`, stderrTail(result.stderr, result.code));
    }
    const parsed = parsedCollectResult(result.stdout);
    if (parsed.aheadCount === 0) continue;
    if (!rendered.publish) {
      skippedUnsettled.push({ laneId: rendered.laneId, aheadCount: parsed.aheadCount });
      continue;
    }
    collected.push({
      laneId: rendered.laneId,
      branch: rendered.branch,
      sha: parsed.sha,
      aheadCount: parsed.aheadCount,
      ...(rendered.spawnedAt ? { spawnedAt: rendered.spawnedAt } : {}),
      ...(rendered.settledAt ? { settledAt: rendered.settledAt } : {}),
      index
    });
  }

  if (governance) {
    if (remoteSetupArgv) {
      const setup = await runGit(remoteSetupArgv, repoRoot);
      if (setup.code !== 0) {
        fail(
          "collect_remote_setup_failed",
          `Could not configure git remote "${fetchRemote}".`,
          stderrTail(setup.stderr, setup.code)
        );
      }
    }
  } else {
    await ensureFleetRemote(runGit, repoRoot, fetchRemote, fetchRemoteUrl);
  }
  if (collected.length > 0) {
    const refspec = `+refs/heads/fleet/${manifest.fanOutGroupId}/*:refs/remotes/${fetchRemote}/fleet/${manifest.fanOutGroupId}/*`;
    if (governance) {
      await governance.preflight([
        fleetRemoteGitGovernanceStep(["fetch", fetchRemote, refspec], repoRoot)
      ]);
    }
    const fetched = await runGit(["fetch", fetchRemote, refspec], repoRoot);
    if (fetched.code !== 0) fail("collect_fetch_failed", `Could not fetch collected branches from "${fetchRemote}".`, stderrTail(fetched.stderr, fetched.code));
  }
  governance?.assertPlanComplete();

  const sorted = [...collected].sort((left, right) => orderTimestamp(left) - orderTimestamp(right) || left.index - right.index);
  return {
    host: host.name,
    manifestPath,
    group: manifest.fanOutGroupId,
    branches: collected.map(({ index: _index, ...branch }) => branch),
    skippedUnsettled,
    journalRecovery,
    fetchRemote,
    receiptMetadata: remoteTransportReceiptMetadata(
      gitTransportResult && gitExecutableHashes.size > 1
        ? { ...gitTransportResult, gitSha256: undefined }
        : gitTransportResult
    ),
    suggestedOrder: sorted.map((branch) => branch.laneId)
  };
}

function fleetRemoteApprovalIds(flags: Record<string, unknown>): UUID[] | undefined {
  const approvalId = typeof flags.approvalId === "string" && flags.approvalId.trim()
    ? flags.approvalId.trim()
    : undefined;
  const rawSequence = flags.approvalSequence;
  if (rawSequence !== undefined && typeof rawSequence !== "string") {
    fail(
      "invalid_approval_sequence",
      "--approvalSequence must be a comma-separated string of approval ids.",
      "Pass one distinct exact approval id per governed spawn, in spawn order."
    );
  }
  if (approvalId && rawSequence !== undefined) {
    fail(
      "invalid_approval_sequence",
      "Fleet remote commands cannot combine --approvalId with --approvalSequence.",
      "Use --approvalId for one spawn or --approvalSequence for a multi-spawn operation."
    );
  }
  if (rawSequence === undefined) return approvalId ? [approvalId] : undefined;
  const approvalIds = rawSequence.split(",").map((value) => value.trim());
  if (approvalIds.length === 0 || approvalIds.some((value) => !value)) {
    fail(
      "invalid_approval_sequence",
      "--approvalSequence contains an empty approval id.",
      "Pass a comma-separated list with one non-empty approval id per governed spawn."
    );
  }
  if (new Set(approvalIds).size !== approvalIds.length) {
    fail(
      "invalid_approval_sequence",
      "--approvalSequence cannot reuse an approval id.",
      "Every governed spawn requires its own exact, non-reusable approval."
    );
  }
  return approvalIds;
}

export async function handleFleetRemoteCommand(input: FleetRemoteVerbInput): Promise<unknown> {
  const registry = loadHostsRegistry(repoRootFromFlags(input.flags));
  const approvalIds = fleetRemoteApprovalIds(input.flags);
  const governance = input.runtimeStore && input.actorId
    ? new FleetRemoteHostCommandGovernance({
        runtimeStore: input.runtimeStore,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: assertSurface(String(input.flags.surface ?? "codex")),
        sessionId: typeof input.flags.session === "string" ? input.flags.session : undefined,
        runId: typeof input.flags.runId === "string" ? input.flags.runId : undefined,
        approvalIds,
        allowedSshDestinations: registry.hosts.map((host) => host.ssh),
        allowedArtifactRootsByDestination: Object.fromEntries(registry.hosts.map((host) => [
          host.ssh,
          registry.hosts.filter((candidate) => candidate.ssh === host.ssh).flatMap(hostArtifactRoots)
        ])),
        allowedGitDestinations: [
          "origin",
          ...registry.hosts.flatMap((host) => [`${host.name}-fleet`, buildGitFleetRemoteUrl(host)])
        ]
      })
    : undefined;
  // Fail closed by default: running without host-command governance is an explicit
  // test-only opt-out (`requireHostCommandGovernance: false`), never an omission.
  if (input.requireHostCommandGovernance !== false && !governance) {
    fail(
      "fleet_remote_governance_unavailable",
      "Fleet remote host-command governance requires an authenticated actor and receipt store.",
      "Run the fleet command through the bound hub CLI so every SSH and git spawn is receipted."
    );
  }
  const transport = input.transport ?? new SshRemoteTransport(governance);
  const localGit = input.localGit ?? ((args, cwd, opts) => runLocalGit(args, cwd, opts, governance));
  const productionGovernance = input.transport === undefined && input.localGit === undefined
    ? governance
    : undefined;
  switch (input.command) {
    case "fleet:hosts":
      return handleHosts(input, registry, transport, productionGovernance);
    case "fleet:sync":
      return handleSync(input, registry, transport, localGit, productionGovernance);
    case "fleet:onboard":
      return handleOnboard(input, registry, transport, localGit, productionGovernance);
    case "fleet:remote":
      return handleRemote(input, registry, transport, productionGovernance);
    case "fleet:collect":
      return handleCollect(input, registry, transport, localGit, productionGovernance);
  }
}
