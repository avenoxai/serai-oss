import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backupRunId, writeBackup } from "./harness-state.js";
import {
  HERMES_PLUGIN_NAME,
  backupHermesPluginDirectory,
  hermesHubSkillsRoot,
  removeHermesManagedConfig,
  type HermesManagedSkillsOwnership
} from "./connect-config.js";
import { assertBypassGrantSupported, grantCodebaseBypass } from "./bypass-marker.js";
import { hermesHomeDir, type HermesPathOptions } from "./skill-roots.js";

export const OFFERED_REPOS_FILE = "offered.json";
export const UNBOUND_REPO_SESSION_START_OFFER = "This directory isn't connected to Serai. Run `hub connect` to govern it (receipts, memory, approvals), or `hub connect --never` to keep Serai silent here.";

export function offeredReposPath(home: string): string {
  return join(home, ".serai", OFFERED_REPOS_FILE);
}

export function hasBeenOffered(root: string, home: string): boolean {
  return readOfferedRoots(home).includes(normalizeRoot(root));
}

/**
 * The one-time `hub connect` offer for an unbound repo. `record: false` (the read-only
 * SessionStart preview) renders the same verdict without consuming the offer, so the next real
 * SessionStart in that repo still makes it.
 */
export function sessionStartOfferForUnboundRepo(root: string, home: string, options: { record?: boolean } = {}): string | undefined {
  if (hasBeenOffered(root, home)) return undefined;
  if (options.record !== false) recordOffered(root, home);
  return UNBOUND_REPO_SESSION_START_OFFER;
}

export function recordOffered(root: string, home: string): void {
  const normalized = normalizeRoot(root);
  const existing = readOfferedRoots(home);
  if (existing.includes(normalized)) return;
  const path = offeredReposPath(home);
  mkdirSync(join(home, ".serai"), { recursive: true });
  writeFileSync(path, `${JSON.stringify([...existing, normalized], null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best effort: the offer file is UX state, never a command blocker.
  }
}

function readOfferedRoots(home: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(offeredReposPath(home), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const roots = parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => normalizeRoot(item));
    return [...new Set(roots)];
  } catch {
    return [];
  }
}

function normalizeRoot(root: string): string {
  return resolve(root);
}

export interface RepoBypassMarkerResult {
  path: string;
  action: "write" | "skip-unchanged" | "remove" | "skip-missing";
}

export interface ConnectRepoHygieneResult {
  root: string;
  bypassMarker: RepoBypassMarkerResult;
  offeredPath: string;
  bypassGrant?: { root: string; registryPath: string };
}

export function repoBypassMarkerPath(root: string): string {
  return join(resolve(root), ".serai-bypass");
}

export function writeRepoBypassMarker(root: string): RepoBypassMarkerResult {
  const path = repoBypassMarkerPath(root);
  const existed = existsSync(path);
  writeFileSync(path, "", { encoding: "utf8", mode: 0o644 });
  return { path, action: existed ? "skip-unchanged" : "write" };
}

export function clearRepoBypassMarker(root: string): RepoBypassMarkerResult {
  const path = repoBypassMarkerPath(root);
  if (!existsSync(path)) return { path, action: "skip-missing" };
  rmSync(path, { force: true });
  return { path, action: "remove" };
}

export function applyConnectNever(root: string, home: string, platform: NodeJS.Platform = process.platform): ConnectRepoHygieneResult {
  const normalizedRoot = resolve(root);
  // Refuse before the marker is written: a marker without a grant would only make every
  // later hook report an ignored .serai-bypass that this host can never authorize.
  assertBypassGrantSupported(platform);
  const bypassMarker = writeRepoBypassMarker(normalizedRoot);
  // `hub connect --never` is the owner's explicit opt-out, so it also records the
  // owner-only grant that the marker alone can no longer confer (REV-D F1).
  const bypassGrant = grantCodebaseBypass(normalizedRoot, home, platform);
  recordOffered(normalizedRoot, home);
  return { root: normalizedRoot, bypassMarker, bypassGrant, offeredPath: offeredReposPath(home) };
}

export function applyConnectSuccessHygiene(root: string, home: string): ConnectRepoHygieneResult {
  const normalizedRoot = resolve(root);
  const bypassMarker = clearRepoBypassMarker(normalizedRoot);
  recordOffered(normalizedRoot, home);
  return { root: normalizedRoot, bypassMarker, offeredPath: offeredReposPath(home) };
}

export interface PurgedGlobalHookFile {
  surface: "claude-code" | "codex" | "hermes";
  path: string;
  action: "write" | "remove" | "skip-missing" | "skip-unchanged" | "skip-invalid";
  reason: string;
  backupPath?: string;
}

export interface PurgeSeraiGlobalHookOptions extends HermesPathOptions {
  /** Test/diagnostic seam used to prove rollback after each Hermes mutation. */
  onHermesMutation?: (step: string) => void;
}

export function purgeSeraiGlobalHookRegistrations(home: string, options: PurgeSeraiGlobalHookOptions = {}): PurgedGlobalHookFile[] {
  const runId = backupRunId(Date.now(), randomUUID().slice(0, 8));
  return [
    purgeHookJsonFile({ home, runId, surface: "claude-code", path: join(home, ".claude", "settings.json"), label: "settings.json" }),
    purgeHookJsonFile({ home, runId, surface: "codex", path: join(home, ".codex", "hooks.json"), label: "hooks.json" }),
    ...purgeHermesManagedArtifacts({ home, runId, onMutation: options.onHermesMutation, hermesHome: options.hermesHome })
  ];
}

function purgeHookJsonFile(input: {
  home: string;
  runId: string;
  surface: "claude-code" | "codex";
  path: string;
  label: string;
}): PurgedGlobalHookFile {
  if (!existsSync(input.path)) {
    return { surface: input.surface, path: input.path, action: "skip-missing", reason: "file not present" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(input.path, "utf8")) as unknown;
  } catch {
    return { surface: input.surface, path: input.path, action: "skip-invalid", reason: "invalid JSON; left untouched" };
  }
  if (!isRecord(parsed)) {
    return { surface: input.surface, path: input.path, action: "skip-invalid", reason: "JSON root is not an object; left untouched" };
  }
  const stripped = stripSeraiHookEntries(parsed);
  if (!stripped.changed) {
    return { surface: input.surface, path: input.path, action: "skip-unchanged", reason: "no Serai hook entries found" };
  }
  const backupPath = writeBackup(input.home, input.runId, input.surface, input.label, readFileSync(input.path, "utf8"));
  writeFileSync(input.path, JSON.stringify(stripped.next, null, 2) + "\n", "utf8");
  return { surface: input.surface, path: input.path, action: "write", reason: "removed Serai hook entries", backupPath };
}

function purgeHermesManagedArtifacts(input: { home: string; runId: string; onMutation?: (step: string) => void } & HermesPathOptions): PurgedGlobalHookFile[] {
  const results: PurgedGlobalHookFile[] = [];
  const hermesHome = hermesHomeDir(input.home, input);
  const pluginPath = join(hermesHome, "plugins", HERMES_PLUGIN_NAME);
  const nativeConfigPath = join(hermesHome, "config.yaml");
  const contractPath = join(hermesHome, "serai.json");
  let managedSkills: HermesManagedSkillsOwnership | undefined;
  let materializedSkillsBackupPath: string | undefined;
  let nativeConfigBefore: string | undefined;
  let nativeConfigAfter: string | undefined;

  if (existsSync(contractPath)) {
    try {
      const contract = JSON.parse(readFileSync(contractPath, "utf8")) as Record<string, unknown>;
      const candidate = contract.managedSkills;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        const record = candidate as Record<string, unknown>;
        const previous = record.previousWriteApproval;
        const previousGovernorRequired = record.previousLifecycleGovernorRequired;
        const externalRoot = record.externalRoot;
        const preexisting = record.externalRootPreexisting;
        if (
          (previous === null || typeof previous === "boolean") &&
          (previousGovernorRequired === undefined || previousGovernorRequired === null || typeof previousGovernorRequired === "boolean") &&
          externalRoot === hermesHubSkillsRoot(input.home) &&
          typeof preexisting === "boolean"
        ) {
          managedSkills = {
            previousWriteApproval: previous as boolean | null,
            previousLifecycleGovernorRequired: previousGovernorRequired === undefined
              ? null
              : previousGovernorRequired as boolean | null,
            externalRoot,
            externalRootPreexisting: preexisting
          };
        }
      }
    } catch {
      // A corrupt or legacy contract cannot prove directory ownership. Purge
      // the independent plugin/MCP entries but leave all skill config/data.
    }
  }

  // Preflight the only fallible structural rewrite before touching any Hermes artifact.
  // Unsupported YAML must leave the plugin, config, and runtime contract as one intact unit.
  if (existsSync(nativeConfigPath)) {
    nativeConfigBefore = readFileSync(nativeConfigPath, "utf8");
    try {
      nativeConfigAfter = removeHermesManagedConfig(nativeConfigBefore, managedSkills);
    } catch {
      const reason = "unsupported or invalid YAML; left all Hermes artifacts completely untouched";
      const paths = [pluginPath, nativeConfigPath, contractPath];
      if (managedSkills && !managedSkills.externalRootPreexisting) paths.push(managedSkills.externalRoot);
      return paths.map((path) => ({
        surface: "hermes" as const,
        path,
        action: "skip-invalid" as const,
        reason
      }));
    }
  }

  // Stage this backup before mutating config/plugin/contract. A replaced
  // symlink or failed copy leaves the Hermes ownership unit untouched.
  if (managedSkills && !managedSkills.externalRootPreexisting && existsSync(managedSkills.externalRoot)) {
    const stat = lstatSync(managedSkills.externalRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      const reason = "managed Hermes skill root was replaced by a symlink or non-directory; left all Hermes artifacts completely untouched";
      return [pluginPath, nativeConfigPath, contractPath, managedSkills.externalRoot].map((path) => ({
        surface: "hermes" as const,
        path,
        action: "skip-invalid" as const,
        reason
      }));
    }
    const marker = writeBackup(
      input.home,
      input.runId,
      "hermes",
      "materialized_hub_skills.manifest.json",
      `${JSON.stringify({ source: managedSkills.externalRoot }, null, 2)}\n`
    );
    materializedSkillsBackupPath = join(dirname(marker), "materialized_hub_skills");
    rmSync(materializedSkillsBackupPath, { recursive: true, force: true });
    cpSync(managedSkills.externalRoot, materializedSkillsBackupPath, { recursive: true, preserveTimestamps: true });
  }

  const pluginExists = existsSync(pluginPath);
  const contractExists = existsSync(contractPath);
  const ownedExternalRoot = managedSkills && !managedSkills.externalRootPreexisting && existsSync(managedSkills.externalRoot)
    ? managedSkills.externalRoot
    : undefined;
  const configChanges = nativeConfigBefore !== undefined && nativeConfigAfter !== nativeConfigBefore;
  const pluginBackupPath = pluginExists
    ? backupHermesPluginDirectory(input.home, pluginPath, input.runId)
    : undefined;
  const configBackupPath = configChanges
    ? writeBackup(input.home, input.runId, "hermes", "config.yaml", nativeConfigBefore!)
    : undefined;
  const contractBackupPath = contractExists
    ? writeBackup(input.home, input.runId, "hermes", "serai.json", readFileSync(contractPath, "utf8"))
    : undefined;

  const transactionRoot = join(hermesHome, `.serai-purge-${randomUUID()}`);
  const stagedPlugin = join(transactionRoot, "plugin");
  const stagedConfig = join(transactionRoot, "config.yaml");
  const stagedContract = join(transactionRoot, "serai.json");
  const stagedExternalRoot = join(transactionRoot, "materialized-hub-skills");
  const replacementConfig = join(transactionRoot, "config.replacement.yaml");
  const hasMutations = pluginExists || contractExists || Boolean(ownedExternalRoot) || configChanges;

  if (hasMutations) {
    mkdirSync(transactionRoot, { recursive: false, mode: 0o700 });
    let configStaged = false;
    let configReplacementInstalled = false;
    const rollback = (): void => {
      rmSync(replacementConfig, { force: true });
      if (configStaged) {
        if (configReplacementInstalled) rmSync(nativeConfigPath, { force: true });
        if (existsSync(stagedConfig)) renameSync(stagedConfig, nativeConfigPath);
      }
      if (ownedExternalRoot && existsSync(stagedExternalRoot) && !existsSync(ownedExternalRoot)) {
        mkdirSync(dirname(ownedExternalRoot), { recursive: true });
        renameSync(stagedExternalRoot, ownedExternalRoot);
      }
      if (contractExists && existsSync(stagedContract) && !existsSync(contractPath)) renameSync(stagedContract, contractPath);
      if (pluginExists && existsSync(stagedPlugin) && !existsSync(pluginPath)) {
        mkdirSync(dirname(pluginPath), { recursive: true });
        renameSync(stagedPlugin, pluginPath);
      }
      rmSync(transactionRoot, { recursive: true, force: true });
    };

    try {
      if (pluginExists) {
        renameSync(pluginPath, stagedPlugin);
        input.onMutation?.("plugin-staged");
      }
      if (contractExists) {
        renameSync(contractPath, stagedContract);
        input.onMutation?.("contract-staged");
      }
      if (ownedExternalRoot) {
        renameSync(ownedExternalRoot, stagedExternalRoot);
        input.onMutation?.("external-root-staged");
      }
      if (configChanges) {
        renameSync(nativeConfigPath, stagedConfig);
        configStaged = true;
        input.onMutation?.("config-staged");
        if (nativeConfigAfter!.trim()) {
          writeFileSync(replacementConfig, nativeConfigAfter!, "utf8");
          renameSync(replacementConfig, nativeConfigPath);
          configReplacementInstalled = true;
        }
        input.onMutation?.("config-replaced");
      }
    } catch (error) {
      rollback();
      throw error;
    }
    rmSync(transactionRoot, { recursive: true, force: true });
  }

  results.push(pluginExists
    ? { surface: "hermes", path: pluginPath, action: "remove", reason: "removed managed Hermes plugin", backupPath: pluginBackupPath }
    : { surface: "hermes", path: pluginPath, action: "skip-missing", reason: "managed plugin directory not present" });

  if (nativeConfigBefore === undefined) {
    results.push({ surface: "hermes", path: nativeConfigPath, action: "skip-missing", reason: "file not present" });
  } else if (!configChanges) {
    results.push({ surface: "hermes", path: nativeConfigPath, action: "skip-unchanged", reason: "no managed Hermes plugin or MCP entries found" });
  } else if (nativeConfigAfter!.trim()) {
    results.push({ surface: "hermes", path: nativeConfigPath, action: "write", reason: "disabled the managed Hermes plugin and removed its MCP entry", backupPath: configBackupPath });
  } else {
    results.push({ surface: "hermes", path: nativeConfigPath, action: "remove", reason: "removed the Serai-created Hermes config after deleting its managed entries", backupPath: configBackupPath });
  }

  results.push(contractExists
    ? { surface: "hermes", path: contractPath, action: "remove", reason: "removed Hermes Serai hook contract", backupPath: contractBackupPath }
    : { surface: "hermes", path: contractPath, action: "skip-missing", reason: "file not present" });

  if (ownedExternalRoot) {
    results.push({
      surface: "hermes",
      path: ownedExternalRoot,
      action: "remove",
      reason: "removed Hub-owned Hermes global skill materializations",
      backupPath: materializedSkillsBackupPath
    });
  }
  return results;
}

function stripSeraiHookEntries(settings: Record<string, unknown>): { next: Record<string, unknown>; changed: boolean } {
  const hooks = isRecord(settings.hooks) ? settings.hooks : undefined;
  if (!hooks) return { next: settings, changed: false };
  let changed = false;
  const nextHooks: Record<string, unknown> = {};
  for (const [eventName, entries] of Object.entries(hooks)) {
    if (Array.isArray(entries)) {
      const filtered = entries.filter((entry) => !isSeraiHookEntry(entry));
      if (filtered.length !== entries.length) changed = true;
      if (filtered.length > 0) nextHooks[eventName] = filtered;
      continue;
    }
    if (isSeraiHookEntry(entries)) {
      changed = true;
      continue;
    }
    nextHooks[eventName] = entries;
  }
  if (!changed) return { next: settings, changed: false };
  return { next: { ...settings, hooks: nextHooks }, changed: true };
}

function isSeraiHookEntry(entry: unknown): boolean {
  const text = JSON.stringify(entry) ?? "";
  if (!text.includes("--surface")) return false;
  return [
    "session-start --surface",
    "hook-prompt --surface",
    "hook-pretool --surface",
    "hook-permission-request --surface",
    "hook-posttool --surface",
    "hook-stop --surface",
    "hook-precompact --surface",
    "hook-postcompact --surface",
    "hook-subagent-start --surface",
    "hook-subagent-stop --surface"
  ].some((needle) => text.includes(needle));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
