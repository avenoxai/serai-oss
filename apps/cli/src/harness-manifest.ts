import { hermesHomeDir, type FlowlyPathOptions } from "./skill-roots.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSkillMarkdown, skillContentDigest, skillInstallRelativeDir, type SkillLayout } from "@serai/core";
import { canonicalSkillFileContent } from "./skill-install-provenance.js";

import { flowlyHomeDir, loadAllSkillPackages, skillsRootForSurface, type OnboardSurface } from "./onboard.js";
import { harnessUpdateCommand } from "./connect-state.js";
import { CANONICAL_HOOKS, HOOK_SURFACES, stableHookShape } from "./harness-canonical.js";
import { parseMinimalToml, seraiMcpServerEntry } from "./wire.js";
import {
  HERMES_PLUGIN_NAME,
  HERMES_PLUGIN_SOURCE_REL,
  isHermesRuntimeAttestationKey,
  inspectHermesManagedConfig,
  inspectHermesManagedSkillsConfig,
  snapshotHermesPluginDirectory
} from "./connect-config.js";
import { readMemoryBlockBody, surfaceMemoryFiles, memoryBodyForTarget, SERAI_BLOCK_START, SERAI_BLOCK_END } from "./memory-blocks.js";
import { hermesHubSkillsRoot } from "./hermes-skill-paths.js";
import { commandHasHookPrefix, splitShellWords } from "./hook-command-grammar.js";
import {
  classifyArtifact,
  type ArtifactStatus,
  type HarnessArtifactClass,
  type InstalledHarness
} from "./harness-state.js";

/**
 * The harness manifest is the content-addressed source of truth for "what the
 * running CLI would write right now". Each hub-owned artifact hashes to a
 * `canonicalHash`; the sorted aggregate of those is the `bundleVersion`. No
 * semver to bump — `git pull` (laptop) or `docker compose up --build` (deployment host)
 * is the version bump, because the next manifest build recomputes the hashes
 * from the moved files/constants.
 *
 * The MCP entry, hook commands, and memory body are surface-specific but
 * deterministic (code constants / a checked-in template), so the bundle is
 * stable across machines.
 */

/** Cosmetic release headline — display only. NEVER used as a drift comparison key. */
export const HARNESS_RELEASE = "harness.2026.06.0";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Surfaces that install skill packages on disk (mcp has none). */
export const SKILL_SURFACES: OnboardSurface[] = ["claude-code", "codex", "hermes", "flowly"];
/** Surfaces that register the Serai MCP server in their native on-disk config. */
export const MCP_SURFACES: OnboardSurface[] = ["claude-code", "codex", "hermes", "flowly"];
/** Surfaces with a machine-local runtime contract managed by connect/update. */
export const RUNTIME_SURFACES: OnboardSurface[] = ["codex", "hermes"];

export interface CanonicalSkillFile {
  slug: string;
  installDir: string;
  relPath: string;
  /** Surface-independent content key for the bundle hash. */
  contentKey: string;
  hash: string;
  bytes: string;
  previousLayoutHash?: string;
}

export interface CanonicalHookEntry {
  surface: OnboardSurface;
  event: string;
  matcher: string | null;
  command: string;
  contentKey: string;
  hash: string;
}

export interface CanonicalMcpEntry {
  surface: OnboardSurface;
  contentKey: string;
  hash: string;
  entry: { command: string; args: string[]; env?: Record<string, string> };
}
export interface CanonicalRuntimeEntry {
  surface: OnboardSurface;
  contentKey: string;
  hash: string;
}

export interface CanonicalSet {
  release: string;
  bundleVersion: string;
  skillFiles: CanonicalSkillFile[];
  hooks: CanonicalHookEntry[];
  mcp: CanonicalMcpEntry[];
  runtimes: CanonicalRuntimeEntry[];
  memoryBody: string;
  memoryHash: string;
}

const HERMES_RUNTIME_HOOKS = {
  sessionStart: "session-start --surface hermes --harness --syncSkills",
  userPromptSubmit: "hook-prompt --surface hermes --harness",
  preToolUse: "hook-pretool --surface hermes --harness",
  postToolUse: "hook-posttool --surface hermes --harness",
  preCompact: "hook-precompact --surface hermes --harness",
  postCompact: "hook-postcompact --surface hermes --harness",
  stop: "hook-stop --surface hermes --harness",
  heartbeat: "agent-heartbeat --surface hermes --presence online --json"
} as const;

const HERMES_RUNTIME_ALLOWED_KEYS = new Set([
  "skillPath",
  "surface",
  "authoritativeBoundary",
  "identityHint",
  "enforcement",
  "runtimeAttestationKey",
  "skills",
  "managedSkills",
  "hooks",
  "heartbeat"
]);

const HERMES_RUNTIME_CANONICAL = {
  skillPath: "canonical",
  surface: "hermes",
  authoritativeBoundary: "runtime-cwd-repo-config",
  identityHint: { actorId: "present" },
  enforcement: "configured",
  runtimeAttestationKey: "present",
  skills: {
    sessionStartGlobalPull: true,
    externalRoot: "canonical",
    projectSkills: "fetch-only"
  },
  managedSkills: {
    externalRoot: "canonical",
    externalRootOwnership: "configured",
    writeApprovalRestore: "configured",
    lifecycleGovernorRestore: "configured"
  },
  hooks: HERMES_RUNTIME_HOOKS,
  heartbeat: { enabled: true, intervalSeconds: 60 },
  unexpectedKeys: []
};

/**
 * Build the canonical set from the repo working tree + code constants. Reads the
 * same skill files the installer copies (via `loadAllSkillPackages`) and the
 * checked-in memory-block template. Throws if a required source is missing
 * (fail-closed: a determinism bug should surface, not silently fork the hash).
 */
export function buildCanonicalSet(repoRoot: string, layout: SkillLayout = "flat"): CanonicalSet {
  const skillFiles: CanonicalSkillFile[] = [];
  const previousPackages = loadAllSkillPackages(repoRoot, layout === "nested" ? "flat" : "nested");
  for (const pkg of loadAllSkillPackages(repoRoot, layout)) {
    for (const file of pkg.files) {
      const contentKey = `skill:${pkg.slug}/${file.relPath}`;
      const bytes = canonicalSkillFileContent(file.relPath, file.content);
      const previousFile = previousPackages.find((entry) => entry.slug === pkg.slug)?.files.find((entry) => entry.relPath === file.relPath);
      skillFiles.push({ slug: pkg.slug, installDir: pkg.installDir, relPath: file.relPath, contentKey,
        hash: sha256(bytes), bytes,
        previousLayoutHash: previousFile ? sha256(canonicalSkillFileContent(file.relPath, previousFile.content)) : undefined });
    }
  }

  const hooks: CanonicalHookEntry[] = [];
  for (const surface of HOOK_SURFACES) {
    for (const hook of CANONICAL_HOOKS[surface] ?? []) {
      const matcher = hook.matcher ?? null;
      const contentKey = `hook:${surface}:${hook.event}`;
      hooks.push({
        surface,
        event: hook.event,
        matcher,
        command: hook.command,
        contentKey,
        hash: sha256(stableHookShape({ event: hook.event, matcher, command: hook.command, timeout: hook.timeoutSec }))
      });
    }
  }

  const mcp: CanonicalMcpEntry[] = [];
  for (const surface of MCP_SURFACES) {
    const entry = seraiMcpServerEntry(undefined, surface);
    mcp.push({ surface, contentKey: `mcp:${surface}`, hash: sha256(stableMcp(entry)), entry });
  }

  const pluginFiles = snapshotHermesPluginDirectory(join(repoRoot, HERMES_PLUGIN_SOURCE_REL));
  if (!pluginFiles) throw new Error(`Hermes plugin source not found at ${join(repoRoot, HERMES_PLUGIN_SOURCE_REL)}.`);
  const runtimes: CanonicalRuntimeEntry[] = [
    {
      surface: "codex",
      contentKey: "runtime:codex:shell-surface",
      hash: sha256("codex")
    },
    {
      surface: "hermes",
      contentKey: "runtime:hermes:contract",
      hash: sha256(stableJson(HERMES_RUNTIME_CANONICAL))
    },
    {
      surface: "hermes",
      contentKey: "runtime:hermes:plugin",
      hash: sha256(stableJson(pluginFiles))
    },
    {
      surface: "hermes",
      contentKey: "runtime:hermes:plugin-enabled",
      hash: sha256(stableJson(true))
    },
    {
      surface: "hermes",
      contentKey: "runtime:hermes:managed-skills-config",
      hash: sha256(stableJson({
        writeApproval: true,
        lifecycleGovernorRequired: true,
        externalRoot: "canonical"
      }))
    }
  ];
  const memoryBody = readMemoryBlockBody(repoRoot).trim();
  const memoryHash = sha256(memoryBody);

  const bundleVersion = computeBundleVersion({ skillFiles, hooks, mcp, runtimes, memoryHash });
  return { release: HARNESS_RELEASE, bundleVersion, skillFiles, hooks, mcp, runtimes, memoryBody, memoryHash };
}

/**
 * The content-addressed bundle fingerprint: sha256 over the sorted map of every
 * artifact's content key -> canonical hash. Order-independent (we sort), so the
 * same content always yields the same bundle regardless of enumeration order.
 */
export function computeBundleVersion(input: {
  skillFiles: { contentKey: string; hash: string }[];
  hooks: { contentKey: string; hash: string }[];
  mcp: { contentKey: string; hash: string }[];
  runtimes: { contentKey: string; hash: string }[];
  memoryHash: string;
}): string {
  const map: Record<string, string> = {};
  for (const f of input.skillFiles) map[f.contentKey] = f.hash;
  for (const h of input.hooks) map[h.contentKey] = h.hash;
  for (const m of input.mcp) map[m.contentKey] = m.hash;
  for (const runtime of input.runtimes) map[runtime.contentKey] = runtime.hash;
  map["memory:body"] = input.memoryHash;
  const sorted = Object.keys(map).sort().map((key) => [key, map[key]]);
  return sha256(JSON.stringify(sorted));
}

function stableMcp(entry: { command: string; args: string[]; env?: Record<string, string> }): string {
  const stable = entry.env === undefined
    ? { command: entry.command, args: entry.args }
    : { command: entry.command, args: entry.args, env: entry.env };
  return JSON.stringify(stable);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "\"__undefined__\"";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeHermesRuntimeCommand(value: unknown, expected: string): unknown {
  if (typeof value !== "string") return value;
  const expectedTokens = splitShellWords(expected);
  if (!commandHasHookPrefix(value, expectedTokens)) return value.trim();
  const subcommand = expectedTokens[0];
  if (!subcommand) return value.trim();
  const start = value.indexOf(`${subcommand} `);
  return start >= 0 ? value.slice(start).trim() : value.trim();
}

function normalizedHermesRuntime(value: unknown, homeDir: string, options: FlowlyPathOptions = {}): Record<string, unknown> | undefined {
  const record = objectRecord(value);
  if (!record) return undefined;
  const identityHint = objectRecord(record.identityHint);
  const skills = objectRecord(record.skills);
  const managedSkills = objectRecord(record.managedSkills);
  const hooks = objectRecord(record.hooks);
  const heartbeat = objectRecord(record.heartbeat);
  const actorId = identityHint?.actorId;
  const enforcement = record.enforcement;
  const canonicalSkillPath = join(hermesHomeDir(homeDir, options), "skills", "serai-agent-bootstrap");
  const canonicalExternalRoot = hermesHubSkillsRoot(homeDir);
  const externalRootPreexisting = managedSkills?.externalRootPreexisting;
  const previousWriteApproval = managedSkills?.previousWriteApproval;
  const previousLifecycleGovernorRequired = managedSkills?.previousLifecycleGovernorRequired;
  const writeApprovalRestoreValid = previousWriteApproval === null || typeof previousWriteApproval === "boolean";
  const lifecycleGovernorRestoreValid = previousLifecycleGovernorRequired === null
    || typeof previousLifecycleGovernorRequired === "boolean";

  return {
    skillPath: record.skillPath === canonicalSkillPath ? "canonical" : record.skillPath,
    surface: record.surface,
    authoritativeBoundary: record.authoritativeBoundary,
    identityHint: {
      actorId: typeof actorId === "string" && actorId.trim() ? "present" : actorId
    },
    enforcement: enforcement === "binding" || enforcement === "advisory" ? "configured" : enforcement,
    runtimeAttestationKey: isHermesRuntimeAttestationKey(record.runtimeAttestationKey)
      ? "present"
      : record.runtimeAttestationKey,
    skills: {
      sessionStartGlobalPull: skills?.sessionStartGlobalPull,
      externalRoot: skills?.externalRoot === canonicalExternalRoot ? "canonical" : skills?.externalRoot,
      projectSkills: skills?.projectSkills
    },
    managedSkills: {
      externalRoot: managedSkills?.externalRoot === canonicalExternalRoot ? "canonical" : managedSkills?.externalRoot,
      externalRootOwnership: typeof externalRootPreexisting === "boolean" ? "configured" : externalRootPreexisting,
      writeApprovalRestore: writeApprovalRestoreValid ? "configured" : previousWriteApproval,
      lifecycleGovernorRestore: lifecycleGovernorRestoreValid
        ? "configured"
        : previousLifecycleGovernorRequired
    },
    hooks: Object.fromEntries(
      Object.entries(HERMES_RUNTIME_HOOKS).map(([key, expected]) => [
        key,
        normalizeHermesRuntimeCommand(hooks?.[key], expected)
      ])
    ),
    heartbeat: {
      enabled: heartbeat?.enabled,
      intervalSeconds: heartbeat?.intervalSeconds
    },
    unexpectedKeys: Object.keys(record).filter((key) => !HERMES_RUNTIME_ALLOWED_KEYS.has(key)).sort()
  };
}

function isExactMcpEntry(value: unknown): value is { command: string; args: string[]; env?: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const allowedKeys = record.env === undefined ? ["args", "command"] : ["args", "command", "env"];
  const env = record.env === undefined ? undefined : record.env as Record<string, unknown>;
  return keys.length === allowedKeys.length
    && allowedKeys.every((key, index) => keys[index] === key)
    && typeof record.command === "string"
    && Array.isArray(record.args)
    && record.args.every((arg) => typeof arg === "string")
    && (env === undefined || Object.values(env).every((value) => typeof value === "string"));
}

function mcpDiskHash(value: unknown): string {
  return sha256(isExactMcpEntry(value) ? stableMcp(value) : stableJson(value));
}

export interface ArtifactDiff {
  /** Preserved entrypoint in the other layout, including locally edited copies. */
  legacyLayoutPath?: string;
  /** Known rendering of this exact shipped file in the other install layout. */
  previousLayoutHash?: string;
  skillEntrypoint?: boolean;
  needsProvenance?: boolean;
  /** Surface-scoped stable id, e.g. "claude-code:skill:serai-memory/SKILL.md". */
  id: string;
  surface: OnboardSurface;
  class: HarnessArtifactClass;
  label: string;
  /** Disk file the artifact lives in (the file itself for skills/memory; the config file for hook/mcp). */
  path: string;
  canonicalHash: string;
  diskHash: string | null;
  installedHash: string | undefined;
  status: ArtifactStatus;
  /** Canonical bytes for plain-file artifacts (skills). Undefined for config-merge artifacts (hook/mcp/memory) with dedicated writers. */
  canonicalBytes?: string;
  /**
   * Hooks only: more than one hub-owned entry for this event lingers in the config
   * (e.g. a stale `--json` copy beside the canonical `--harness` one). The winning
   * entry may still hash up-to-date, so this is an independent drift axis — a write
   * (`mergeHookCommand`) collapses the redundant copies.
   */
  duplicated?: boolean;
}

/** One copy of a skill artifact that participates in a cross-surface byte fork. */
export interface CrossSurfaceForkCopy {
  surface: OnboardSurface;
  path: string;
  /** The copy's comparable content hash (canonical rendering when it is a known other-layout body). */
  hash: string;
  /** This copy's OWN three-hash classification. The fork never overwrites it. */
  status: ArtifactStatus;
  /** Exact command that reconciles THIS copy, or undefined when it needs nothing. */
  remedy?: string;
}

/** A same-slug artifact whose installed copies do not agree byte-for-byte across surfaces. */
export interface CrossSurfaceFork {
  label: string;
  copies: CrossSurfaceForkCopy[];
}

/**
 * The command that actually reconciles one copy, derived from that copy's own status.
 * `up-to-date` needs nothing unless its provenance stamp is absent (update writes the stamp);
 * `locally-modified`/`unmanaged` need the explicit adoption flag; `stale`/`missing` heal by default.
 */
function forkRemedy(diff: ArtifactDiff): string | undefined {
  if (diff.status === "locally-modified" || diff.status === "unmanaged") return harnessUpdateCommand(diff.surface, true);
  if (diff.status === "up-to-date") return diff.needsProvenance === true ? harnessUpdateCommand(diff.surface) : undefined;
  return harnessUpdateCommand(diff.surface);
}

/**
 * Report same-slug cross-surface byte forks WITHOUT touching any copy's status.
 *
 * The previous pass (`markCrossSurfaceSkillDivergence`) overwrote every copy's status with a
 * protected `diverged`, including `up-to-date` and the auto-healable `stale`. Reconcile then
 * skipped the whole group before the provenance re-stamp and before `shouldHeal`, so one forked
 * surface wedged every healthy copy of that artifact, `--include-local-modified` could not reach
 * it, and the machine could never leave `unstamped` (SKR-33/SKR-27). A fork is a fact about a
 * GROUP; it is not a property of any single copy, so it is reported, never assigned: each copy
 * still reconciles against the canonical bundle under its own classification.
 */
export function collectCrossSurfaceSkillForks(diffsBySurface: Record<string, ArtifactDiff[]>): CrossSurfaceFork[] {
  const byArtifact = new Map<string, ArtifactDiff[]>();
  for (const diff of Object.values(diffsBySurface).flat()) {
    if (diff.class !== "skill" || diff.diskHash === null) continue;
    const group = byArtifact.get(diff.label) ?? [];
    group.push(diff);
    byArtifact.set(diff.label, group);
  }
  const forks: CrossSurfaceFork[] = [];
  for (const [label, group] of byArtifact) {
    // A partially migrated home can carry both canonical layout renderings. Only
    // these exact known bodies share an identity; arbitrary historical/local edits still fork.
    const comparableHash = (diff: ArtifactDiff) => diff.diskHash === diff.previousLayoutHash
      ? diff.canonicalHash : diff.diskHash!;
    if (new Set(group.map(comparableHash)).size < 2) continue;
    const seen = new Set<string>();
    const copies: CrossSurfaceForkCopy[] = [];
    for (const diff of [...group].sort((left, right) => left.path.localeCompare(right.path))) {
      if (seen.has(diff.path)) continue;
      seen.add(diff.path);
      const remedy = forkRemedy(diff);
      copies.push({
        surface: diff.surface,
        path: diff.path,
        hash: comparableHash(diff),
        status: diff.status,
        ...(remedy ? { remedy } : {})
      });
    }
    forks.push({ label, copies });
  }
  return forks.sort((left, right) => left.label.localeCompare(right.label));
}

/**
 * One informational line per fork, naming the exact remedy for each copy. A copy that already
 * matches canonical is named as needing nothing — no copy is ever labelled with a status that
 * hides its own classification.
 */
export function renderCrossSurfaceForkLines(forks: readonly CrossSurfaceFork[]): string[] {
  return forks.map((fork) => {
    const copies = fork.copies
      .map((copy) => `${copy.surface} ${copy.path} (${copy.status}; ${copy.remedy ?? "no action needed"})`)
      .join("; ");
    return `cross-surface skill fork (informational): ${fork.label} differs across ${fork.copies.length} installed copies — ${copies}`;
  });
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readJsonLenient(path: string): Record<string, unknown> | undefined {
  const raw = readIfExists(path);
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function recordFor(installed: InstalledHarness | undefined, surface: OnboardSurface, id: string): string | undefined {
  return installed?.perSurface?.[surface]?.[id]?.installedHash;
}

/** Locate the installed serai hook entry for an event and return its {matcher, command}, or null. */
function findInstalledHook(
  configHooks: Record<string, unknown> | undefined,
  event: string,
  subcommand: string,
  surface: OnboardSurface,
  canonicalHash: string
): { matcher: string | null; command: string; timeout?: unknown } | null {
  const entries = configHooks?.[event];
  if (!Array.isArray(entries)) return null;
  const expectedPrefix = [subcommand, "--surface", surface];
  let firstMatch: { matcher: string | null; command: string; timeout?: unknown } | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const matcher = (entry as Record<string, unknown>).matcher;
    const hookList = (entry as Record<string, unknown>).hooks;
    if (!Array.isArray(hookList)) continue;
    for (const hook of hookList) {
      const command = (hook as Record<string, unknown>)?.command;
      if (typeof command !== "string") continue;
      if (!commandHasHookPrefix(command, expectedPrefix)) continue;
      const timeout = (hook as Record<string, unknown>)?.timeout;
      const found = { matcher: typeof matcher === "string" ? matcher : null, command, ...(timeout !== undefined ? { timeout } : {}) };
      if (sha256(stableHookShape({ event, matcher: found.matcher, command, timeout })) === canonicalHash) return found;
      firstMatch ??= found;
    }
  }
  return firstMatch;
}

/**
 * Count the hub-owned entries under one event that `mergeHookCommand` would collapse —
 * entries whose JSON carries the `<subcommand> --surface <surface>` needle. More than
 * one means redundant duplicates linger (a stale `--json` copy beside the canonical
 * `--harness` one, say). This mirrors the installer's collapse predicate exactly, so
 * "duplicated" here ⟺ "a write would dedup them" — detection and repair never disagree.
 */
function countHubHookEntries(entries: unknown, subcommand: string, surface: OnboardSurface): number {
  if (!Array.isArray(entries)) return 0;
  const expectedPrefix = [subcommand, "--surface", surface];
  return entries.filter((entry) => {
    if (entry === null || typeof entry !== "object") return false;
    const hookList = (entry as Record<string, unknown>).hooks;
    if (!Array.isArray(hookList)) return false;
    return hookList.some((hook) => {
      const command = (hook as Record<string, unknown>)?.command;
      return typeof command === "string" && commandHasHookPrefix(command, expectedPrefix);
    });
  }).length;
}

/** Hash the codex `[mcp_servers.serai]` table plus its non-secret env table, preserving custom/malformed entries as modified. */
function readCodexMcpDiskHash(configPath: string): string | null {
  const raw = readIfExists(configPath);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  const values: Record<string, unknown> = {};
  let sawMain = false;
  let current: "main" | "env" | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "[mcp_servers.serai]") {
      sawMain = true;
      current = "main";
      continue;
    }
    if (trimmed === "[mcp_servers.serai.env]") {
      current = "env";
      values.env ??= {};
      continue;
    }
    if (/^\s*\[/.test(line)) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const key = m[1] ?? "";
    try {
      const value = JSON.parse(m[2] ?? "");
      if (current === "env") (values.env as Record<string, unknown>)[key] = value;
      else values[key] = value;
    } catch {
      const value = { unparseable: m[2] ?? "" };
      if (current === "env") (values.env as Record<string, unknown>)[key] = value;
      else values[key] = value;
    }
  }
  return sawMain ? mcpDiskHash(values) : null;
}

/** Extract and trim the body between the serai sentinels, or null if no block. */
function extractMemoryBody(filePath: string): string | null {
  const raw = readIfExists(filePath);
  if (raw === undefined) return null;
  const start = raw.indexOf(SERAI_BLOCK_START);
  if (start < 0) return null;
  const end = raw.indexOf(SERAI_BLOCK_END, start + SERAI_BLOCK_START.length);
  if (end < 0) return null;
  return raw.slice(start + SERAI_BLOCK_START.length, end).trim();
}

/**
 * Diff one surface's installed harness against canonical. Returns one entry per
 * hub-owned artifact present in the canonical set (skills/hooks/mcp/runtime) plus
 * each expected surface memory block. `installed` is the `~/.serai/harness.json`
 * record (undefined when none exists yet).
 */
export function diffSurface(
  homeDir: string,
  repoRoot: string,
  surface: OnboardSurface,
  canonical: CanonicalSet,
  installed: InstalledHarness | undefined,
  options: FlowlyPathOptions = {}
): ArtifactDiff[] {
  const diffs: ArtifactDiff[] = [];

  // Skills
  const skillsRoot = SKILL_SURFACES.includes(surface) ? skillsRootForSurface(homeDir, surface, options) : undefined;
  if (skillsRoot) {
    for (const file of canonical.skillFiles) {
      const path = join(skillsRoot, file.installDir, file.relPath);
      const onDisk = readIfExists(path);
      const diskHash = onDisk === undefined ? null : sha256(canonicalSkillFileContent(file.relPath, onDisk));
      const provenance = file.relPath === "SKILL.md" && onDisk !== undefined ? parseSkillMarkdown(onDisk).provenance : undefined;
      const otherDir = skillInstallRelativeDir(file.slug, file.installDir === file.slug ? "nested" : "flat");
      const legacyPath = file.relPath === "SKILL.md" && otherDir !== file.installDir
        ? join(skillsRoot, otherDir, file.relPath) : undefined;
      const id = `${surface}:skill:${file.slug}/${file.relPath}`;
      diffs.push({
        id,
        surface,
        class: "skill",
        label: `${file.slug}/${file.relPath}`,
        path,
        canonicalHash: file.hash,
        diskHash,
        installedHash: recordFor(installed, surface, id),
        status: diskHash !== file.hash && diskHash === file.previousLayoutHash ? "stale"
          : classifyArtifact(diskHash, file.hash, recordFor(installed, surface, id)),
        canonicalBytes: file.bytes,
        ...(legacyPath && existsSync(legacyPath) ? { legacyLayoutPath: legacyPath } : {}),
        previousLayoutHash: file.previousLayoutHash,
        skillEntrypoint: file.relPath === "SKILL.md",
        needsProvenance: file.relPath === "SKILL.md" && onDisk !== undefined
          && (!provenance || provenance.contentSha !== skillContentDigest(onDisk))
      });
    }
  }

  // Hooks (claude-code / codex)
  if (HOOK_SURFACES.includes(surface)) {
    const configHooks = readSurfaceHooks(homeDir, surface);
    for (const hook of canonical.hooks.filter((h) => h.surface === surface)) {
      const subcommand = hook.command.split(" ")[0] ?? "";
      const found = findInstalledHook(configHooks.hooks, hook.event, subcommand, surface, hook.hash);
      const diskHash = found
        ? sha256(stableHookShape({ event: hook.event, matcher: found.matcher, command: found.command, timeout: found.timeout }))
        : null;
      const id = `${surface}:hook:${hook.event}`;
      diffs.push({
        id,
        surface,
        class: "hook",
        label: `hook:${hook.event}`,
        path: configHooks.path,
        canonicalHash: hook.hash,
        diskHash,
        installedHash: recordFor(installed, surface, id),
        status: classifyArtifact(diskHash, hook.hash, recordFor(installed, surface, id)),
        duplicated: countHubHookEntries(configHooks.hooks?.[hook.event], subcommand, surface) > 1
      });
    }
  }

  // Native MCP registration (claude-code / codex / hermes)
  if (MCP_SURFACES.includes(surface)) {
    const mcp = canonical.mcp.find((m) => m.surface === surface);
    if (mcp) {
      const { path, diskHash } = readSurfaceMcp(homeDir, surface, options);
      const id = `${surface}:mcp`;
      diffs.push({
        id,
        surface,
        class: "mcp",
        label: "mcp:serai",
        path,
        canonicalHash: mcp.hash,
        diskHash,
        installedHash: recordFor(installed, surface, id),
        status: classifyArtifact(diskHash, mcp.hash, recordFor(installed, surface, id))
      });
    }
  }

  // Machine-local Hermes artifacts. The runtime contract normalizes paths and
  // actor ids to presence markers; the plugin tree hashes every installed file;
  // plugins.enabled is a distinct membership artifact so a removed entry heals
  // as missing without clobbering unrelated config.yaml state.
  if (RUNTIME_SURFACES.includes(surface)) {
    const addRuntime = (contentKey: string, id: string, label: string, path: string, diskHash: string | null): void => {
      const runtime = canonical.runtimes.find((entry) => entry.surface === surface && entry.contentKey === contentKey);
      if (!runtime) return;
      diffs.push({
        id,
        surface,
        class: "runtime",
        label: "runtime:serai",
        path,
        canonicalHash: runtime.hash,
        diskHash,
        installedHash: recordFor(installed, surface, id),
        status: classifyArtifact(diskHash, runtime.hash, recordFor(installed, surface, id))
      });
    };

    if (surface === "codex") {
      const configPath = join(homeDir, ".codex", "config.toml");
      const raw = readIfExists(configPath);
      const declaredSurface = raw === undefined
        ? undefined
        : parseMinimalToml(raw).tables.get("shell_environment_policy.set")?.values.get("SERAI_INVOKING_SURFACE");
      const runtime = canonical.runtimes.find((entry) =>
        entry.surface === "codex" && entry.contentKey === "runtime:codex:shell-surface"
      );
      if (runtime) {
        const id = "codex:runtime:shell-surface";
        const diskHash = declaredSurface === undefined ? null : sha256(declaredSurface);
        diffs.push({
          id,
          surface,
          class: "runtime",
          label: "runtime:shell-surface",
          path: configPath,
          canonicalHash: runtime.hash,
          diskHash,
          installedHash: recordFor(installed, surface, id),
          status: classifyArtifact(diskHash, runtime.hash, recordFor(installed, surface, id))
        });
      }
    }

    if (surface === "hermes") {
      const hermesHome = hermesHomeDir(homeDir, options);
      const contractPath = join(hermesHome, "serai.json");
      const normalized = normalizedHermesRuntime(readJsonLenient(contractPath), homeDir, options);
      addRuntime(
        "runtime:hermes:contract",
        `${surface}:runtime`,
        "runtime:serai",
        contractPath,
        normalized ? sha256(stableJson(normalized)) : null
      );

      const pluginPath = join(hermesHome, "plugins", HERMES_PLUGIN_NAME);
      const pluginFiles = snapshotHermesPluginDirectory(pluginPath);
      addRuntime(
        "runtime:hermes:plugin",
        `${surface}:runtime:plugin`,
        `runtime:plugin:${HERMES_PLUGIN_NAME}`,
        pluginPath,
        pluginFiles ? sha256(stableJson(pluginFiles)) : null
      );

      const nativeConfigPath = join(hermesHome, "config.yaml");
      const nativeConfig = readIfExists(nativeConfigPath);
      const managed = inspectHermesManagedConfig(nativeConfig ?? "");
      const managedSkills = inspectHermesManagedSkillsConfig(nativeConfig ?? "");
      addRuntime(
        "runtime:hermes:plugin-enabled",
        `${surface}:runtime:plugin-enabled`,
        `runtime:plugins.enabled:${HERMES_PLUGIN_NAME}`,
        nativeConfigPath,
        managed.pluginEnabled ? sha256(stableJson(true)) : null
      );
      addRuntime(
        "runtime:hermes:managed-skills-config",
        `${surface}:runtime:managed-skills-config`,
        "runtime:skills.managed",
        nativeConfigPath,
        sha256(stableJson({
          writeApproval: managedSkills.writeApproval,
          lifecycleGovernorRequired: managedSkills.lifecycleGovernorRequired,
          externalRoot: managedSkills.externalDirs.includes(hermesHubSkillsRoot(homeDir)) ? "canonical" : "missing"
        }))
      );
    }
  }

  // Memory block — track missing blocks too so explicit `hub update` can restore
  // a connected surface with one command.
  for (const target of surfaceMemoryFiles(homeDir, repoRoot, surface, options)) {
    const body = extractMemoryBody(target.path);
    const diskHash = body === null ? null : sha256(body);
    const id = `${surface}:memory:${target.label}`;
    // The global ~/.claude/CLAUDE.md target carries the conditional note, not the
    // connected router body, so its canonical hash must be computed from that body —
    // otherwise reconcile reads it as perpetual drift right after connect.
    const targetCanonicalHash = sha256(memoryBodyForTarget(target.label, canonical.memoryBody).trim());
    diffs.push({
      id,
      surface,
      class: "memory",
      label: `memory:${target.label}`,
      path: target.path,
      canonicalHash: targetCanonicalHash,
      diskHash,
      installedHash: recordFor(installed, surface, id),
      status: classifyArtifact(diskHash, targetCanonicalHash, recordFor(installed, surface, id))
    });
  }

  return diffs;
}

function readSurfaceHooks(homeDir: string, surface: OnboardSurface): { path: string; hooks: Record<string, unknown> | undefined } {
  if (surface === "claude-code") {
    const path = join(homeDir, ".claude", "settings.json");
    return { path, hooks: readJsonLenient(path)?.hooks as Record<string, unknown> | undefined };
  }
  const path = join(homeDir, ".codex", "hooks.json");
  return { path, hooks: readJsonLenient(path)?.hooks as Record<string, unknown> | undefined };
}

function readSurfaceMcp(homeDir: string, surface: OnboardSurface, options: FlowlyPathOptions = {}): { path: string; diskHash: string | null } {
  if (surface === "claude-code") {
    const path = join(homeDir, ".claude.json");
    const servers = readJsonLenient(path)?.mcpServers as Record<string, unknown> | undefined;
    const raw = servers?.serai;
    return { path, diskHash: raw === undefined ? null : mcpDiskHash(raw) };
  }
  if (surface === "hermes") {
    const path = join(hermesHomeDir(homeDir, options), "config.yaml");
    const raw = readIfExists(path);
    const entry = inspectHermesManagedConfig(raw ?? "").mcpEntry;
    return { path, diskHash: entry === undefined ? null : mcpDiskHash(entry) };
  }
  if (surface === "flowly") {
    const path = join(options.flowlyHome ?? flowlyHomeDir(homeDir), "config.json");
    const servers = readJsonLenient(path)?.mcpServers as Record<string, unknown> | undefined;
    const raw = servers?.serai;
    return { path, diskHash: raw === undefined ? null : mcpDiskHash(raw) };
  }
  const path = join(homeDir, ".codex", "config.toml");
  return { path, diskHash: readCodexMcpDiskHash(path) };
}

export interface SurfaceDriftSummary {
  surface: OnboardSurface;
  current: boolean;
  staleArtifacts: string[];
  /** Canonical entrypoints whose installed stamp is absent or no longer describes their content. */
  needsProvenance: string[];
  /** Other-layout entrypoints that still exist, whether removable or deliberately preserved. */
  legacyLayout: string[];
  missing: string[];
  locallyModified: string[];
  unmanaged: string[];
  /**
   * Same skill artifact carries different bytes across installed surfaces. Informational:
   * each copy is reconciled under its own status, so a fork never fails currency by itself.
   */
  crossSurfaceForks: CrossSurfaceFork[];
  /** Hooks with more than one hub-owned entry lingering — healable by collapsing on the next write. */
  duplicated: string[];
}

/**
 * Disk evidence that Serai hooks were installed for a surface: at least one hub-owned hook entry
 * is present in the client's hook config, whatever its state (current, stale, locally modified,
 * unmanaged or duplicated). A hook whose status is `missing` has no entry on disk and is no
 * evidence either way.
 *
 * `hub doctor` uses this next to the `~/.serai/harness.json` record to tell "never connected"
 * from "installed, but the record is gone": the record alone cannot, because `loadInstalled`
 * answers undefined for a deleted, empty, unparsable or wrong-schema file while the old hooks are
 * still loaded by the client.
 */
export function surfaceHasHooksOnDisk(diffs: readonly ArtifactDiff[]): boolean {
  return diffs.some((diff) => diff.class === "hook" && (diff.status !== "missing" || diff.duplicated === true));
}

/**
 * A surface counts as installed when either source says so: the install record names it, or its
 * hooks are on disk. Only a surface with neither is "never connected", which is the one case
 * where a missing hook is not a stale bundle and the fix is `hub connect`, not `hub update`.
 */
export function isSurfaceHarnessInstalled(input: { hasInstallRecord: boolean; hooksOnDisk: boolean }): boolean {
  return input.hasInstallRecord || input.hooksOnDisk;
}

/**
 * Roll a surface's diffs up into the booleans/arrays `hub doctor` reports. Cross-surface forks
 * are a property of the whole home, not of one surface, so the caller computes them once with
 * `collectCrossSurfaceSkillForks` and passes them in; this narrows them to copies on `surface`.
 */
export function summarizeDrift(
  surface: OnboardSurface,
  diffs: ArtifactDiff[],
  crossSurfaceForks: readonly CrossSurfaceFork[] = []
): SurfaceDriftSummary {
  const byStatus = (status: ArtifactStatus) => diffs.filter((d) => d.status === status).map((d) => d.label);
  const stale = byStatus("stale");
  const missing = byStatus("missing");
  const locallyModified = byStatus("locally-modified");
  const unmanaged = byStatus("unmanaged");
  const surfaceForks = crossSurfaceForks.filter((fork) => fork.copies.some((copy) => copy.surface === surface));
  // Independent of the three-hash status: the winning hook entry can hash up-to-date
  // while a redundant duplicate lingers beside it. Surface it as healable drift.
  const duplicated = diffs.filter((d) => d.duplicated === true).map((d) => d.label);
  const legacyLayout = diffs.flatMap((d) => d.legacyLayoutPath ? [d.legacyLayoutPath] : []);
  const needsProvenance = diffs.filter((d) => d.needsProvenance === true).map((d) => d.label);
  return {
    surface,
    // "current" gates on healable drift (stale/missing), unmanaged content drift, and
    // duplicate hook entries; locally-modified is the user's own choice and does not
    // fail currency.
    // A cross-surface fork is deliberately absent from this gate: it is informational, and
    // every copy that genuinely needs work already shows up under its own status above.
    current: stale.length === 0 && missing.length === 0 && unmanaged.length === 0 && duplicated.length === 0 && needsProvenance.length === 0 && legacyLayout.length === 0,
    staleArtifacts: stale,
    needsProvenance,
    legacyLayout,
    missing,
    locallyModified,
    unmanaged,
    crossSurfaceForks: surfaceForks,
    duplicated
  };
}

/**
 * Reconcile the `~/.serai/harness.json` records after a connect/update against
 * the live diffs — self-healing: any artifact whose disk now equals canonical is
 * stamped `installedHash = canonicalHash` (so a crash between writing files and
 * stamping self-corrects next run); other artifacts keep their prior record.
 */
export function reconcileRecords(
  installed: InstalledHarness | undefined,
  release: string,
  bundleVersion: string,
  hubUrl: string | undefined,
  installedAt: string,
  diffsBySurface: Record<string, ArtifactDiff[]>
): InstalledHarness {
  // A targeted update owns only the selected surfaces. Preserve every other
  // surface's provenance verbatim instead of silently turning the next update
  // on that surface into an unmanaged-adoption decision.
  const perSurface: InstalledHarness["perSurface"] = Object.fromEntries(
    Object.entries(installed?.perSurface ?? {}).map(([surface, records]) => [surface, { ...records }])
  );
  for (const [surface, diffs] of Object.entries(diffsBySurface)) {
    const prior = installed?.perSurface?.[surface] ?? {};
    const next: Record<string, { class: HarnessArtifactClass; installedHash: string; ownership: "hub" }> = {};
    for (const diff of diffs) {
      if (diff.diskHash !== null && diff.diskHash === diff.canonicalHash) {
        next[diff.id] = { class: diff.class, installedHash: diff.canonicalHash, ownership: "hub" };
      } else {
        const priorRecord = prior[diff.id];
        if (priorRecord) next[diff.id] = priorRecord;
      }
    }
    perSurface[surface] = next;
  }
  return {
    schemaVersion: 1,
    release,
    bundleVersion,
    hubUrl: hubUrl ?? installed?.hubUrl,
    installedAt,
    snoozedUntil: installed?.snoozedUntil,
    pendingRestart: installed?.pendingRestart,
    perSurface
  };
}
