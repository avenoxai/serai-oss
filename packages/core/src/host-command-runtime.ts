import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, posix, resolve } from "node:path";
import type { Readable } from "node:stream";
import {
  HOST_COMMAND_MAX_OUTPUT_BYTES,
  HostCommandValidationError,
  buildFleetGitSshCommandV0,
  hostCommandOutputLimitAllowedV0,
  isHostCommandResolverProfileEnabledV0,
  normalizeHostCommandV0,
  revalidateHostCommandExecutionScopeV0,
  type ClaimedHostCommandExecutionV0,
  type HostCommandCredentialPolicyV0,
  type HostCommandExecutionResultV0,
  type HostCommandResolverId,
  type HostCommandResolverProfileV0,
  type HostCommandRequestV0,
  type HostCommandResolveResultV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandScopeV0
} from "./host-commands.js";
import { redactHostCommandOutputValue } from "./diagnostics-redaction.js";
import { resolveMem0HostCredential } from "./mem0-host.js";
import { sha256, stableJson } from "./receipt.js";
import { getWorkspaceSecretOnStore } from "./secrets.js";
import type { HubStore } from "./store.js";

const HOST_COMMAND_CONFIG_VERSION = 0;
const MAX_CONFIG_BYTES = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 500;
const CREDENTIAL_REDACTION_MARKER = "[REDACTED]";
const CREDENTIAL_REDACTION_MARKER_BYTES = Buffer.byteLength(CREDENTIAL_REDACTION_MARKER, "utf8");
const SAFE_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SECRET_BEARING_ENV_NAME = /(AUTH|CREDENTIAL|KEY|PASS|SECRET|TOKEN)/;
const INJECTION_ENV_NAMES = new Set([
  "BASH_ENV",
  "BROWSER",
  "CDPATH",
  "EDITOR",
  "ENV",
  "GH_BROWSER",
  "GH_CONFIG_DIR",
  "GH_EDITOR",
  "GH_HOST",
  "GH_PAGER",
  "GH_REPO",
  "GIT_ASKPASS",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_EDITOR",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_PROXY_COMMAND",
  "GIT_SEQUENCE_EDITOR",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "IFS",
  "HOME",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LESSCLOSE",
  "LESSOPEN",
  "NODE_OPTIONS",
  "PAGER",
  "PATH",
  "PERL5OPT",
  "PYTHONPATH",
  "RUBYOPT",
  "SHELL",
  "SSH_ASKPASS",
  "VISUAL",
  "XDG_CONFIG_HOME"
]);

type HostCommandSignal = "SIGTERM" | "SIGKILL";

export interface SpawnedHostCommandProcess {
  pid?: number;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: HostCommandSignal): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface HostCommandSpawnOptions {
  shell: false;
  cwd: string;
  stdio: readonly ["ignore", "pipe", "pipe"];
  env: Record<string, string>;
  detached: true;
  windowsHide: true;
}

export type HostCommandSpawn = (
  executablePath: string,
  argv: string[],
  options: HostCommandSpawnOptions
) => SpawnedHostCommandProcess;

export type HostCommandProcessGroupKiller = (
  child: SpawnedHostCommandProcess,
  signal: HostCommandSignal
) => void;

export interface HostCommandRuntimeProfileConfigV0 extends HostCommandResolverProfileV0 {
  childEnvAllowlist?: string[];
}

export interface HostCommandRuntimeConfigV0 {
  version: 0;
  hostId: string;
  profiles: HostCommandRuntimeProfileConfigV0[];
}

export interface HostCommandRuntimeAdapterOptions {
  store: HubStore;
  scope?: HostCommandScopeV0;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  currentUid?: number;
  resolveVaultCredential?: (ref: string, scope: HostCommandScopeV0) => Promise<string | undefined>;
  spawnImpl?: HostCommandSpawn;
  killProcessGroup?: HostCommandProcessGroupKiller;
  diagnosticsRedactor?: (value: unknown) => unknown;
  killGraceMs?: number;
}

function unavailable(): HostCommandValidationError {
  return new HostCommandValidationError(
    "host_command_runtime_unavailable",
    "The governed host-command runtime is unavailable."
  );
}

function executionDrift(): HostCommandValidationError {
  return new HostCommandValidationError(
    "execution_scope_drift",
    "The governed host-command execution scope changed."
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertClosedKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const allow = new Set(allowed);
  if (Object.keys(value).some((key) => !allow.has(key))) throw unavailable();
}

function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw unavailable();
  return [...value];
}

function resolverId(value: unknown): HostCommandResolverId {
  if (
    value === "db-q-v1" ||
    value === "db-cost-snapshot-v1" ||
    value === "git-v1" ||
    value === "gh-v1" ||
    value === "ssh-script-v1" ||
    value === "ssh-v1" ||
    value === "supabase-cli-v1"
  ) {
    return value;
  }
  throw unavailable();
}

function parseCredentialPolicy(value: unknown): HostCommandCredentialPolicyV0 {
  if (!isRecord(value)) throw unavailable();
  assertClosedKeys(value, [
    "slot",
    "targetEnv",
    "required",
    "allowedSourceKinds",
    "allowedVaultRefs",
    "allowedVaultPrefixes",
    "allowedHostEnvNames"
  ]);
  if (typeof value.slot !== "string" || typeof value.targetEnv !== "string") throw unavailable();
  if (value.required !== undefined && typeof value.required !== "boolean") throw unavailable();
  const allowedSourceKinds = stringArray(value.allowedSourceKinds);
  if (allowedSourceKinds?.some((kind) => kind !== "vault" && kind !== "host-env")) throw unavailable();
  return {
    slot: value.slot,
    targetEnv: value.targetEnv,
    ...(value.required === undefined ? {} : { required: value.required }),
    ...(allowedSourceKinds === undefined
      ? {}
      : { allowedSourceKinds: allowedSourceKinds as Array<"vault" | "host-env"> }),
    ...(value.allowedVaultRefs === undefined ? {} : { allowedVaultRefs: stringArray(value.allowedVaultRefs) }),
    ...(value.allowedVaultPrefixes === undefined ? {} : { allowedVaultPrefixes: stringArray(value.allowedVaultPrefixes) }),
    ...(value.allowedHostEnvNames === undefined ? {} : { allowedHostEnvNames: stringArray(value.allowedHostEnvNames) })
  };
}

function parseProfile(value: unknown): HostCommandRuntimeProfileConfigV0 {
  if (!isRecord(value)) throw unavailable();
  assertClosedKeys(value, [
    "resolverId",
    "executablePath",
    "executableSha256",
    "boundFiles",
    "credentialSlots",
    "allowedDestinations",
    "allowedArtifactRoots",
    "allowedHosts",
    "enabled",
    "allowRawIndexDefinitions",
    "workingDirectory",
    "outputLimitBytes",
    "childEnvAllowlist"
  ]);
  if (typeof value.executablePath !== "string" || typeof value.executableSha256 !== "string") throw unavailable();
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw unavailable();
  if (value.allowRawIndexDefinitions !== undefined && typeof value.allowRawIndexDefinitions !== "boolean") throw unavailable();
  if (value.workingDirectory !== undefined && typeof value.workingDirectory !== "string") throw unavailable();
  if (value.outputLimitBytes !== undefined && typeof value.outputLimitBytes !== "number") throw unavailable();
  const parsedResolverId = resolverId(value.resolverId);
  const allowedArtifactRoots = stringArray(value.allowedArtifactRoots);
  if (
    allowedArtifactRoots !== undefined && (
      parsedResolverId !== "ssh-script-v1" ||
      allowedArtifactRoots.length === 0 ||
      new Set(allowedArtifactRoots).size !== allowedArtifactRoots.length ||
      allowedArtifactRoots.some((root) => !posix.isAbsolute(root) || posix.normalize(root) !== root)
    )
  ) throw unavailable();
  if (parsedResolverId !== "db-cost-snapshot-v1" && value.allowRawIndexDefinitions !== undefined) throw unavailable();
  if (parsedResolverId !== "git-v1" && value.workingDirectory !== undefined) throw unavailable();
  if (
    parsedResolverId !== "git-v1" && parsedResolverId !== "ssh-script-v1" &&
    value.outputLimitBytes !== undefined
  ) throw unavailable();
  if (value.outputLimitBytes !== undefined && !hostCommandOutputLimitAllowedV0(parsedResolverId, value.outputLimitBytes)) {
    throw unavailable();
  }
  const boundFiles = value.boundFiles === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(value.boundFiles)) throw unavailable();
        return value.boundFiles.map((entry) => {
          if (!isRecord(entry)) throw unavailable();
          assertClosedKeys(entry, ["path", "sha256"]);
          if (typeof entry.path !== "string" || typeof entry.sha256 !== "string") throw unavailable();
          return { path: entry.path, sha256: entry.sha256 };
        });
      })();
  const credentialSlots = value.credentialSlots === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(value.credentialSlots)) throw unavailable();
        return value.credentialSlots.map(parseCredentialPolicy);
      })();
  const childEnvAllowlist = stringArray(value.childEnvAllowlist) ?? [];
  if (new Set(childEnvAllowlist).size !== childEnvAllowlist.length) throw unavailable();
  const credentialTargets = new Set(credentialSlots?.map((slot) => slot.targetEnv) ?? []);
  const credentialSources = new Set(credentialSlots?.flatMap((slot) => slot.allowedHostEnvNames ?? []) ?? []);
  for (const name of childEnvAllowlist) {
    if (
      !SAFE_ENV_NAME.test(name) ||
      INJECTION_ENV_NAMES.has(name) ||
      name.startsWith("GIT_CONFIG_") ||
      name.startsWith("LD_") ||
      name.startsWith("DYLD_") ||
      SECRET_BEARING_ENV_NAME.test(name) ||
      credentialTargets.has(name) ||
      credentialSources.has(name)
    ) throw unavailable();
  }
  if (credentialTargets.size !== (credentialSlots?.length ?? 0)) throw unavailable();
  return {
    resolverId: parsedResolverId,
    executablePath: value.executablePath,
    executableSha256: value.executableSha256,
    ...(boundFiles === undefined ? {} : { boundFiles }),
    ...(credentialSlots === undefined ? {} : { credentialSlots }),
    ...(value.allowedDestinations === undefined ? {} : { allowedDestinations: stringArray(value.allowedDestinations) }),
    ...(allowedArtifactRoots === undefined ? {} : { allowedArtifactRoots }),
    ...(value.allowedHosts === undefined ? {} : { allowedHosts: stringArray(value.allowedHosts) }),
    ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
    ...(value.allowRawIndexDefinitions === undefined ? {} : { allowRawIndexDefinitions: value.allowRawIndexDefinitions }),
    ...(value.workingDirectory === undefined ? {} : { workingDirectory: value.workingDirectory }),
    ...(value.outputLimitBytes === undefined ? {} : { outputLimitBytes: value.outputLimitBytes }),
    ...(childEnvAllowlist.length === 0 ? {} : { childEnvAllowlist })
  };
}

function parseConfig(value: unknown): HostCommandRuntimeConfigV0 {
  if (!isRecord(value)) throw unavailable();
  assertClosedKeys(value, ["version", "hostId", "profiles"]);
  if (value.version !== HOST_COMMAND_CONFIG_VERSION || typeof value.hostId !== "string") throw unavailable();
  if (!value.hostId.trim() || value.hostId.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(value.hostId)) {
    throw unavailable();
  }
  if (!Array.isArray(value.profiles) || value.profiles.length === 0) throw unavailable();
  const profiles = value.profiles.map(parseProfile);
  if (new Set(profiles.map((profile) => profile.resolverId)).size !== profiles.length) throw unavailable();
  return { version: 0, hostId: value.hostId, profiles };
}

async function assertSecureParentChain(configPath: string): Promise<void> {
  let current = dirname(configPath);
  for (;;) {
    const stat = await lstat(current).catch(() => { throw unavailable(); });
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) throw unavailable();
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export async function loadSecureHostCommandConfig(input: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  currentUid?: number;
} = {}): Promise<HostCommandRuntimeConfigV0> {
  const env = input.env ?? process.env;
  const configuredPath = input.configPath ?? env.SERAI_HOST_COMMAND_CONFIG_PATH;
  if (!configuredPath || !isAbsolute(configuredPath) || resolve(configuredPath) !== configuredPath) throw unavailable();
  const currentUid = input.currentUid ?? process.getuid?.();
  if (currentUid === undefined) throw unavailable();
  await assertSecureParentChain(configuredPath);
  const before = await lstat(configuredPath).catch(() => { throw unavailable(); });
  if (!before.isFile() || before.isSymbolicLink()) throw unavailable();
  const permissions = before.mode & 0o777;
  if ((permissions & ~0o600) !== 0 || (permissions & 0o400) === 0) throw unavailable();
  if (before.uid !== 0 && before.uid !== currentUid) throw unavailable();

  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(configuredPath, fsConstants.O_RDONLY | noFollow).catch(() => { throw unavailable(); });
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size > MAX_CONFIG_BYTES ||
      (after.mode & 0o777 & ~0o600) !== 0 ||
      (after.mode & 0o400) === 0 ||
      (after.uid !== 0 && after.uid !== currentUid)
    ) throw unavailable();
    const raw = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) throw unavailable();
    try {
      return parseConfig(JSON.parse(raw));
    } catch (error) {
      if (error instanceof HostCommandValidationError) throw error;
      throw unavailable();
    }
  } finally {
    await handle.close();
  }
}

export async function sha256HostFile(filePath: string): Promise<string> {
  return await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", rejectHash);
    stream.once("end", () => resolveHash(hash.digest("hex")));
  });
}

function defaultKillProcessGroup(child: SpawnedHostCommandProcess, signal: HostCommandSignal): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The process may have exited between close detection and group signaling.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // A failed best-effort signal is followed by the bounded force-settlement timer.
  }
}

interface RawChildResult {
  durationMs: number;
  exitCode?: number;
  signal?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
  truncated?: boolean;
}

function boundedChunkAppend(chunks: Buffer[], chunk: Buffer, remaining: number): number {
  if (remaining <= 0) return 0;
  const accepted = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  if (accepted.length) chunks.push(Buffer.from(accepted));
  return accepted.length;
}

async function runChild(input: {
  spawnImpl: HostCommandSpawn;
  killProcessGroup: HostCommandProcessGroupKiller;
  executablePath: string;
  argv: string[];
  workingDirectory: string;
  env: Record<string, string>;
  timeoutMs: number;
  outputLimitBytes: number;
  killGraceMs: number;
  signal?: AbortSignal;
}): Promise<RawChildResult> {
  const started = Date.now();
  return await new Promise<RawChildResult>((resolveResult) => {
    let child: SpawnedHostCommandProcess;
    try {
      child = input.spawnImpl(input.executablePath, [...input.argv], {
        shell: false,
        cwd: input.workingDirectory,
        stdio: ["ignore", "pipe", "pipe"],
        env: input.env,
        detached: true,
        windowsHide: true
      });
    } catch {
      resolveResult({ durationMs: Date.now() - started, error: "spawn_failed" });
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let capturedBytes = 0;
    let failureCode: string | undefined;
    let truncated = false;
    let settled = false;
    let termTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;
    const onAbort = (): void => terminate("cancelled");

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      input.signal?.removeEventListener("abort", onAbort);
      if (termTimer) clearTimeout(termTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      resolveResult({
        durationMs: Date.now() - started,
        ...(code === null ? {} : { exitCode: code }),
        ...(signal ? { signal } : {}),
        ...(stdout.length ? { stdout: Buffer.concat(stdout).toString("utf8") } : {}),
        ...(stderr.length ? { stderr: Buffer.concat(stderr).toString("utf8") } : {}),
        ...(failureCode ? { error: failureCode } : {}),
        ...(truncated ? { truncated: true } : {})
      });
    };

    const terminate = (code: "timed_out" | "output_limit_exceeded" | "cancelled"): void => {
      if (failureCode) return;
      failureCode = code;
      truncated = truncated || code === "output_limit_exceeded";
      input.killProcessGroup(child, "SIGTERM");
      termTimer = setTimeout(() => {
        input.killProcessGroup(child, "SIGKILL");
        forceSettleTimer = setTimeout(() => finish(null, "SIGKILL"), input.killGraceMs);
      }, input.killGraceMs);
    };

    const capture = (target: Buffer[], value: Buffer | string): void => {
      if (settled || failureCode === "output_limit_exceeded") return;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const remaining = Math.max(0, input.outputLimitBytes - capturedBytes);
      capturedBytes += boundedChunkAppend(target, chunk, remaining);
      if (chunk.length > remaining) terminate("output_limit_exceeded");
    };

    child.stdout?.on("data", (chunk: Buffer | string) => capture(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => capture(stderr, chunk));
    child.once("error", () => {
      failureCode = failureCode ?? "spawn_failed";
      finish(null, null);
    });
    child.once("close", finish);
    const timeoutTimer = setTimeout(() => terminate("timed_out"), input.timeoutMs);
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function scrubExactCredentialValues(value: string, secrets: readonly string[]): string {
  let scrubbed = value;
  for (const secret of [...new Set(secrets)].sort((left, right) => right.length - left.length)) {
    // The captured stdout/stderr pair is already descriptor-bounded. Never let exact-value
    // scrubbing enlarge it before the intentionally uncapped host-output redactor: short
    // credentials are removed, while longer credentials retain a readable marker.
    const replacement = Buffer.byteLength(secret, "utf8") > CREDENTIAL_REDACTION_MARKER_BYTES
      ? CREDENTIAL_REDACTION_MARKER
      : "";
    scrubbed = scrubbed.split(secret).join(replacement);
  }
  // Removing a short separator can join its neighbors into a longer credential that was handled
  // earlier. Failing the whole value closed avoids a costly repeat-until-stable loop.
  return secrets.some((secret) => scrubbed.includes(secret)) ? "" : scrubbed;
}

function scrubText(
  value: string | undefined,
  secrets: readonly string[],
  diagnosticsRedactor: (value: unknown) => unknown
): string | undefined {
  if (value === undefined) return undefined;
  const scrubbed = scrubExactCredentialValues(value, secrets);
  const redacted = diagnosticsRedactor(scrubbed);
  if (typeof redacted !== "string") throw new Error("redactor returned a non-string");
  // The shape redactor can emit marker text containing a one-byte credential, so the exact-value
  // invariant is checked again on the final caller-visible string.
  return scrubExactCredentialValues(redacted, secrets);
}

function fixedFailure(started: number, error: string): HostCommandExecutionResultV0 {
  return { durationMs: Math.max(0, Date.now() - started), error };
}

export class CliHostCommandRuntimeAdapter implements HostCommandRuntimeAdapterV0 {
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnImpl: HostCommandSpawn;
  private readonly killProcessGroup: HostCommandProcessGroupKiller;
  private readonly diagnosticsRedactor: (value: unknown) => unknown;
  private readonly killGraceMs: number;

  constructor(private readonly options: HostCommandRuntimeAdapterOptions) {
    this.env = options.env ?? process.env;
    this.spawnImpl = options.spawnImpl ?? (spawn as unknown as HostCommandSpawn);
    this.killProcessGroup = options.killProcessGroup ?? defaultKillProcessGroup;
    this.diagnosticsRedactor = options.diagnosticsRedactor ?? redactHostCommandOutputValue;
    this.killGraceMs = Math.max(10, Math.min(5_000, Math.trunc(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)));
  }

  async assertAvailable(): Promise<void> {
    await this.loadConfig();
  }

  async hostId(): Promise<string> {
    return (await this.loadConfig()).hostId;
  }

  async normalize(request: HostCommandRequestV0, scope: HostCommandScopeV0): Promise<HostCommandResolveResultV0> {
    const config = await this.loadConfig();
    return await normalizeHostCommandV0({
      request,
      scope,
      runtime: {
        hostId: () => config.hostId,
        profiles: () => config.profiles,
        realpath: async (filePath) => await this.safeRealpath(filePath),
        sha256File: async (filePath) => await this.safeSha256File(filePath)
      }
    });
  }

  async executeClaimed(
    claim: ClaimedHostCommandExecutionV0,
    options?: { signal?: AbortSignal }
  ): Promise<HostCommandExecutionResultV0> {
    const started = Date.now();
    let secrets: string[] = [];
    try {
      if (
        claim.descriptorHash !== sha256(claim.descriptor) ||
        claim.descriptor.argvHash !== sha256(claim.descriptor.argv) ||
        !hostCommandOutputLimitAllowedV0(claim.descriptor.resolverId, claim.descriptor.outputLimitBytes)
      ) return fixedFailure(started, "execution_scope_drift");

      const config = await this.loadConfig();
      const profile = config.profiles.find((candidate) =>
        isHostCommandResolverProfileEnabledV0(candidate) &&
        candidate.resolverId === claim.descriptor.resolverId &&
        candidate.executablePath === claim.descriptor.executablePath &&
        candidate.executableSha256 === claim.descriptor.executableSha256
      );
      if (!profile) return fixedFailure(started, "execution_scope_drift");
      if (
        profile.workingDirectory !== claim.descriptor.workingDirectory ||
        (profile.outputLimitBytes ?? HOST_COMMAND_MAX_OUTPUT_BYTES) !== claim.descriptor.outputLimitBytes
      ) return fixedFailure(started, "execution_scope_drift");
      if (
        claim.descriptor.targetIdentity !== undefined &&
        !profile.allowedArtifactRoots?.some((root) => sha256(root) === claim.descriptor.targetIdentity?.rootHash)
      ) return fixedFailure(started, "execution_scope_drift");
      if (
        claim.descriptor.resolverId === "db-cost-snapshot-v1" &&
        claim.descriptor.inspection.statementId === "Q22_NAMED_RAW_INDEX_DEFINITIONS" &&
        profile.allowRawIndexDefinitions !== true
      ) return fixedFailure(started, "execution_scope_drift");
      await revalidateHostCommandExecutionScopeV0({
        descriptor: claim.descriptor,
        runtime: {
          hostId: () => config.hostId,
          realpath: async (filePath) => await this.safeRealpath(filePath),
          sha256File: async (filePath) => await this.safeSha256File(filePath)
        }
      });
      if (claim.descriptor.resolverId === "git-v1") {
        const expectedEnvironment = {
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSH_COMMAND: buildFleetGitSshCommandV0(profile.boundFiles?.[0]?.path ?? "")
        };
        if (stableJson(claim.descriptor.environment) !== stableJson(expectedEnvironment)) {
          return fixedFailure(started, "execution_scope_drift");
        }
      } else if (claim.descriptor.environment !== undefined) {
        return fixedFailure(started, "execution_scope_drift");
      }

      const resolved = await this.resolveCredentials(claim);
      secrets = resolved.values;
      const argvBoundary = new Set([
        claim.descriptor.executablePath,
        basename(claim.descriptor.executablePath),
        ...claim.descriptor.argv
      ]);
      if (secrets.some((secret) => [...argvBoundary].some((value) => value.includes(secret)))) {
        return fixedFailure(started, "secret_in_argv");
      }

      const childEnv: Record<string, string> = { ...(claim.descriptor.environment ?? {}) };
      for (const name of profile.childEnvAllowlist ?? []) {
        const value = this.env[name];
        if (value !== undefined) childEnv[name] = value;
      }
      for (const [target, value] of resolved.targets) childEnv[target] = value;

      // Cancelled before anything ran: nothing is spawned, and the claim still finalizes.
      if (options?.signal?.aborted) return fixedFailure(started, "cancelled");
      const raw = await runChild({
        spawnImpl: this.spawnImpl,
        killProcessGroup: this.killProcessGroup,
        executablePath: claim.descriptor.executablePath,
        argv: claim.descriptor.argv,
        workingDirectory: claim.descriptor.workingDirectory ?? "/",
        env: childEnv,
        timeoutMs: claim.descriptor.timeoutMs,
        outputLimitBytes: claim.descriptor.outputLimitBytes,
        killGraceMs: this.killGraceMs,
        ...(options?.signal ? { signal: options.signal } : {})
      });
      try {
        const stdout = scrubText(raw.stdout, secrets, this.diagnosticsRedactor);
        const stderr = scrubText(raw.stderr, secrets, this.diagnosticsRedactor);
        const error = scrubText(raw.error, secrets, this.diagnosticsRedactor);
        const returnedOutputBytes = Buffer.byteLength(stdout ?? "", "utf8") + Buffer.byteLength(stderr ?? "", "utf8");
        if (returnedOutputBytes > claim.descriptor.outputLimitBytes) {
          return {
            durationMs: raw.durationMs,
            ...(raw.exitCode === undefined ? {} : { exitCode: raw.exitCode }),
            ...(raw.signal === undefined ? {} : { signal: raw.signal }),
            error: "output_limit_exceeded",
            truncated: true
          };
        }
        return {
          durationMs: raw.durationMs,
          ...(raw.exitCode === undefined ? {} : { exitCode: raw.exitCode }),
          ...(raw.signal === undefined ? {} : { signal: raw.signal }),
          ...(stdout === undefined ? {} : { stdout }),
          ...(stderr === undefined ? {} : { stderr }),
          ...(error === undefined ? {} : { error }),
          ...(raw.truncated ? { truncated: true } : {})
        };
      } catch {
        return { durationMs: raw.durationMs, error: "output_scrub_failed", ...(raw.truncated ? { truncated: true } : {}) };
      }
    } catch (error) {
      if (error instanceof HostCommandValidationError) return fixedFailure(started, error.code);
      return fixedFailure(started, "host_command_execution_failed");
    } finally {
      secrets.fill("");
    }
  }

  private async loadConfig(): Promise<HostCommandRuntimeConfigV0> {
    return await loadSecureHostCommandConfig({
      configPath: this.options.configPath,
      env: this.env,
      currentUid: this.options.currentUid
    });
  }

  private async safeRealpath(filePath: string): Promise<string> {
    try {
      return await realpath(filePath);
    } catch {
      throw executionDrift();
    }
  }

  private async safeSha256File(filePath: string): Promise<string> {
    try {
      return await sha256HostFile(filePath);
    } catch {
      throw executionDrift();
    }
  }

  private async resolveCredentials(claim: ClaimedHostCommandExecutionV0): Promise<{
    values: string[];
    targets: Array<[string, string]>;
  }> {
    const refs = new Map(Object.entries(claim.credentialRefs).map(([slot, ref]) => [slot.trim().toLowerCase(), ref]));
    if (refs.size !== Object.keys(claim.credentialRefs).length || refs.size !== claim.descriptor.credentials.length) {
      throw new HostCommandValidationError("credential_unavailable", "Credential resolution failed.");
    }
    const values: string[] = [];
    const targets: Array<[string, string]> = [];
    for (const credential of claim.descriptor.credentials) {
      const ref = refs.get(credential.slot);
      const source = ref?.kind === "vault" ? ref.ref : ref?.kind === "host-env" ? ref.name : undefined;
      if (
        !ref ||
        ref.kind !== credential.sourceKind ||
        !source ||
        sha256({ kind: ref.kind, source }) !== credential.sourceRefHash
      ) throw new HostCommandValidationError("credential_unavailable", "Credential resolution failed.");
      let value: string | undefined;
      try {
        value = ref.kind === "host-env"
          ? this.env[ref.name]
          : await this.resolveVaultCredential(ref.ref, claim.scope);
      } catch {
        value = undefined;
      }
      if (typeof value !== "string" || value.length === 0) {
        throw new HostCommandValidationError("credential_unavailable", "Credential resolution failed.");
      }
      values.push(value);
      targets.push([credential.targetEnv, value]);
    }
    return { values, targets };
  }

  private async resolveVaultCredential(ref: string, scope: HostCommandScopeV0): Promise<string | undefined> {
    if (this.options.resolveVaultCredential) {
      return await this.options.resolveVaultCredential(ref, scope);
    }
    const workspaceSecret = /^vault:\/\/workspace-secret\/([A-Z][A-Z0-9_]{0,127})$/.exec(ref);
    if (workspaceSecret) {
      return getWorkspaceSecretOnStore(this.options.store, {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        name: workspaceSecret[1]!
      }).value;
    }
    return resolveMem0HostCredential(ref, this.env, scope.workspaceId);
  }
}

export async function createAvailableHostCommandRuntimeAdapter(
  options: HostCommandRuntimeAdapterOptions
): Promise<CliHostCommandRuntimeAdapter | undefined> {
  const adapter = new CliHostCommandRuntimeAdapter(options);
  try {
    await adapter.assertAvailable();
    return adapter;
  } catch {
    return undefined;
  }
}
