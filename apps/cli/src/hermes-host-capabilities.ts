import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding
} from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hermesHomeDir, type HermesPathOptions } from "./skill-roots.js";

import {
  HERMES_HOST_CAPABILITY_ASSET_MANIFEST,
  readVerifiedHermesHostCapabilityAssets
} from "./hermes-host-capability-assets.js";

export const HERMES_HOST_REQUIRED_CAPABILITIES = [
  "pending-origin-replay",
  "curator-transition-hooks",
  "required-lifecycle-governor"
] as const;

export type HermesHostRequiredCapability = typeof HERMES_HOST_REQUIRED_CAPABILITIES[number];

export type HermesReviewedCommitState =
  | "pin-is-ancestor"
  | "known-but-not-ancestor"
  | "pin-unknown"
  | "install-absent";

export interface HermesHostRemediation {
  autoClearable: false;
  operatorAction: string;
}

export interface HermesHostCapabilityReport {
  root: string;
  installed: boolean;
  compatible: boolean;
  missing: HermesHostRequiredCapability[];
  state: HermesReviewedCommitState;
  trusted: boolean;
  reviewedCommit: string;
  headCommit?: string;
  headCommittedAt?: string;
  headAgeMs?: number;
  remediation?: HermesHostRemediation;
  diagnostic?: string;
}

interface HermesHostCapabilityProbeResult {
  kind: "hermes-host-capabilities.v1";
  reviewedCommit: typeof HERMES_REVIEWED_COMMIT;
  capabilities: Record<HermesHostRequiredCapability, 0 | 1>;
  failures: string[];
  moduleFingerprints?: Record<HermesReviewedModule, string>;
  importClosure?: {
    modules: string[];
    files: number;
    bytes: number;
    externalTopLevels: string[];
  };
}

export const HERMES_REVIEWED_COMMIT = "666ba0ccfde769dffbf32a2cd0980e8d29d640f0";
const HERMES_REVIEWED_MODULE_FINGERPRINTS = {
  manager: "a0f3e491e590f05a2a5137a4efde4d4faea98b8078b60dea33448bff70993792",
  provenance: "1ab3ea36bb1b70c0e3a1b38ef227646978790d1875b21eb51e31384ae07b67a0",
  plugins: "8854082c203b7872ff021fbae5e9acd05f6d0f9d0a066d705ea8d4b4d4fe189f",
  curator: "99b44b4b89af1acbbfe7eaff282d92dceede709d0a31b7a457f2c0cd869cf3a8"
} as const;
type HermesReviewedModule = keyof typeof HERMES_REVIEWED_MODULE_FINGERPRINTS;
const HERMES_REQUIRED_IMPORT_CLOSURE = [
  "agent",
  "agent.curator",
  "hermes_cli",
  "hermes_cli.config",
  "hermes_cli.middleware",
  "hermes_cli.plugins",
  "hermes_constants",
  "tools",
  "tools.registry",
  "tools.skill_manager_tool",
  "tools.skill_provenance",
  "tools.skill_usage",
  "utils"
] as const;

const HERMES_HOST_CAPABILITY_ASSET_ROOT = dirname(fileURLToPath(import.meta.url));
const HERMES_HOST_CAPABILITY_PROBE_NAME = "hermes-host-capability-probe.py";
const DEFAULT_HERMES_PYTHON = "/usr/bin/python3";
const PROBE_TIMEOUT_MS = 1_000;
const PROBE_MAX_BUFFER_BYTES = 64 * 1024;
const PROBE_MAX_ROOT_BYTES = 4 * 1024;
const GIT_TIMEOUT_MS = 1_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024;

function allCapabilitiesMissing(): HermesHostRequiredCapability[] {
  return [...HERMES_HOST_REQUIRED_CAPABILITIES];
}

function boundedDiagnostic(value: unknown): string | undefined {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 400) : undefined;
}

interface GitReadResult {
  status: number | null;
  stdout: string;
}

function runGitRead(root: string, args: string[]): GitReadResult {
  try {
    const gitExecutable = process.platform !== "win32" && existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
    const result = spawnSync(gitExecutable, ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0"
      },
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      shell: false,
      timeout: GIT_TIMEOUT_MS
    });
    return {
      status: result.status,
      stdout: typeof result.stdout === "string" ? result.stdout.trim() : ""
    };
  } catch {
    return { status: null, stdout: "" };
  }
}

function reviewedCommitState(root: string, nowMs: number): Pick<
  HermesHostCapabilityReport,
  "state" | "trusted" | "headCommit" | "headCommittedAt" | "headAgeMs"
> {
  // Boundary pin: a plain install directory nested inside SOME OTHER repository (a
  // git-initialised home, a parent checkout) must never borrow that repository's HEAD as
  // its own provenance. Only a toplevel that IS the install root yields head metadata.
  const toplevel = runGitRead(root, ["rev-parse", "--show-toplevel"]);
  let toplevelIsRoot = false;
  if (toplevel.status === 0 && toplevel.stdout) {
    try {
      toplevelIsRoot = realpathSync(toplevel.stdout) === realpathSync(root);
    } catch {
      toplevelIsRoot = false;
    }
  }
  if (!toplevelIsRoot) {
    return { state: "pin-unknown", trusted: false };
  }
  const head = runGitRead(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const headCommit = head.status === 0 && /^[0-9a-f]{40}$/i.test(head.stdout)
    ? head.stdout.toLowerCase()
    : undefined;
  const commitObject = headCommit
    ? runGitRead(root, ["cat-file", "commit", headCommit])
    : undefined;
  const committedAtMatch = commitObject?.status === 0
    ? /^committer .+ (\d+) [+-]\d{4}$/m.exec(commitObject.stdout)
    : undefined;
  const committedAtSeconds = committedAtMatch ? Number(committedAtMatch[1]) : undefined;
  const headCommittedAt = committedAtSeconds !== undefined && Number.isSafeInteger(committedAtSeconds)
    ? new Date(committedAtSeconds * 1_000).toISOString()
    : undefined;
  const headAgeMs = committedAtSeconds !== undefined && Number.isSafeInteger(committedAtSeconds)
    ? Math.max(0, nowMs - committedAtSeconds * 1_000)
    : undefined;
  const metadata = {
    ...(headCommit ? { headCommit } : {}),
    ...(headCommittedAt ? { headCommittedAt } : {}),
    ...(headAgeMs !== undefined ? { headAgeMs } : {})
  };

  if (!headCommit || runGitRead(root, ["cat-file", "-e", `${HERMES_REVIEWED_COMMIT}^{commit}`]).status !== 0) {
    return { state: "pin-unknown", trusted: false, ...metadata };
  }
  const ancestry = runGitRead(root, ["merge-base", "--is-ancestor", HERMES_REVIEWED_COMMIT, headCommit]);
  if (ancestry.status === 0) return { state: "pin-is-ancestor", trusted: true, ...metadata };
  if (ancestry.status === 1) return { state: "known-but-not-ancestor", trusted: false, ...metadata };
  return { state: "pin-unknown", trusted: false, ...metadata };
}

function remediationForState(root: string, state: HermesReviewedCommitState): HermesHostRemediation | undefined {
  switch (state) {
    case "install-absent":
      return {
        autoClearable: false,
        operatorAction: `Install Hermes Agent so its managed checkout exists at ${root}, then rerun \`hub doctor --surfaces hermes\`.`
      };
    case "pin-unknown":
      return {
        autoClearable: false,
        operatorAction: `Fetch or deepen the Hermes checkout until reviewed commit ${HERMES_REVIEWED_COMMIT} is locally available, then rerun \`hub doctor --surfaces hermes\`.`
      };
    case "known-but-not-ancestor":
      return {
        autoClearable: false,
        operatorAction: `Preserve local work, then check out reviewed commit ${HERMES_REVIEWED_COMMIT} at ${root}; alternatively re-review the installed Hermes commit and bump the Serai pin.`
      };
    case "pin-is-ancestor":
      return undefined;
  }
}

function untrustedReport(input: {
  root: string;
  installed: boolean;
  state: HermesReviewedCommitState;
  headCommit?: string;
  headCommittedAt?: string;
  headAgeMs?: number;
  diagnostic?: string;
}): HermesHostCapabilityReport {
  return {
    root: input.root,
    installed: input.installed,
    compatible: false,
    missing: allCapabilitiesMissing(),
    state: input.state,
    trusted: false,
    reviewedCommit: HERMES_REVIEWED_COMMIT,
    ...(input.headCommit ? { headCommit: input.headCommit } : {}),
    ...(input.headCommittedAt ? { headCommittedAt: input.headCommittedAt } : {}),
    ...(input.headAgeMs !== undefined ? { headAgeMs: input.headAgeMs } : {}),
    ...(remediationForState(input.root, input.state) ? { remediation: remediationForState(input.root, input.state) } : {}),
    ...(input.diagnostic ? { diagnostic: input.diagnostic } : {})
  };
}

function failedProcessDiagnostic(error: NodeJS.ErrnoException | undefined, status: number | null): string {
  if (error?.code === "ETIMEDOUT") return "Hermes capability probe timed out";
  if (error?.code === "ENOBUFS") return "Hermes capability probe exceeded its output ceiling";
  if (error?.code) return `Hermes capability probe failed (${error.code})`;
  return `Hermes capability probe exited with status ${status ?? "unknown"}`;
}

function pathWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot));
}

function assertSystemOwnedExecutable(path: string): void {
  if (process.platform === "win32") {
    throw new Error("Hermes Python system trust validation is unavailable on this platform");
  }
  let cursor = path;
  let executable = true;
  while (true) {
    const metadata = lstatSync(cursor);
    const expectedType = executable ? metadata.isFile() : metadata.isDirectory();
    if (
      !expectedType ||
      metadata.isSymbolicLink() ||
      metadata.uid !== 0 ||
      (metadata.mode & 0o022) !== 0
    ) {
      throw new Error("Hermes Python interpreter is outside the system trust boundary");
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    executable = false;
  }
}

/**
 * The interpreter trust boundary is POSIX-only: it requires owner uid 0 and no group/other
 * write, which cannot be evaluated on Windows at all. So on that platform the probe never
 * launches, whatever path is configured — which is a fact about this host, not about the
 * Hermes checkout, and not about the operator's configured path. The caller keeps the
 * trusted-launch diagnostic (that contract covers every way the launch can be refused) and
 * this supplies the reason only when no interpreter was configured, because that is the one
 * case where the operator has an action available. Never echoes a configured path.
 */
export function hermesInterpreterUnavailableReason(
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== "win32") return undefined;
  if (process.env.SERAI_HERMES_PYTHON?.trim()) return undefined;
  return "Hermes capability probe cannot run on Windows: the interpreter trust boundary is POSIX-only (owner uid 0, no group or other write) and no interpreter is configured, so the default POSIX interpreter path does not resolve. The capabilities listed as missing were not measured on this host.";
}

const HERMES_PROBE_LAUNCH_DIAGNOSTIC = "Hermes capability probe failed trusted-launch or asset-integrity validation";
const HERMES_PROBE_LAUNCH_ACTION = `Restore the reviewed Hermes source or re-review the installed commit and bump the Serai pin, then rerun \`hub doctor --surfaces hermes\`.`;

/**
 * What the report says when the probe could not be launched. The report still fails closed with
 * every capability listed (nothing was proven present), so the wording must not claim otherwise;
 * it only stops sending a Windows operator to repair a checkout that is not at fault.
 */
export function hermesProbeLaunchFailure(
  platform: NodeJS.Platform = process.platform
): { diagnostic: string; operatorAction: string } {
  const unavailable = hermesInterpreterUnavailableReason(platform);
  if (!unavailable) {
    return { diagnostic: HERMES_PROBE_LAUNCH_DIAGNOSTIC, operatorAction: HERMES_PROBE_LAUNCH_ACTION };
  }
  return {
    diagnostic: unavailable,
    operatorAction:
      "Nothing in the Hermes checkout needs repair. The Hermes host gate needs a POSIX host; on Windows the interpreter trust check cannot be evaluated, so configuring an interpreter does not clear this."
  };
}

function resolveHermesPython(hermesRoot: string): string {
  const configured = process.env.SERAI_HERMES_PYTHON?.trim();
  const requested = configured || DEFAULT_HERMES_PYTHON;
  if (!isAbsolute(requested)) {
    throw new Error("Hermes Python interpreter must be an absolute path");
  }
  const resolvedInterpreter = realpathSync.native(requested);
  const resolvedHermesRoot = realpathSync.native(hermesRoot);
  if (
    pathWithin(resolvedHermesRoot, resolve(requested)) ||
    pathWithin(resolvedHermesRoot, resolvedInterpreter)
  ) {
    throw new Error("Hermes Python interpreter may not come from the inspected checkout");
  }
  assertSystemOwnedExecutable(resolvedInterpreter);
  accessSync(resolvedInterpreter, constants.X_OK);
  return resolvedInterpreter;
}

function materializeVerifiedProbeAssets(bootstrapHome: string): string {
  const assets = readVerifiedHermesHostCapabilityAssets(HERMES_HOST_CAPABILITY_ASSET_ROOT);
  for (const asset of HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets) {
    const data = assets.get(asset.name);
    if (!data) throw new Error("Hermes analyzer asset manifest is incomplete");
    writeFileSync(join(bootstrapHome, asset.name), data, {
      flag: "wx",
      mode: 0o600
    });
  }
  return join(bootstrapHome, HERMES_HOST_CAPABILITY_PROBE_NAME);
}

function killFailedProbeProcessGroup(input: {
  error?: Error;
  pid?: number;
}): void {
  // A normal zero/nonzero exit has already reaped the trusted interpreter and
  // the attested analyzer cannot spawn children. Do not signal its former
  // numeric PGID after a normal exit: that id may already have been reused.
  if (process.platform === "win32" || !input.error || !input.pid) return;
  try {
    // spawnSync has already killed and reaped the group leader. On timeout or
    // another launch error, immediately kill descendants that still retain
    // the detached leader's process-group id.
    process.kill(-input.pid, "SIGKILL");
  } catch {
    // ESRCH is the normal no-descendants case; cleanup is best-effort.
  }
}

function parseProbeResult(stdout: string): HermesHostCapabilityProbeResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "hermes-host-capabilities.v1") return undefined;
  if (record.reviewedCommit !== HERMES_REVIEWED_COMMIT) return undefined;
  const capabilities = record.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return undefined;
  const revisions: Array<0 | 1> = [];
  for (const capability of HERMES_HOST_REQUIRED_CAPABILITIES) {
    const revision = (capabilities as Record<string, unknown>)[capability];
    if (revision !== 0 && revision !== 1) return undefined;
    revisions.push(revision);
  }
  if (!revisions.every((revision) => revision === revisions[0])) return undefined;
  if (!Array.isArray(record.failures) || !record.failures.every((failure) => typeof failure === "string")) {
    return undefined;
  }
  if (revisions[0] === 1) {
    if (record.failures.length > 0) return undefined;
    const fingerprints = record.moduleFingerprints;
    if (!fingerprints || typeof fingerprints !== "object" || Array.isArray(fingerprints)) return undefined;
    const entries = Object.entries(fingerprints);
    if (entries.length !== Object.keys(HERMES_REVIEWED_MODULE_FINGERPRINTS).length) return undefined;
    for (const [moduleName, expected] of Object.entries(HERMES_REVIEWED_MODULE_FINGERPRINTS)) {
      if ((fingerprints as Record<string, unknown>)[moduleName] !== expected) return undefined;
    }
    const closure = record.importClosure;
    if (!closure || typeof closure !== "object" || Array.isArray(closure)) return undefined;
    const closureRecord = closure as Record<string, unknown>;
    if (
      !Array.isArray(closureRecord.modules) ||
      closureRecord.modules.length === 0 ||
      closureRecord.modules.length > 128 ||
      !closureRecord.modules.every(
        (moduleName) => typeof moduleName === "string" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(moduleName)
      ) ||
      closureRecord.files !== closureRecord.modules.length ||
      typeof closureRecord.bytes !== "number" ||
      !Number.isSafeInteger(closureRecord.bytes) ||
      closureRecord.bytes <= 0 ||
      closureRecord.bytes > 8 * 1024 * 1024 ||
      !Array.isArray(closureRecord.externalTopLevels) ||
      closureRecord.externalTopLevels.length === 0 ||
      closureRecord.externalTopLevels.length > 128 ||
      !closureRecord.externalTopLevels.every(
        (moduleName) => typeof moduleName === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(moduleName)
      )
    ) {
      return undefined;
    }
    const modules = closureRecord.modules as string[];
    const externalTopLevels = closureRecord.externalTopLevels as string[];
    if (
      new Set(modules).size !== modules.length ||
      new Set(externalTopLevels).size !== externalTopLevels.length ||
      modules.some((moduleName, index) => index > 0 && modules[index - 1]! >= moduleName) ||
      externalTopLevels.some(
        (moduleName, index) => index > 0 && externalTopLevels[index - 1]! >= moduleName
      ) ||
      !HERMES_REQUIRED_IMPORT_CLOSURE.every((moduleName) => modules.includes(moduleName)) ||
      !externalTopLevels.includes("yaml")
    ) {
      return undefined;
    }
  } else if (
    record.failures.length === 0 ||
    record.moduleFingerprints !== undefined ||
    record.importClosure !== undefined
  ) {
    return undefined;
  }
  return parsed as HermesHostCapabilityProbeResult;
}

/**
 * Inspect the exact Hermes seams Serai depends on before enabling lifecycle
 * governance. Acceptance requires the normalized ASTs of the four seam
 * modules reviewed at commit 666ba0ccf, their bounded local import closure for
 * module initialization and the attested capability functions, and static
 * discoverability of required top-level external imports. Formatting and
 * comments may vary; bindings, predicates, call targets, literals, and control
 * flow may not. The checked-in analyzer never imports or executes the checkout.
 */
export function inspectHermesHostCapabilities(homeDir: string, nowMs = Date.now(), options: HermesPathOptions = {}): HermesHostCapabilityReport {
  const root = join(hermesHomeDir(homeDir, options), "hermes-agent");
  const installed = existsSync(root);
  if (!installed) {
    return untrustedReport({
      root,
      installed: false,
      state: "install-absent"
    });
  }
  const review = reviewedCommitState(root, nowMs);
  if (!review.trusted) {
    return untrustedReport({ root, installed: true, ...review });
  }
  if (Buffer.byteLength(root, "utf8") > PROBE_MAX_ROOT_BYTES) {
    return {
      root,
      installed: true,
      compatible: false,
      missing: allCapabilitiesMissing(),
      ...review,
      reviewedCommit: HERMES_REVIEWED_COMMIT,
      remediation: {
        autoClearable: false,
        operatorAction: `Move the Hermes managed checkout to a path below the inspection ceiling, then rerun \`hub doctor --surfaces hermes\`.`
      },
      diagnostic: "Hermes capability probe input exceeded its path ceiling"
    };
  }

  let bootstrapHome: string | undefined;
  let result: ReturnType<typeof spawnSync>;
  try {
    const isolatedHome = mkdtempSync(join(tmpdir(), "serai-hermes-capability-"));
    bootstrapHome = isolatedHome;
    result = (() => {
      const interpreter = resolveHermesPython(root);
      const probe = materializeVerifiedProbeAssets(isolatedHome);
      // Node forwards `detached` to uv_spawn for synchronous children even
      // though older @types/node releases omit it from SpawnSyncOptions.
      const spawnOptions: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
        cwd: isolatedHome,
        detached: process.platform !== "win32",
        encoding: "utf8",
        env: {
          HOME: isolatedHome,
          HERMES_HOME: isolatedHome,
          HERMES_SAFE_MODE: "1",
          LANG: process.env.LANG ?? "C.UTF-8",
          LC_ALL: process.env.LC_ALL ?? process.env.LANG ?? "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          PYTHONPATH: "",
          TMPDIR: isolatedHome
        },
        killSignal: "SIGKILL",
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        shell: false,
        timeout: PROBE_TIMEOUT_MS
      };
      const spawned = spawnSync(
        interpreter,
        ["-I", "-B", probe, root],
        spawnOptions
      );
      killFailedProbeProcessGroup(spawned);
      return spawned;
    })();
  } catch {
    const failure = hermesProbeLaunchFailure();
    return {
      root,
      installed: true,
      compatible: false,
      missing: allCapabilitiesMissing(),
      ...review,
      reviewedCommit: HERMES_REVIEWED_COMMIT,
      remediation: {
        autoClearable: false,
        operatorAction: failure.operatorAction
      },
      diagnostic: failure.diagnostic
    };
  } finally {
    if (bootstrapHome) {
      try {
        rmSync(bootstrapHome, { recursive: true, force: true });
      } catch {
        // Inspection is read-only and never throws because temporary cleanup failed.
      }
    }
  }
  if (result.error || result.status !== 0) {
    return {
      root,
      installed: true,
      compatible: false,
      missing: allCapabilitiesMissing(),
      ...review,
      reviewedCommit: HERMES_REVIEWED_COMMIT,
      remediation: {
        autoClearable: false,
        operatorAction: `Restore the reviewed Hermes source or re-review the installed commit and bump the Serai pin, then rerun \`hub doctor --surfaces hermes\`.`
      },
      diagnostic: failedProcessDiagnostic(result.error as NodeJS.ErrnoException | undefined, result.status)
    };
  }

  const stdout = typeof result.stdout === "string"
    ? result.stdout
    : result.stdout?.toString("utf8") ?? "";
  const probed = parseProbeResult(stdout);
  if (!probed) {
    return {
      root,
      installed: true,
      compatible: false,
      missing: allCapabilitiesMissing(),
      ...review,
      reviewedCommit: HERMES_REVIEWED_COMMIT,
      remediation: {
        autoClearable: false,
        operatorAction: `Restore the reviewed Hermes source or re-review the installed commit and bump the Serai pin, then rerun \`hub doctor --surfaces hermes\`.`
      },
      diagnostic: "Hermes capability probe returned malformed output"
    };
  }
  const missing = HERMES_HOST_REQUIRED_CAPABILITIES.filter(
    (capability) => probed.capabilities[capability] !== 1
  );
  return {
    root,
    installed: true,
    compatible: missing.length === 0 && probed.failures.length === 0,
    missing,
    ...review,
    reviewedCommit: HERMES_REVIEWED_COMMIT,
    ...(missing.length > 0 || probed.failures.length > 0
      ? {
          remediation: {
            autoClearable: false,
            operatorAction: `Restore the reviewed Hermes source or re-review the installed commit and bump the Serai pin, then rerun \`hub doctor --surfaces hermes\`.`
          } satisfies HermesHostRemediation
        }
      : {}),
    diagnostic: boundedDiagnostic(probed.failures.join("; "))
  };
}

/**
 * Hermes' own skill discovery roots, replicated read-only.
 *
 * `agent/skill_utils.get_all_skills_dirs()` = `~/.hermes/skills` plus every existing
 * entry of `skills.external_dirs`; non-existent external dirs are dropped silently
 * (`skill_utils.py:355`). Serai's projection root (`~/.serai/materialized/hermes/skills`)
 * reaches Hermes ONLY through that list, so the candidate count that decides the
 * projection probe has to be computed over exactly these roots.
 *
 * The YAML is read with a minimal sequence scan rather than
 * `inspectHermesManagedSkillsConfig`: `connect-config.ts` already imports THIS module, so
 * importing it back would close a module cycle. This reader never writes — W1-D must
 * never edit `~/.hermes/config.yaml` (N12).
 */
export function hermesSkillDiscoveryRoots(homeDir: string, options: HermesPathOptions = {}): string[] {
  const hermesHome = hermesHomeDir(homeDir, options);
  const roots = [join(hermesHome, "skills")];
  for (const dir of readHermesExternalSkillDirs(join(hermesHome, "config.yaml"))) {
    // Hermes resolves `~` itself (`Path.expanduser`), so a hand-edited
    // `external_dirs: [~/.serai/materialized/hermes/skills]` is a real root to the host.
    // Leaving it unexpanded made the probe miss the root and report one candidate where
    // the host sees two — a FALSE `ok` on exactly the ambiguity N11 forbids.
    const expanded = dir === "~" ? homeDir : dir.startsWith("~/") ? join(homeDir, dir.slice(2)) : dir;
    if (!roots.includes(expanded)) roots.push(expanded);
  }
  return roots;
}

/** Lenient `skills.external_dirs` reader: block sequence or inline flow list, nothing else. */
export function readHermesExternalSkillDirs(configPath: string): string[] {
  let content: string;
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    return [];
  }
  const lines = content.split(/\r?\n/);
  const skillsIndex = lines.findIndex((line) => /^skills:\s*(#.*)?$/.test(line));
  if (skillsIndex < 0) return [];
  const dirs: string[] = [];
  for (let index = skillsIndex + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (/^\S/.test(line)) break; // dedented out of the `skills:` block
    const inline = /^\s+external_dirs:\s*\[(.*)\]\s*(#.*)?$/.exec(line);
    if (inline) {
      for (const raw of (inline[1] ?? "").split(",")) {
        const value = unquoteYamlScalar(raw.trim());
        if (value) dirs.push(value);
      }
      break;
    }
    if (!/^\s+external_dirs:\s*(#.*)?$/.test(line)) continue;
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const item = /^\s+-\s+(.*)$/.exec(lines[cursor] ?? "");
      if (!item) break;
      const value = unquoteYamlScalar((item[1] ?? "").replace(/\s+#.*$/, "").trim());
      if (value) dirs.push(value);
    }
    break;
  }
  return dirs;
}

function unquoteYamlScalar(value: string): string {
  if (value.length >= 2 && ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'")))) {
    const inner = value.slice(1, -1);
    return value.startsWith("\"") ? inner.replace(/\\(.)/g, "$1") : inner.replace(/''/g, "'");
  }
  return value;
}

export function formatHermesHostCapabilityFailure(report: HermesHostCapabilityReport): string {
  if (!report.installed) {
    return `Hermes host source not found at ${report.root}; state=${report.state}`;
  }
  const missing = report.missing.length > 0 ? report.missing.join(", ") : "probe integrity";
  const diagnostic = report.diagnostic ? ` (${report.diagnostic})` : "";
  const remediation = report.remediation
    ? ` Cannot auto-clear; operator action: ${report.remediation.operatorAction}`
    : "";
  return `Hermes host at ${report.root} is ${report.state} and lacks required Serai capabilities: ${missing}${diagnostic}.${remediation}`;
}
