import { hermesHomeDir, type FlowlyPathOptions, type HermesPathOptions } from "./skill-roots.js";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

import {
  ALL_SKILLS,
  nestedSubSkills,
  ROUTER_SKILL,
  skillInstallRelativeDir,
  type ToolCallReceipt
} from "@serai/core";

import { codexHookTrustFromTables } from "./codex-hook-trust.js";
import { harnessUpdateCommand } from "./connect-state.js";
import {
  defaultRepoRoot,
  flowlyHomeDir,
  readSkillLayout,
  skillInstallDir,
  skillsRootForSurface,
  type OnboardSurface
} from "./onboard.js";
import { canonicalSkillRoots, hostSkillRoots, listProjectedSlugs, probeSkillProjection } from "./skill-projection.js";
import { resolveHubInvocationParts, type ResolverEnv } from "./hub-invocation.js";
import { agentConfigDirMode, agentConfigMode, agentConfigPath, findProjectConfigPath, listAgentConfigs, readAgentConfig } from "./agent-config.js";
import { HERMES_SOUL_FILE, hermesLegacySoulPath, isProjectMemoryTarget, SERAI_BLOCK_START, surfaceMemoryFiles } from "./memory-blocks.js";
import {
  HERMES_PLUGIN_NAME,
  HERMES_PLUGIN_SOURCE_REL,
  inspectHermesManagedConfig,
  readHermesRuntimeAttestationKey,
  snapshotHermesPluginDirectory
} from "./connect-config.js";
import { findRecentHermesHookReceipt, HERMES_RUNTIME_OBSERVATION_WINDOW_MS } from "./doctor-probe.js";
import { renderSkillEscalationAge } from "./harness-hook.js";
import {
  commandHasHookPrefix as grammarCommandHasHookPrefix,
  isNodeLikeRuntime,
  isSeraiHookLauncher,
  isSeraiHookScript,
  splitShellWords
} from "./hook-command-grammar.js";
import {
  formatHermesHostCapabilityFailure,
  inspectHermesHostCapabilities,
  type HermesHostCapabilityReport
} from "./hermes-host-capabilities.js";

/**
 * Self-wiring + wiring inspection for the Serai agent harness.
 *
 * `hub connect` already copies the bootstrap skill and merges hooks/config for
 * Codex, Claude Code, and Hermes. The two gaps this module closes:
 *
 *  1. Claude Code's SessionStart hook points at an MCP server named "serai",
 *     but nothing ever registers that server. `ensureClaudeMcpServer` writes it
 *     into ~/.claude.json so the hook actually resolves.
 *  2. There was no way to ask "is this surface already wired?" — the codebase
 *     literally pointed at a `hub doctor` command that did not exist yet.
 *     `inspectWiring` is that command's brain: a read-only check the agent runs
 *     at session start to decide whether it must self-wire and ask for a restart.
 *
 * The inspector deliberately mirrors what the installer writes. Freshly connected
 * files satisfy `contractInstalled`; Hermes reaches `wired: true` only after a real
 * native-plugin hook receipt satisfies `runtimeObserved`. Tests pin both facets so
 * the check and writer cannot silently drift.
 */

export const SERAI_MCP_SERVER_NAME = "serai";
const EXPECTED_INSTALLED_SKILLS = ALL_SKILLS.filter((skillName) => skillName !== ROUTER_SKILL);

export interface SeraiMcpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * The MCP server entry registered for Claude Code / Codex. The server ships
 * inside the CLI (`hub mcp serve`), so the registration reuses the exact
 * invocation resolution the hooks use: `hub` on $PATH, else this checkout's
 * absolute `tsx <src>` / `node <dist>` entry. The old shape — `pnpm --filter
 * @serai/mcp-server dev` — only launched when the client's cwd happened to be
 * inside this monorepo; this one survives any cwd and any machine the CLI
 * itself runs on. Changing the entry changes the canonical artifact hash
 * (harness-manifest hashes this function's output), so already-wired machines
 * read as stale and self-heal: codex on SessionStart, claude-code via
 * `hub update`.
 */
export function seraiMcpServerEntry(input?: ResolverEnv, surface?: OnboardSurface): SeraiMcpServerEntry {
  const parts = resolveHubInvocationParts(input);
  const entry: SeraiMcpServerEntry = { command: parts.command, args: [...parts.args, "mcp", "serve"] };
  if (surface) entry.env = { SERAI_MCP_SURFACE: surface };
  return entry;
}

export interface ConfigWriteResult {
  surface: OnboardSurface;
  path: string;
  action: "write" | "skip-unchanged";
  reason: string;
}

function readTextIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read a JSON object, tolerating a missing file. Unlike the installer's strict
 * parser, malformed JSON is reported by returning `undefined` so the read-only
 * inspector degrades to "not wired" instead of throwing on a user's broken config.
 */
function readJsonObjectLenient(path: string): Record<string, unknown> | undefined {
  const raw = readTextIfExists(path);
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface MinimalTomlTable {
  values: Map<string, string>;
}

export interface MinimalTomlConfig {
  valid: boolean;
  root: MinimalTomlTable;
  tables: Map<string, MinimalTomlTable>;
}

function stripTomlComment(line: string): string {
  let quote: "\"" | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if ((char === "\"" || char === "'") && line[index - 1] !== "\\") {
      quote = quote === char ? undefined : quote ?? char;
      continue;
    }
    if (char === "#" && !quote) return line.slice(0, index);
  }
  return line;
}

function unquoteTomlValue(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseMinimalToml(raw: string): MinimalTomlConfig {
  const root: MinimalTomlTable = { values: new Map() };
  const tables = new Map<string, MinimalTomlTable>();
  let current = root;
  let valid = true;

  for (const line of raw.split(/\r?\n/g)) {
    const trimmed = stripTomlComment(line).trim();
    if (!trimmed) continue;

    const sectionMatch = trimmed.match(/^\[([^\[\]]+)\]$/);
    if (sectionMatch) {
      const name = sectionMatch[1] ?? "";
      if (tables.has(name)) valid = false;
      current = tables.get(name) ?? { values: new Map() };
      tables.set(name, current);
      continue;
    }

    const arraySectionMatch = trimmed.match(/^\[\[([A-Za-z0-9_.-]+)\]\]$/);
    if (arraySectionMatch) {
      const name = arraySectionMatch[1] ?? "";
      current = { values: new Map() };
      tables.set(name, current);
      continue;
    }

    const keyMatch = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!keyMatch) {
      valid = false;
      continue;
    }
    const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3] ?? "";
    if (current.values.has(key)) valid = false;
    current.values.set(key, unquoteTomlValue(keyMatch[4] ?? ""));
  }

  return { valid, root, tables };
}

function tomlBool(table: MinimalTomlTable | undefined, key: string): boolean {
  return table?.values.get(key)?.trim().toLowerCase() === "true";
}

function tomlValue(table: MinimalTomlTable | undefined, key: string): string | undefined {
  return table?.values.get(key);
}

function tomlStringArray(table: MinimalTomlTable | undefined, key: string): string[] | undefined {
  const value = tomlValue(table, key);
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
  } catch {
    // The installer writes JSON-compatible arrays; non-JSON TOML here is stale.
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const commandHasHookPrefix = (command: string, needle: string): boolean =>
  grammarCommandHasHookPrefix(command, splitShellWords(needle.trim()));

function commandPathFailure(token: string | undefined, rawPath = process.env.PATH, options: InspectWiringOptions = {}, requireExecutable = true): string | undefined {
  if (options.allowTransientPaths === true) return undefined;
  if (!token) return undefined;
  if (isAbsolute(token) || token.includes("/") || token.includes("\\")) {
    return (requireExecutable ? isExecutableFile(token) : existsSync(token)) ? undefined : token;
  }
  return commandResolvable(token, rawPath) ? undefined : token;
}

function hookCommandPathFailures(
  config: Record<string, unknown> | undefined,
  eventName: string,
  needle: string,
  options: InspectWiringOptions = {}
): string[] {
  const hooksRoot = asRecord(config?.hooks);
  const entries = hooksRoot?.[eventName];
  if (!Array.isArray(entries)) return [];
  const failures: string[] = [];
  const needleTokens = splitShellWords(needle.trim());
  for (const entry of entries) {
    const hookList = asRecord(entry)?.hooks;
    if (!Array.isArray(hookList)) continue;
    for (const hook of hookList) {
      const record = asRecord(hook);
      if (record?.type !== "command" || typeof record.command !== "string") continue;
      const tokens = splitShellWords(record.command.trim());
      const maxStart = tokens.length - needleTokens.length;
      for (let start = 0; start <= maxStart; start += 1) {
        if (!needleTokens.every((token, offset) => tokens[start + offset] === token)) continue;
        if (start === 1 && isSeraiHookLauncher(tokens[0])) {
          const dead = commandPathFailure(tokens[0], process.env.PATH, options);
          if (dead) failures.push(dead);
        } else if (start === 2 && isNodeLikeRuntime(tokens[0]) && isSeraiHookScript(tokens[1])) {
          const deadRuntime = commandPathFailure(tokens[0], process.env.PATH, options);
          const deadScript = commandPathFailure(tokens[1], process.env.PATH, options, false);
          if (deadRuntime) failures.push(deadRuntime);
          if (deadScript) failures.push(deadScript);
        }
        break;
      }
    }
  }
  return [...new Set(failures)];
}

function anyHookCommandPathFailures(
  configs: Array<Record<string, unknown> | undefined>,
  eventName: string,
  needle: string,
  options: InspectWiringOptions = {}
): string[] {
  return [...new Set(configs.flatMap((config) => hookCommandPathFailures(config, eventName, needle, options)))];
}

function stringArraysEqual(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return Boolean(left) && left?.length === right.length && left.every((value, index) => value === right[index]);
}

function claudeMcpEntryMatchesCanonical(entry: unknown, expected: SeraiMcpServerEntry): boolean {
  const record = asRecord(entry);
  if (!record) return false;
  const expectedKeys = expected.env ? ["args", "command", "env"] : ["args", "command"];
  const keys = Object.keys(record).sort();
  const env = asRecord(record.env);
  const envMatches = expected.env
    ? Boolean(env) && Object.entries(expected.env).every(([key, value]) => env?.[key] === value)
    : record.env === undefined;
  return keys.length === expectedKeys.length
    && expectedKeys.every((key, index) => keys[index] === key)
    && record.command === expected.command
    && Array.isArray(record.args)
    && record.args.every((arg) => typeof arg === "string")
    && stringArraysEqual(record.args, expected.args)
    && envMatches;
}

function codexMcpEntryMatchesCanonical(table: MinimalTomlTable | undefined, expected: SeraiMcpServerEntry): boolean {
  if (!table) return false;
  const keys = Array.from(table.values.keys()).sort();
  return keys.length === 2
    && keys[0] === "args"
    && keys[1] === "command"
    && tomlValue(table, "command") === expected.command
    && stringArraysEqual(tomlStringArray(table, "args"), expected.args);
}

function tomlValueIsFalse(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "false";
}

function codexHookTrustDisabled(config: MinimalTomlConfig): boolean {
  for (const [tableName, table] of config.tables) {
    const normalizedTable = tableName.toLowerCase();
    if (!normalizedTable.includes("hook") || !normalizedTable.includes("trust")) continue;
    for (const [key, value] of table.values) {
      const normalizedKey = key.toLowerCase();
      if (
        tomlValueIsFalse(value)
        && (normalizedKey.includes("trust")
          || normalizedKey.includes("enabled")
          || normalizedKey.includes("allow")
          || normalizedKey.includes("active"))
      ) return true;
    }
  }
  return false;
}

function formatMcpEntry(entry: SeraiMcpServerEntry): string {
  const env = entry.env ? ` env=${JSON.stringify(entry.env)}` : "";
  return `${entry.command} ${entry.args.join(" ")}${env}`.trim();
}

/** A key read from a user's config, safe to print: quoted, escaped and bounded. */
function printableConfigKey(key: string): string {
  return JSON.stringify(key.length > 40 ? `${key.slice(0, 40)}...` : key);
}

/**
 * What separates an installed entry from the canonical one, for the failing inspector check. It
 * names fields and keys only, never a value: the entry is the user's own config, and its command,
 * args, env and extra keys (`headers`, `url`, ...) can carry a credential that must not reach a
 * terminal or a pasted doctor report. The inspector must not throw while describing it either.
 */
function describeMcpEntryDrift(entry: unknown, expected: SeraiMcpServerEntry): string {
  const record = asRecord(entry);
  if (!record) return entry === undefined ? "no entry is registered" : "the entry is not a JSON object";
  const drift: string[] = [];
  if (record.command !== expected.command) drift.push("command differs");
  const argsMatch = Array.isArray(record.args)
    && record.args.every((arg) => typeof arg === "string")
    && stringArraysEqual(record.args as string[], expected.args);
  if (!argsMatch) drift.push("args differ");
  const env = asRecord(record.env);
  if (expected.env) {
    const unstamped = Object.entries(expected.env).filter(([key, value]) => env?.[key] !== value).map(([key]) => key);
    if (unstamped.length > 0) drift.push(`env lacks the canonical ${unstamped.join(", ")}`);
  } else if (record.env !== undefined) {
    drift.push("env is set");
  }
  const extraKeys = Object.keys(record).filter((key) => key !== "command" && key !== "args" && key !== "env").sort();
  if (extraKeys.length > 0) {
    const shown = extraKeys.slice(0, 8).map(printableConfigKey).join(", ");
    drift.push(`extra keys ${shown}${extraKeys.length > 8 ? ` and ${extraKeys.length - 8} more` : ""}`);
  }
  return drift.length > 0 ? drift.join("; ") : "the entry shape differs";
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandResolvable(command: unknown, rawPath = process.env.PATH): boolean {
  if (typeof command !== "string" || command.length === 0) return false;
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return isExecutableFile(command);
  }
  for (const entry of (rawPath ?? "").split(delimiter)) {
    if (!entry) continue;
    if (isExecutableFile(join(entry, command))) return true;
  }
  return false;
}

/**
 * Wiring checks that mean "installed but the host will not run it" — a TRUST gap, not a wiring gap.
 * They are excluded from `wiringComplete` and routed to the `trust-hooks` connect state, because
 * their remediation is the operator's `/hooks` gesture inside Codex; `hub update` cannot fix them
 * and re-running it just loops the operator. Every consumer of `report.missing` that special-cases
 * trust must test against this set rather than a single literal name.
 */
export const HOOK_TRUST_CHECK_NAMES: ReadonlySet<string> = new Set(["hooks_untrusted", "hooks_wired_untrusted"]);

/**
 * The subset of the above that is a WARNING only and never enters `missing`, so it cannot flip
 * `wired`. Narrower than HOOK_TRUST_CHECK_NAMES on purpose: the legacy `hooks_untrusted` check also
 * gates `approval_policy = "on-request"` and `[features] hooks = true`, which ARE genuine wiring
 * defects and must keep unwiring the surface. Only the per-event trust reading is advisory.
 */
const HOOK_TRUST_WARNING_ONLY_NAMES: ReadonlySet<string> = new Set(["hooks_wired_untrusted"]);

/**
 * Checks that are REPORTED but never unwire a surface, because no Serai verb can clear them.
 *
 * `runtime-observed` is the pre-existing honesty facet (a connected surface whose runtime has
 * simply not run yet is wired, not broken). `skill-projections` joins it: a broken or foreign
 * symlink under a skills root is not something `hub update` can repair — `resolveSkillWriteTarget`
 * refuses an unresolvable link, and reconcile produces no diff at all for a slug Serai does not
 * ship — so flipping `wired:false` would hand the operator a fix command that cannot work,
 * the exact loop W0-1's "never recommend a verb that cannot work" rule forbids.
 */
const WARNING_ONLY_CHECK_NAMES: ReadonlySet<string> = new Set(["runtime-observed", "skill-projections"]);

/**
 * The Codex hook events whose per-event trust state the doctor checks. Codex records trust per
 * file + event + index, so an event declared in hooks.json but absent from [hooks.state] is
 * installed and inert. Every event Serai wires belongs here.
 */
const CODEX_TRUST_CHECKED_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "Stop",
  "SessionEnd",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop"
] as const;

/**
 * Whether hooks.json declares ANY command hook for the event. Deliberately weaker than
 * `hookCommandMatches`: the trust question is "does Codex know about a hook here that it refuses to
 * run", which does not depend on the command matching Serai's expected string.
 */
function hookCommandDeclared(config: Record<string, unknown> | undefined, eventName: string): boolean {
  const hooksRoot = asRecord(config?.hooks);
  const entries = hooksRoot?.[eventName];
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    const hookList = asRecord(entry)?.hooks;
    if (Array.isArray(hookList) && hookList.some((hook) => asRecord(hook)?.type === "command")) return true;
  }
  return false;
}

function hookCommandMatches(config: Record<string, unknown> | undefined, eventName: string, needle: string): boolean {
  const hooksRoot = asRecord(config?.hooks);
  const entries = hooksRoot?.[eventName];
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    const hookList = asRecord(entry)?.hooks;
    if (!Array.isArray(hookList)) continue;
    for (const hook of hookList) {
      const record = asRecord(hook);
      if (record?.type === "command" && typeof record.command === "string" && commandHasHookPrefix(record.command, needle)) {
        return true;
      }
    }
  }
  return false;
}

function anyHookCommandMatches(configs: Array<Record<string, unknown> | undefined>, eventName: string, needle: string): boolean {
  return configs.some((config) => hookCommandMatches(config, eventName, needle));
}

/**
 * Register the Serai MCP server in ~/.claude.json under user scope. Idempotent:
 * if an entry named "serai" already exists it is left untouched by default (we
 * never clobber a user's customized command/args during connect). Explicit
 * harness repair may pass force=true to refresh Serai's own stale entry to the
 * current canonical command. Other registered servers are preserved.
 */
export function ensureClaudeMcpServer(homeDir: string, options: { force?: boolean } = {}): ConfigWriteResult {
  const path = join(homeDir, ".claude.json");
  const existingRaw = readTextIfExists(path);
  let root: Record<string, unknown> = {};
  if (existingRaw?.trim()) {
    const parsed = readJsonObjectLenient(path);
    if (!parsed) {
      throw new Error(`Expected JSON object in ${path}; refusing to overwrite a file we cannot parse.`);
    }
    root = parsed;
  }

  const servers = { ...((root.mcpServers as Record<string, unknown> | undefined) ?? {}) };
  const nextEntry = seraiMcpServerEntry(undefined, "claude-code");
  const existing = servers[SERAI_MCP_SERVER_NAME];
  if (existing && !options.force) {
    if (claudeMcpEntryMatchesCanonical(existing, nextEntry)) {
      return {
        surface: "claude-code",
        path,
        action: "skip-unchanged",
        reason: "serai MCP server already current"
      };
    }
    // Non-destructive self-heal of the surface disambiguator. An entry whose command/args
    // already match canonical but is MISSING (or has a stale) SERAI_MCP_SURFACE env predates
    // the env stamp — and a machine with multiple ~/.serai/agent.<surface>.json tokens then
    // cannot bootstrap the MCP server ("Multiple cached Serai agent tokens found"). Stamp just
    // the env WITHOUT a --force, since we are not touching command/args. A genuinely customized
    // entry (different command/args) is still left untouched until an explicit --force owns the repair.
    const record = asRecord(existing);
    const commandArgsCanonical = Boolean(record)
      && record!.command === nextEntry.command
      && Array.isArray(record!.args)
      && (record!.args as unknown[]).every((arg) => typeof arg === "string")
      && stringArraysEqual(record!.args as string[], nextEntry.args);
    if (commandArgsCanonical && nextEntry.env) {
      const existingEnv = { ...(asRecord(record!.env) ?? {}) };
      // Nothing to stamp. The self-heal exists for entries that PREDATE the env stamp, so once the
      // stamp is there this branch had nothing to do -- but it still rewrote byte-identical content
      // and reported `write` with a "stamped ..." reason on every single connect, forever. An
      // operator reading that has no way to tell a real repair from a no-op.
      if (Object.entries(nextEntry.env).every(([key, value]) => existingEnv[key] === value)) {
        return {
          surface: "claude-code",
          path,
          action: "skip-unchanged",
          // Not "already current": an entry that reaches here has canonical command/args and the
          // stamp but is not the canonical entry (it carries other keys), and the inspector still
          // reports it. Nothing is written and nothing about it is vouched for.
          reason: "serai MCP server already carries the surface stamp; left as is, with keys the canonical entry does not have (harness repair refreshes it)"
        };
      }
      const mergedEnv = { ...existingEnv, ...nextEntry.env };
      servers[SERAI_MCP_SERVER_NAME] = { ...record!, env: mergedEnv };
      const stampedContent = `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, stampedContent, "utf8");
      return {
        surface: "claude-code",
        path,
        action: "write",
        reason: "stamped SERAI_MCP_SURFACE on the existing serai MCP server (preserved command/args)"
      };
    }
    return {
      surface: "claude-code",
      path,
      action: "skip-unchanged",
      reason: "serai MCP server already registered (custom command/args; pass --force to refresh)"
    };
  }

  servers[SERAI_MCP_SERVER_NAME] = nextEntry;
  const content = `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  return {
    surface: "claude-code",
    path,
    action: "write",
    reason: options.force ? "refreshed serai MCP server (user scope)" : "registered serai MCP server (user scope)"
  };
}

/**
 * Register Serai in Flowly's native MCP map without touching any other Flowly
 * settings or server entries. The path follows Flowly's sticky active profile.
 */
export function ensureFlowlyMcpServer(homeDir: string, options: { force?: boolean } & FlowlyPathOptions = {}): ConfigWriteResult {
  const path = join(options.flowlyHome ?? flowlyHomeDir(homeDir), "config.json");
  const existingRaw = readTextIfExists(path);
  let root: Record<string, unknown> = {};
  if (existingRaw?.trim()) {
    const parsed = readJsonObjectLenient(path);
    if (!parsed) {
      throw new Error(`Expected JSON object in ${path}; refusing to overwrite a file we cannot parse.`);
    }
    root = parsed;
  }

  const servers = { ...(asRecord(root.mcpServers) ?? {}) };
  const nextEntry = seraiMcpServerEntry(undefined, "flowly");
  const existing = servers[SERAI_MCP_SERVER_NAME];
  if (existing && !options.force) {
    if (claudeMcpEntryMatchesCanonical(existing, nextEntry)) {
      return {
        surface: "flowly",
        path,
        action: "skip-unchanged",
        reason: "serai MCP server already current"
      };
    }
    const record = asRecord(existing);
    const validStdioEntry = Boolean(record)
      && typeof record!.command === "string"
      && Array.isArray(record!.args)
      && (record!.args as unknown[]).every((arg) => typeof arg === "string");
    if (validStdioEntry && nextEntry.env) {
      const existingEnv = asRecord(record!.env) ?? {};
      const surfaceAlreadyStamped = Object.entries(nextEntry.env).every(([key, value]) => existingEnv[key] === value);
      if (surfaceAlreadyStamped) {
        return {
          surface: "flowly",
          path,
          action: "skip-unchanged",
          reason: "retained the custom Flowly serai MCP command/args with the current surface stamp"
        };
      }
      servers[SERAI_MCP_SERVER_NAME] = {
        ...record!,
        env: { ...existingEnv, ...nextEntry.env }
      };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`, "utf8");
      return {
        surface: "flowly",
        path,
        action: "write",
        reason: "stamped SERAI_MCP_SURFACE while preserving the existing Flowly serai MCP command/args"
      };
    }
    return {
      surface: "flowly",
      path,
      action: "skip-unchanged",
      reason: "serai MCP server already registered with custom command/args (pass --force to refresh)"
    };
  }

  servers[SERAI_MCP_SERVER_NAME] = nextEntry;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`, "utf8");
  return {
    surface: "flowly",
    path,
    action: "write",
    reason: options.force ? "refreshed Flowly serai MCP server" : "registered Flowly serai MCP server"
  };
}

/**
 * Inverse of `ensureClaudeMcpServer`: drop the `serai` entry from
 * `~/.claude.json` so `hub disconnect --purge` returns Claude Code to a
 * pre-connect state. Idempotent — returns `skip-unchanged` when the entry
 * is already absent. Leaves any other registered MCP servers untouched.
 */
export function removeClaudeMcpServer(homeDir: string): ConfigWriteResult {
  const path = join(homeDir, ".claude.json");
  const parsed = readJsonObjectLenient(path);
  if (!parsed) {
    return { surface: "claude-code", path, action: "skip-unchanged", reason: ".claude.json missing or unparseable" };
  }
  const servers = { ...((parsed.mcpServers as Record<string, unknown> | undefined) ?? {}) };
  if (!(SERAI_MCP_SERVER_NAME in servers)) {
    return { surface: "claude-code", path, action: "skip-unchanged", reason: "serai MCP server not registered" };
  }
  delete servers[SERAI_MCP_SERVER_NAME];
  const next = { ...parsed, mcpServers: servers };
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { surface: "claude-code", path, action: "write", reason: "removed serai MCP server (user scope)" };
}

/** Remove only Serai's MCP entry from Flowly while preserving all other config. */
export function removeFlowlyMcpServer(homeDir: string, options: FlowlyPathOptions = {}): ConfigWriteResult {
  const path = join(options.flowlyHome ?? flowlyHomeDir(homeDir), "config.json");
  const parsed = readJsonObjectLenient(path);
  if (!parsed) {
    return { surface: "flowly", path, action: "skip-unchanged", reason: "Flowly config missing or unparseable" };
  }
  const servers = { ...(asRecord(parsed.mcpServers) ?? {}) };
  if (!(SERAI_MCP_SERVER_NAME in servers)) {
    return { surface: "flowly", path, action: "skip-unchanged", reason: "serai MCP server not registered" };
  }
  delete servers[SERAI_MCP_SERVER_NAME];
  writeFileSync(path, `${JSON.stringify({ ...parsed, mcpServers: servers }, null, 2)}\n`, "utf8");
  return { surface: "flowly", path, action: "write", reason: "removed serai MCP server from Flowly" };
}

export interface WiringCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SurfaceWiring {
  surface: OnboardSurface;
  wired: boolean;
  /** Codex-only: config.toml declares the invoking surface for shell-spawned hub calls. */
  shellSurfaceDeclared?: boolean;
  /** Hermes-only structural facet. Omitted for every other surface. */
  contractInstalled?: boolean;
  /** Hermes-only runtime facet, backed exclusively by a recent native-plugin hook receipt. */
  runtimeObserved?: boolean;
  /** Receipt proving runtimeObserved, when present. */
  runtimeReceiptId?: string;
  /** Hermes-only structured host review state. */
  hostCapabilities?: HermesHostCapabilityReport;
  checks: WiringCheck[];
  missing: string[];
  /**
   * A hook is installed but the host will not run it (Codex hook trust). Deliberately NOT a
   * `missing` entry: it is not a wiring defect and must not flip `wired`. Consumers route it to the
   * `/hooks` remediation, which is the only thing that fixes it.
   */
  hooksUntrusted?: boolean;
  /** A restart is required to load anything that was (or still must be) written. */
  restartRequired: boolean;
  /** Command or explicit operator action to finish wiring this surface. */
  fix?: string;
  /** How to restart this client so freshly written config loads. */
  restartHint?: string;
  /**
   * W1-C: personal-tree skill sync (watcher status + escalation count). Filled in by the doctor
   * command, which is the layer that can see the runtime store; never a wiring defect.
   */
  skillSync?: SurfaceSkillSyncState;
}

/**
 * W1-C: the personal-tree skill-sync facet of a surface, for `hub doctor`.
 *
 * Deliberately NOT a `WiringCheck` name in `missing`: a sync escalation is not a wiring defect
 * (the same reasoning that keeps `runtime-observed` and `hooks_wired_untrusted` out), so it must
 * never flip `wired` and fail every gate that asserts `allWired`. It is attached as its own field
 * and as a `sync:` check line, both of which render whatever the surface's wiring verdict is.
 */
export interface SurfaceSkillSyncState {
  /** What a LIVE daemon reports for `~/.agents/skills`; `off` when no daemon is up. */
  watcher: "watching" | "polling" | "off";
  /** Ledger rows on `status: "conflict"` in the personal tree, in this scope. */
  escalated: number;
  oldestEscalatedAt?: string;
  /** The rendered line; human output and JSON consumers read the same bytes. */
  line: string;
}

/**
 * Check names that report state rather than wiring. A failing entry here must never enter
 * `missing` or flip `wired` — the same rule `runtime-observed` and the hook-trust warnings follow.
 */
export const INFORMATIONAL_CHECK_NAMES: ReadonlySet<string> = new Set(["skill-sync"]);

/**
 * True for a check that is reported but must never enter `missing` or flip `wired`: the
 * informational state lines, the warning-only facets no Serai verb can clear, and the per-event
 * Codex hook-trust warning. `inspectWiring` keeps exactly these out of `missing`; any later pass
 * that re-derives `missing` from `checks` (the `hub doctor --deep` round trip) has to apply the
 * same rule, or an advisory check turns a correctly wired surface into a stop verdict whose fix
 * command cannot clear it.
 *
 * Deliberately a closed list. Everything else that fails is a wiring defect and keeps stopping:
 * the legacy `hooks_untrusted` check (it also gates `approval_policy` and `[features] hooks`),
 * `hub-reachable`, the token and binding checks, and every hook or MCP registration check.
 */
export function isAdvisoryWiringCheck(name: string): boolean {
  return INFORMATIONAL_CHECK_NAMES.has(name)
    || WARNING_ONLY_CHECK_NAMES.has(name)
    || HOOK_TRUST_WARNING_ONLY_NAMES.has(name);
}

/** `sync: watcher watching, 2 escalated, oldest 3d` — one line, same in human and JSON. */
export function renderSurfaceSkillSyncLine(input: {
  watcher: SurfaceSkillSyncState["watcher"];
  escalated: number;
  oldestEscalatedAt?: string;
  now?: Date;
}): string {
  const age = input.escalated > 0 && input.oldestEscalatedAt
    ? renderSkillEscalationAge(input.oldestEscalatedAt, input.now)
    : undefined;
  return `sync: watcher ${input.watcher}, ${input.escalated} escalated${age ? `, oldest ${age}` : ""}`;
}

export interface WiringReport {
  homeDir: string;
  surfaces: SurfaceWiring[];
  allWired: boolean;
  restartRequired: boolean;
  verdict?: "proceed" | "proceed-with-info" | "stop";
  invokingSurface?: OnboardSurface;
  informationalSurfaces?: OnboardSurface[];
}

/**
 * Scope doctor gate semantics to the seat that invoked it while preserving the
 * complete cross-surface report as informational payload.
 */
export function scopeWiringReportToSurface(
  report: WiringReport,
  invokingSurface?: OnboardSurface
): WiringReport {
  if (!invokingSurface) {
    return { ...report, verdict: report.allWired ? "proceed" : "stop" };
  }
  const invoking = report.surfaces.find((surface) => surface.surface === invokingSurface);
  if (!invoking) {
    return { ...report, verdict: report.allWired ? "proceed" : "stop" };
  }
  const informationalSurfaces = report.surfaces
    .filter((surface) => surface.surface !== invokingSurface && !surface.wired)
    .map((surface) => surface.surface);
  return {
    ...report,
    verdict: invoking.wired
      ? informationalSurfaces.length > 0 ? "proceed-with-info" : "proceed"
      : "stop",
    invokingSurface,
    informationalSurfaces
  };
}

/** How to restart a given client so freshly written hooks/MCP/skills load. */
export function restartHint(surface: OnboardSurface): string {
  switch (surface) {
    case "claude-code":
      return "Quit Claude Code fully and reopen so the serai MCP server and SessionStart hook load.";
    case "codex":
      return "Restart the Codex CLI/Desktop session, then run `/hooks` to trust the Serai hooks so they actually fire — Codex leaves untrusted command hooks inert.";
    case "hermes":
      return "Start a fresh Hermes session so config.yaml loads the managed serai-hermes plugin and Serai MCP entry.";
    case "flowly":
      return "Restart Flowly so it reloads the active profile's skills and Serai MCP server from config.json.";
    case "mcp":
      return "Reconnect your MCP client to the Serai server.";
  }
}

function skillInstalledCheck(homeDir: string, surface: OnboardSurface, options: FlowlyPathOptions = {}): WiringCheck | undefined {
  const dir = skillInstallDir(homeDir, surface, options);
  if (!dir) return undefined;
  const skillFile = join(dir, "SKILL.md");
  return { name: "skill-installed", ok: existsSync(skillFile), detail: skillFile };
}

export interface InspectWiringOptions extends FlowlyPathOptions {
  /** Working directory used to resolve `.serai/config.json` and memory files. */
  cwd?: string;
  /** Repo root for memory-file targets (defaults to `cwd`). */
  repoRoot?: string;
  /**
   * Test/demo inspectors may intentionally point at throwaway worktrees.
   * Real doctor checks must leave this unset so stale transient paths stay red.
   */
  allowTransientPaths?: boolean;
  /** Canonical checkout containing integrations/hermes/serai-hermes. */
  canonicalRepoRoot?: string;
  /** Receipt snapshot used only for the Hermes runtimeObserved facet. */
  receipts?: readonly ToolCallReceipt[];
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  /** Deterministic clock seam for runtime-receipt freshness tests. */
  nowMs?: number;
  runtimeObservationWindowMs?: number;
  /** Platform seam for the agent-token permission check; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

function agentTokenPresentCheck(homeDir: string, surface: OnboardSurface, platform: NodeJS.Platform = process.platform): WiringCheck {
  const envToken = process.env.SERAI_AGENT_TOKEN?.trim();
  if (envToken) {
    return { name: "agent-token-present", ok: true, detail: "SERAI_AGENT_TOKEN env set" };
  }
  // The `mcp` surface has no per-surface identity: MCP desktop clients consume
  // whatever global token exists on the machine. So its check is machine-level —
  // any cached identity satisfies it. Filesystem surfaces (codex, claude-code,
  // hermes, cursor) each need their OWN token file (per-surface, no bleed).
  let filePath: string;
  let modeSurface: OnboardSurface | undefined;
  if (surface === "mcp") {
    const any = listAgentConfigs(homeDir)[0];
    if (!any) {
      return { name: "agent-token-present", ok: false, detail: `${agentConfigPath(homeDir)} (missing — run \`hub connect\`)` };
    }
    filePath = any.path;
    modeSurface = any.surface as OnboardSurface | undefined;
  } else {
    // Prefer this surface's own token file; fall back to legacy `agent.json` only
    // when it belongs to this surface (mirrors readAgentConfig resolution).
    const surfacePath = agentConfigPath(homeDir, surface);
    filePath = surfacePath;
    modeSurface = surface;
    if (!existsSync(surfacePath) && existsSync(agentConfigPath(homeDir)) && readAgentConfig(homeDir, surface)) {
      filePath = agentConfigPath(homeDir);
      modeSurface = undefined;
    }
    if (!existsSync(filePath)) {
      return { name: "agent-token-present", ok: false, detail: `${surfacePath} (missing — run \`hub connect ${surface}\`)` };
    }
  }
  const mode = agentConfigMode(homeDir, modeSurface);
  const dirMode = agentConfigDirMode(homeDir);
  if (platform === "win32") {
    // NTFS has no POSIX permission bits: stat reports a synthetic mode (typically
    // 666/777) that says nothing about who can read the token. Presence is all this
    // check can establish there, so say so instead of printing that mode beside an
    // ok verdict as if privacy had been measured.
    const windowsNote = "POSIX mode not applicable on Windows — access is governed by NTFS ACLs, not checked";
    const fileReadable = mode !== undefined;
    const dirReadable = dirMode !== undefined;
    return {
      name: "agent-token-present",
      ok: fileReadable && dirReadable,
      detail: [
        `${filePath} (${fileReadable ? windowsNote : "unreadable"})`,
        `parent ${dirname(filePath)} (${dirReadable ? windowsNote : "unreadable"})`
      ].join("; ")
    };
  }
  const modeOk = mode === 0o600;
  const dirModeOk = dirMode === 0o700;
  return {
    name: "agent-token-present",
    ok: modeOk && dirModeOk,
    detail: [
      `${filePath}${mode === undefined ? " (mode unavailable)" : ` (mode ${mode.toString(8).padStart(3, "0")})`}${modeOk ? "" : " — expected 0600"}`,
      `parent ${dirname(filePath)}${dirMode === undefined ? " (mode unavailable)" : ` (mode ${dirMode.toString(8).padStart(3, "0")})`}${dirModeOk ? "" : " — expected 0700"}`
    ].join("; ")
  };
}

function memoryBlockInjectedCheck(homeDir: string, repoRoot: string, surface: OnboardSurface, options: HermesPathOptions = {}): WiringCheck | undefined {
  const targets = surfaceMemoryFiles(homeDir, repoRoot, surface, options);
  if (targets.length === 0) return undefined;
  const planted: string[] = [];
  const missing: string[] = [];
  for (const target of targets) {
    if (!existsSync(target.path)) { missing.push(target.path); continue; }
    try {
      if (readFileSync(target.path, "utf8").includes(SERAI_BLOCK_START)) planted.push(target.path);
      else missing.push(target.path);
    } catch { missing.push(target.path); }
  }
  const projectTargets = targets.filter(isProjectMemoryTarget).map((target) => target.path);
  const projectMemoryPresent = projectTargets.length === 0 || projectTargets.some((path) => planted.includes(path));
  return {
    name: "memory-block-injected",
    ok: projectMemoryPresent,
    detail: planted.length === 0
      ? `no sentinel block in ${targets.map((target) => target.path).join(", ")}`
      : !projectMemoryPresent
        ? `machine-global note found, but connected project memory is missing from ${projectTargets.join(", ")}`
        : missing.length === 0
          ? `sentinel block found in ${planted.join(", ")}`
          : `present in ${planted.join(", ")}; not found in ${missing.join(", ")}`
  };
}

function projectBindingCheck(cwd: string): WiringCheck {
  const found = findProjectConfigPath(cwd);
  return {
    name: "project-binding",
    ok: Boolean(found),
    detail: found ?? `no git-root-bounded .serai/config.json for ${cwd}; run \`hub connect\` or \`hub connect --never\``
  };
}

/**
 * SKR-9 / P1.5: the check has to answer for BOTH layouts, or flipping to `nested` would read as
 * "18 skills missing" while a home that flipped and never re-ran the installer would read clean.
 * It resolves each expected skill at its layout-correct path, and — under `nested` — additionally
 * reports the flat leftovers as `layout: legacy`, because those stale top-level directories are
 * the exact thing the nested layout exists to remove from the harness description budget.
 */
function subSkillsPresentCheck(homeDir: string, surface: OnboardSurface, options: FlowlyPathOptions = {}): WiringCheck | undefined {
  const skillsRoot = skillsRootForSurface(homeDir, surface, options);
  if (!skillsRoot) return undefined;
  const layout = readSkillLayout(homeDir);
  const missing = EXPECTED_INSTALLED_SKILLS.filter(
    (slug) => !existsSync(join(skillsRoot, ...skillInstallRelativeDir(slug, layout).split("/"), "SKILL.md"))
  );
  const legacy = layout === "nested"
    ? nestedSubSkills().filter((slug) => existsSync(join(skillsRoot, slug, "SKILL.md")))
    : [];
  const layoutLabel = legacy.length > 0 ? "legacy" : layout;
  const parts = [`layout: ${layoutLabel}`];
  parts.push(
    missing.length === 0
      ? `${EXPECTED_INSTALLED_SKILLS.length} sub/closeout skills found under ${skillsRoot}`
      : `missing under ${skillsRoot}: ${missing.join(", ")}`
  );
  if (legacy.length > 0) {
    parts.push(`flat copies still installed: ${legacy.join(", ")} — repair with \`${harnessUpdateCommand(surface)}\``);
  }
  return {
    name: "sub-skills-present",
    ok: missing.length === 0 && legacy.length === 0,
    detail: parts.join("; ")
  };
}


/**
 * S8/N11 doctor line: `projected N · probe ok` (or `probe failed(<reason>)`).
 *
 * Emitted only when the surface actually holds at least one MANAGED projection, so a home
 * with no projections keeps exactly today's check list. Projections read `projected`, never
 * `unmanaged` — the whole point of A6. Filesystem-only: no host is spawned, because
 * `claude -p` / `codex exec` each cost a model turn and must never sit on a doctor path.
 *
 * Two things this must NOT do, both found in review:
 *  - it probes the path it ENUMERATED (`join(skillsRoot, slug)`), not
 *    `projectionPathForSurface`. Hermes has two projection paths, so probing the default
 *    while having discovered the other reported all four healthy live `~/.hermes/skills`
 *    links as broken;
 *  - it never claims a generated-copy fallback. Nothing in-tree writes one (DESIGN §12 N11
 *    settles OD1 with "no generated-copy fallback needed in W1"), so a failing probe says
 *    the projections were LEFT as symlinks, which is what actually happened.
 *
 * A fault here is informational and stays out of `missing`: a foreign broken link is not
 * something `hub update` can clear (reconcile produces no diff for a slug Serai does not
 * ship), so unwiring the surface would be an unclearable nag.
 */
function skillProjectionsCheck(homeDir: string, surface: OnboardSurface, repoRoot: string, options: FlowlyPathOptions = {}): WiringCheck | undefined {
  const skillsRoot = skillsRootForSurface(homeDir, surface, options);
  if (!skillsRoot) return undefined;
  const canonicalRoots = [...new Set([...canonicalSkillRoots(homeDir, repoRoot), ...canonicalSkillRoots(homeDir)])];
  const { projected, broken } = listProjectedSlugs(skillsRoot, canonicalRoots, { homeDir });
  if (projected.length === 0 && broken.length === 0) return undefined;
  const now = new Date().toISOString();
  // Host roots once per pass, not once per slug: hermes' come from reading config.yaml.
  const hostRoots = hostSkillRoots(homeDir, surface, options);
  const failures = projected
    .map((entry) => probeSkillProjection({
      homeDir,
      surface,
      slug: entry.slug,
      canonicalRoots,
      now,
      projectionPath: entry.path,
      hostRoots
    }))
    .filter((probe) => !probe.ok);
  const parts = [`projected ${projected.length}`];
  if (failures.length === 0 && broken.length === 0) {
    parts.push("probe ok");
  } else {
    const first = broken.length > 0
      ? `${broken[0]!.slug}: ${broken[0]!.detail}`
      : `${failures[0]!.slug}: ${failures[0]!.reason}`;
    parts.push(`probe failed(${first})`);
    parts.push(`${broken.length + failures.length} projection(s) left as symlinks; review the target before relying on them`);
  }
  return { name: "skill-projections", ok: broken.length === 0 && failures.length === 0, detail: parts.join(" · ") };
}

function inspectSurfaceWiring(homeDir: string, surface: OnboardSurface, options: InspectWiringOptions = {}): SurfaceWiring {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? cwd;
  const checks: WiringCheck[] = [];
  let hermesHostCapabilities: HermesHostCapabilityReport | undefined;
  const skillCheck = skillInstalledCheck(homeDir, surface, options);
  if (skillCheck) checks.push(skillCheck);
  const projectionCheck = skillProjectionsCheck(homeDir, surface, repoRoot, options);
  if (projectionCheck) checks.push(projectionCheck);
  checks.push(agentTokenPresentCheck(homeDir, surface, options.platform));
  const memoryCheck = memoryBlockInjectedCheck(homeDir, repoRoot, surface, options);
  if (memoryCheck) checks.push(memoryCheck);

  switch (surface) {
    case "claude-code": {
      const settingsPath = join(homeDir, ".claude", "settings.json");
      const settings = readJsonObjectLenient(settingsPath);
      // Claude Code merges a project-committed .claude/settings.json over the
      // per-user file at runtime, so a repo can ship the hook set and have it
      // apply without each contributor running `hub connect` (P0.R3 dogfood).
      // Count either source as satisfying the hook checks below.
      const projectSettings = readJsonObjectLenient(join(repoRoot, ".claude", "settings.json"));
      const hookConfigs = [settings, projectSettings];
      checks.push({
        name: "session-start-hook",
        ok: anyHookCommandMatches(hookConfigs, "SessionStart", "session-start --surface claude-code --harness"),
        detail: `${settingsPath} → SessionStart (binding --harness scope + context envelope)`
      });
      // Canonical (harness-canonical.ts) + the installer (connect-config.ts) both plant a
      // UserPromptSubmit hook, and codex/hermes doctor already check it — claude-code must
      // too, or a home missing ONLY this hook (the drift doctor flags it) still reads wired.
      checks.push({
        name: "user-prompt-submit-hook",
        ok: anyHookCommandMatches(hookConfigs, "UserPromptSubmit", "hook-prompt --surface claude-code --harness"),
        detail: `${settingsPath} → UserPromptSubmit (per-turn steering + context refresh)`
      });
      // The binding gate: without a PreToolUse --harness hook the tool ritual is advisory only.
      checks.push({
        name: "pre-tool-hook",
        ok: anyHookCommandMatches(hookConfigs, "PreToolUse", "hook-pretool --surface claude-code --harness"),
        detail: `${settingsPath} -> PreToolUse (binding --harness deny/ask gate)`
      });
      checks.push({
        name: "post-tool-hook",
        ok: anyHookCommandMatches(hookConfigs, "PostToolUse", "hook-posttool --surface claude-code --harness"),
        detail: `${settingsPath} -> PostToolUse (result receipt capture)`
      });
      checks.push({
        name: "stop-hook",
        ok: anyHookCommandMatches(hookConfigs, "Stop", "hook-stop --surface claude-code --harness"),
        detail: `${settingsPath} -> Stop (skill-forge closeout)`
      });
      checks.push({
        name: "precompact-hook",
        ok: anyHookCommandMatches(hookConfigs, "PreCompact", "hook-precompact --surface claude-code --harness"),
        detail: `${settingsPath} -> PreCompact (state offload before compaction)`
      });
      checks.push({
        name: "postcompact-hook",
        ok: anyHookCommandMatches(hookConfigs, "PostCompact", "hook-postcompact --surface claude-code --harness"),
        detail: `${settingsPath} -> PostCompact (post-compaction restore)`
      });
      const deadHookPaths = [
        ...anyHookCommandPathFailures(hookConfigs, "SessionStart", "session-start --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "UserPromptSubmit", "hook-prompt --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "PreToolUse", "hook-pretool --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "PostToolUse", "hook-posttool --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "Stop", "hook-stop --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "PreCompact", "hook-precompact --surface claude-code --harness", options),
        ...anyHookCommandPathFailures(hookConfigs, "PostCompact", "hook-postcompact --surface claude-code --harness", options)
      ];
      checks.push({
        name: "dead_path",
        ok: deadHookPaths.length === 0,
        detail: deadHookPaths.length === 0
          ? `${settingsPath} hook command paths resolve`
          : `${settingsPath} contains dead hook command paths: ${[...new Set(deadHookPaths)].join(", ")}`
      });
      const claudeJsonPath = join(homeDir, ".claude.json");
      const claudeJson = readJsonObjectLenient(claudeJsonPath);
      const servers = asRecord(claudeJson?.mcpServers) ?? {};
      const mcpEntry = servers[SERAI_MCP_SERVER_NAME];
      const canonicalMcpEntry = seraiMcpServerEntry(undefined, "claude-code");
      checks.push({
        name: "mcp-server-registered",
        ok: Boolean(mcpEntry),
        detail: `${claudeJsonPath} → mcpServers.${SERAI_MCP_SERVER_NAME}`
      });
      // claudeMcpEntryMatchesCanonical requires an EXACT key set, so an entry carrying one extra
      // key fails while its command/args/env all match. Printing only the canonical form hides the
      // very key that caused the failure; print the installed entry too.
      const mcpEntryIsCanonical = claudeMcpEntryMatchesCanonical(mcpEntry, canonicalMcpEntry);
      checks.push({
        name: "mcp-server-current",
        ok: mcpEntryIsCanonical,
        detail: mcpEntryIsCanonical
          ? `${claudeJsonPath} → mcpServers.${SERAI_MCP_SERVER_NAME} matches canonical ${formatMcpEntry(canonicalMcpEntry)}`
          : `${claudeJsonPath} → mcpServers.${SERAI_MCP_SERVER_NAME} is not canonical (${describeMcpEntryDrift(mcpEntry, canonicalMcpEntry)}); canonical is exactly ${formatMcpEntry(canonicalMcpEntry)} and no other keys.`
      });
      checks.push({
        name: "mcp-server-command-resolvable",
        ok: commandResolvable(asRecord(mcpEntry)?.command),
        detail: `${claudeJsonPath} → mcpServers.${SERAI_MCP_SERVER_NAME}.command resolves on filesystem/PATH`
      });
      const deadMcpCommand = commandPathFailure(asRecord(mcpEntry)?.command as string | undefined, process.env.PATH, options);
      checks.push({
        name: "dead_path",
        ok: deadMcpCommand === undefined,
        detail: deadMcpCommand === undefined
          ? `${claudeJsonPath} MCP command path resolves`
          : `${claudeJsonPath} contains dead MCP command path: ${deadMcpCommand}`
      });
      break;
    }
    case "codex": {
      const configPath = join(homeDir, ".codex", "config.toml");
      const config = readTextIfExists(configPath) ?? "";
      const parsedConfig = parseMinimalToml(config);
      // Presence alone was a half-check: Codex only fires the PermissionRequest hook
      // (the lane that makes the hub answer approvals) for `on-request`. `never` suppresses
      // it outright, and the deprecated `on-failure`/`untrusted`/granular-table forms are
      // not what the installer writes — so verify the exact canonical value, not just the key.
      checks.push({
        name: "approval-policy",
        ok: tomlValue(parsedConfig.root, "approval_policy") === "on-request",
        detail: `${configPath} → approval_policy = "on-request" (fires the hub-mediated PermissionRequest gate; "never" bypasses it)`
      });
      checks.push({
        name: "hooks-feature",
        ok: tomlBool(parsedConfig.tables.get("features"), "hooks"),
        detail: `${configPath} → [features] hooks = true`
      });
      checks.push({
        name: "hooks_untrusted",
        ok: tomlValue(parsedConfig.root, "approval_policy") === "on-request"
          && tomlBool(parsedConfig.tables.get("features"), "hooks")
          && !codexHookTrustDisabled(parsedConfig),
        detail: `${configPath} → hook trust must be active; repair: hub update --surfaces codex, restart Codex, then run /hooks and trust the Serai hooks`
      });
      // R13: no `skill-registered` config check — the skill now installs under
      // ~/.agents/skills (Codex auto-discovery), not via a [[skills.config]] block.
      // The `skill-installed` check (existsSync of SKILL.md at the migrated
      // skillInstallDir) is the real invariant; `sub-skills-present` backs it.
      // Without the MCP server registration, Codex sessions can't reach hub_* tools
      // even when hooks fire (dogfood-recon R8). The doctor checks this for Claude
      // Code; it must check it for Codex too, or "connected" is a half-truth.
      const codexMcpTable = parsedConfig.tables.get("mcp_servers.serai");
      const canonicalMcpEntry = seraiMcpServerEntry(undefined, "codex");
      checks.push({
        name: "mcp-server-registered",
        ok: Boolean(codexMcpTable),
        detail: `${configPath} → [mcp_servers.serai]`
      });
      checks.push({
        name: "mcp-server-current",
        ok: codexMcpEntryMatchesCanonical(codexMcpTable, canonicalMcpEntry),
        detail: `${configPath} → [mcp_servers.serai] matches canonical ${formatMcpEntry(canonicalMcpEntry)}`
      });
      checks.push({
        name: "mcp-server-surface-env",
        ok: tomlValue(parsedConfig.tables.get("mcp_servers.serai.env"), "SERAI_MCP_SURFACE") === "codex",
        detail: `${configPath} → [mcp_servers.serai.env] SERAI_MCP_SURFACE = "codex" (lets MCP bootstrap from ~/.serai/agent.codex.json without storing a hub JWT)`
      });
      checks.push({
        name: "mcp-server-command-resolvable",
        ok: commandResolvable(tomlValue(codexMcpTable, "command")),
        detail: `${configPath} → [mcp_servers.serai].command resolves on filesystem/PATH`
      });
      const deadMcpCommand = commandPathFailure(tomlValue(codexMcpTable, "command"), process.env.PATH, options);
      checks.push({
        name: "dead_path",
        ok: deadMcpCommand === undefined,
        detail: deadMcpCommand === undefined
          ? `${configPath} MCP command path resolves`
          : `${configPath} contains dead MCP command path: ${deadMcpCommand}`
      });
      const hooksPath = join(homeDir, ".codex", "hooks.json");
      const hooks = readJsonObjectLenient(hooksPath);
      checks.push({
        name: "session-start-hook",
        ok: hookCommandMatches(hooks, "SessionStart", "session-start --surface codex --harness"),
        detail: `${hooksPath} → SessionStart (--harness)`
      });
      checks.push({
        name: "user-prompt-submit-hook",
        ok: hookCommandMatches(hooks, "UserPromptSubmit", "hook-prompt --surface codex --harness"),
        detail: `${hooksPath} → UserPromptSubmit (--harness)`
      });
      checks.push({
        name: "pre-tool-hook",
        ok: hookCommandMatches(hooks, "PreToolUse", "hook-pretool --surface codex --harness"),
        detail: `${hooksPath} → PreToolUse (--harness)`
      });
      checks.push({
        name: "permission-request-hook",
        ok: hookCommandMatches(hooks, "PermissionRequest", "hook-permission-request --surface codex --harness"),
        detail: `${hooksPath} → PermissionRequest (--harness)`
      });
      checks.push({
        name: "post-tool-hook",
        ok: hookCommandMatches(hooks, "PostToolUse", "hook-posttool --surface codex --harness"),
        detail: `${hooksPath} → PostToolUse (--harness result receipts)`
      });
      checks.push({
        name: "stop-hook",
        ok: hookCommandMatches(hooks, "Stop", "hook-stop --surface codex --harness"),
        detail: `${hooksPath} -> Stop (--harness turn boundary)`
      });
      checks.push({
        name: "session-end-hook",
        ok: hookCommandMatches(hooks, "SessionEnd", "hook-session-end --surface codex --harness"),
        detail: `${hooksPath} -> SessionEnd (--harness genuine closeout)`
      });
      checks.push({
        name: "precompact-hook",
        ok: hookCommandMatches(hooks, "PreCompact", "hook-precompact --surface codex --harness"),
        detail: `${hooksPath} -> PreCompact (--harness)`
      });
      checks.push({
        name: "postcompact-hook",
        ok: hookCommandMatches(hooks, "PostCompact", "hook-postcompact --surface codex --harness"),
        detail: `${hooksPath} -> PostCompact (--harness)`
      });
      checks.push({
        name: "subagent-start-hook",
        ok: hookCommandMatches(hooks, "SubagentStart", "hook-subagent-start --surface codex --harness"),
        detail: `${hooksPath} -> SubagentStart (--harness)`
      });
      checks.push({
        name: "subagent-stop-hook",
        ok: hookCommandMatches(hooks, "SubagentStop", "hook-subagent-stop --surface codex --harness"),
        detail: `${hooksPath} -> SubagentStop (--harness)`
      });
      // CD-7c: "declared in hooks.json" is not "will run". Codex trusts hooks per event and leaves
      // an untrusted one inert, so a freshly wired event is invisible-broken on every existing
      // install until the operator restarts Codex and runs /hooks. Every check above this one would
      // report ok for exactly that state. Reported per event so the detail names which ones.
      const untrustedHookEvents = CODEX_TRUST_CHECKED_EVENTS.filter((event) => {
        if (!hookCommandDeclared(hooks, event)) return false;
        const trust = codexHookTrustFromTables(parsedConfig.tables, hooksPath, event);
        return trust === "untrusted" || trust === "disabled";
      });
      checks.push({
        name: "hooks_wired_untrusted",
        ok: untrustedHookEvents.length === 0,
        detail: untrustedHookEvents.length === 0
          ? `${configPath} -> every declared Serai hook has a [hooks.state] trust record`
          : `${configPath} -> declared but UNTRUSTED (Codex will not run them): ${untrustedHookEvents.join(", ")}; repair: restart Codex, run /hooks and trust the Serai hooks`
      });
      const deadHookPaths = [
        ...hookCommandPathFailures(hooks, "SessionStart", "session-start --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "UserPromptSubmit", "hook-prompt --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "PreToolUse", "hook-pretool --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "PermissionRequest", "hook-permission-request --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "PostToolUse", "hook-posttool --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "Stop", "hook-stop --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "SessionEnd", "hook-session-end --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "PreCompact", "hook-precompact --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "PostCompact", "hook-postcompact --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "SubagentStart", "hook-subagent-start --surface codex --harness", options),
        ...hookCommandPathFailures(hooks, "SubagentStop", "hook-subagent-stop --surface codex --harness", options)
      ];
      checks.push({
        name: "dead_path",
        ok: deadHookPaths.length === 0,
        detail: deadHookPaths.length === 0
          ? `${hooksPath} hook command paths resolve`
          : `${hooksPath} contains dead hook command paths: ${[...new Set(deadHookPaths)].join(", ")}`
      });
      break;
    }
    case "hermes": {
      const hermesHome = hermesHomeDir(homeDir, options);
      // Always ok: it names the home every Hermes check below reads (HERMES_HOME vs the
      // default), and carries the one #250 migration case connect deliberately leaves alone.
      const legacySoul = hermesLegacySoulPath(hermesHome);
      checks.push({
        name: "hermes-home",
        ok: true,
        detail: `${hermesHome} (${options.hermesHome ? "from HERMES_HOME" : "default <home>/.hermes"})${legacySoul
          ? `; note: ${legacySoul} sits beside ${HERMES_SOUL_FILE} and was left untouched — Hermes loads only ${HERMES_SOUL_FILE}, so merge anything you still need and delete it`
          : ""}`
      });
      const contractPath = join(hermesHome, "serai.json");
      const contract = readJsonObjectLenient(contractPath);
      checks.push({
        name: "runtime-contract",
        ok: Boolean(contract),
        detail: `${contractPath} → Serai runtime contract`
      });
      checks.push({
        name: "runtime-attestation-key",
        ok: Boolean(readHermesRuntimeAttestationKey(homeDir, options)),
        detail: `${contractPath} → private Hermes runtime attestation key`
      });
      // Hermes wiring is machine-global and deliberately project-neutral. Verify
      // the hook contract plus an optional durable actor hint; runtime cwd + the
      // repo-local config provide workspace/project authority.
      const hooks = asRecord(contract?.hooks);
      const hookCarries = (key: string, needle: string): boolean =>
        typeof hooks?.[key] === "string" && (hooks[key] as string).includes(needle);
      checks.push({
        name: "session-start-hook",
        ok: hookCarries("sessionStart", "session-start --surface hermes --harness"),
        detail: `${contractPath} → hooks.sessionStart (binding --harness scope + context envelope)`
      });
      checks.push({
        name: "user-prompt-submit-hook",
        ok: hookCarries("userPromptSubmit", "hook-prompt --surface hermes --harness"),
        detail: `${contractPath} → hooks.userPromptSubmit (per-turn steering)`
      });
      checks.push({
        name: "pre-tool-hook",
        ok: hookCarries("preToolUse", "hook-pretool --surface hermes --harness"),
        detail: `${contractPath} → hooks.preToolUse (binding --harness deny/ask gate)`
      });
      checks.push({
        name: "post-tool-hook",
        ok: hookCarries("postToolUse", "hook-posttool --surface hermes --harness"),
        detail: `${contractPath} → hooks.postToolUse (result receipt capture)`
      });
      checks.push({
        name: "stop-hook",
        ok: hookCarries("stop", "hook-stop --surface hermes --harness"),
        detail: `${contractPath} → hooks.stop (skill-forge closeout)`
      });
      checks.push({
        name: "precompact-hook",
        ok: hookCarries("preCompact", "hook-precompact --surface hermes --harness"),
        detail: `${contractPath} → hooks.preCompact (state offload before compaction)`
      });
      checks.push({
        name: "postcompact-hook",
        ok: hookCarries("postCompact", "hook-postcompact --surface hermes --harness"),
        detail: `${contractPath} → hooks.postCompact (post-compaction restore)`
      });
      checks.push({
        name: "heartbeat-hook",
        ok: hookCarries("heartbeat", "agent-heartbeat --surface hermes"),
        detail: `${contractPath} → hooks.heartbeat (long-session liveness)`
      });
      const identityHint = asRecord(contract?.identityHint);
      checks.push({
        name: "actor-bound",
        ok: typeof identityHint?.actorId === "string" && (identityHint.actorId as string).length > 0,
        detail: `${contractPath} → identityHint.actorId (identity only; scope comes from hook cwd)`
      });

      const hostCapabilities = inspectHermesHostCapabilities(homeDir, options.nowMs, options);
      hermesHostCapabilities = hostCapabilities;
      checks.push({
        name: "hermes-host-capabilities",
        ok: hostCapabilities.compatible,
        detail: hostCapabilities.compatible
          ? `${hostCapabilities.root} is ${hostCapabilities.state} and exposes pending origin replay plus fail-closed curator lifecycle hooks`
          : formatHermesHostCapabilityFailure(hostCapabilities)
      });

      const canonicalRepoRoot = options.canonicalRepoRoot ?? defaultRepoRoot();
      const canonicalPluginPath = join(canonicalRepoRoot, HERMES_PLUGIN_SOURCE_REL);
      const installedPluginPath = join(hermesHome, "plugins", HERMES_PLUGIN_NAME);
      let canonicalPlugin: Record<string, string> | undefined;
      let installedPlugin: Record<string, string> | undefined;
      let pluginInspectionError: string | undefined;
      try {
        canonicalPlugin = snapshotHermesPluginDirectory(canonicalPluginPath);
        installedPlugin = snapshotHermesPluginDirectory(installedPluginPath);
      } catch (error) {
        pluginInspectionError = error instanceof Error ? error.message : String(error);
      }
      const pluginCurrent = Boolean(canonicalPlugin)
        && Boolean(installedPlugin)
        && JSON.stringify(installedPlugin) === JSON.stringify(canonicalPlugin);
      checks.push({
        name: "hermes-plugin-current",
        ok: pluginCurrent,
        detail: pluginInspectionError
          ? `could not hash managed plugin: ${pluginInspectionError}`
          : !canonicalPlugin
            ? `${canonicalPluginPath} → canonical plugin source missing`
            : !installedPlugin
              ? `${installedPluginPath} → managed plugin missing`
              : pluginCurrent
                ? `${installedPluginPath} → every managed file hash matches ${canonicalPluginPath}`
                : `${installedPluginPath} → managed plugin file hashes differ from ${canonicalPluginPath}`
      });

      const nativeConfigPath = join(hermesHome, "config.yaml");
      const managedConfig = inspectHermesManagedConfig(readTextIfExists(nativeConfigPath) ?? "");
      const canonicalMcpEntry = seraiMcpServerEntry(undefined, "hermes");
      checks.push({
        name: "hermes-plugin-enabled",
        ok: managedConfig.pluginEnabled,
        detail: `${nativeConfigPath} → plugins.enabled contains ${HERMES_PLUGIN_NAME}`
      });
      checks.push({
        name: "mcp-server-registered",
        ok: Boolean(managedConfig.mcpEntry),
        detail: `${nativeConfigPath} → mcp_servers.${SERAI_MCP_SERVER_NAME}`
      });
      checks.push({
        name: "mcp-server-current",
        ok: claudeMcpEntryMatchesCanonical(managedConfig.mcpEntry, canonicalMcpEntry),
        detail: `${nativeConfigPath} → mcp_servers.${SERAI_MCP_SERVER_NAME} matches canonical ${formatMcpEntry(canonicalMcpEntry)}`
      });
      break;
    }
    case "flowly": {
      const configPath = join(options.flowlyHome ?? flowlyHomeDir(homeDir), "config.json");
      const config = readJsonObjectLenient(configPath);
      const servers = asRecord(config?.mcpServers) ?? {};
      const mcpEntry = servers[SERAI_MCP_SERVER_NAME];
      const canonicalMcpEntry = seraiMcpServerEntry(undefined, "flowly");
      checks.push({
        name: "mcp-server-registered",
        ok: Boolean(mcpEntry),
        detail: `${configPath} → mcpServers.${SERAI_MCP_SERVER_NAME}`
      });
      checks.push({
        name: "mcp-server-current",
        ok: claudeMcpEntryMatchesCanonical(mcpEntry, canonicalMcpEntry),
        detail: `${configPath} → mcpServers.${SERAI_MCP_SERVER_NAME} matches canonical ${formatMcpEntry(canonicalMcpEntry)}`
      });
      checks.push({
        name: "mcp-server-command-resolvable",
        ok: commandResolvable(asRecord(mcpEntry)?.command),
        detail: `${configPath} → mcpServers.${SERAI_MCP_SERVER_NAME}.command resolves on filesystem/PATH`
      });
      const deadMcpCommand = commandPathFailure(
        asRecord(mcpEntry)?.command as string | undefined,
        process.env.PATH,
        options
      );
      checks.push({
        name: "dead_path",
        ok: deadMcpCommand === undefined,
        detail: deadMcpCommand === undefined
          ? `${configPath} MCP command path resolves`
          : `${configPath} contains dead MCP command path: ${deadMcpCommand}`
      });
      break;
    }
    case "mcp": {
      // MCP desktop clients register the server out of band (app UI / OAuth);
      // there is nothing on disk for the hub to verify or self-wire.
      break;
    }
  }

  checks.push(projectBindingCheck(cwd));
  const subSkillsCheck = subSkillsPresentCheck(homeDir, surface, options);
  if (subSkillsCheck) checks.push(subSkillsCheck);
  const structuralMissing = checks
    .filter((check) => !check.ok)
    .map((check) => check.name);
  const contractInstalled = surface === "hermes" ? structuralMissing.length === 0 : undefined;
  const runtimeReceipt = surface === "hermes"
    ? findRecentHermesHookReceipt(options.receipts ?? [], {
        workspaceId: options.workspaceId,
        projectId: options.projectId,
        actorId: options.actorId,
        attestationKey: readHermesRuntimeAttestationKey(homeDir, options),
        nowMs: options.nowMs,
        windowMs: options.runtimeObservationWindowMs
      })
    : undefined;
  const runtimeObserved = surface === "hermes" ? Boolean(runtimeReceipt) : undefined;
  if (surface === "hermes") {
    checks.push({
      name: "contract-installed",
      ok: contractInstalled === true,
      detail: contractInstalled
        ? "all managed Hermes contract, plugin, MCP, skill, token, memory, and repo-binding checks passed"
        : `structural checks failed: ${structuralMissing.join(", ")}`
    });
    checks.push({
      name: "runtime-observed",
      ok: runtimeObserved === true,
      detail: runtimeReceipt
        ? `recent native serai-hermes SessionStart receipt ${runtimeReceipt.id} carried a valid adapter HMAC attestation`
        : `no recent serai-hermes SessionStart receipt with a valid adapter HMAC attestation in the last ${options.runtimeObservationWindowMs ?? HERMES_RUNTIME_OBSERVATION_WINDOW_MS}ms; caller-provided labels never satisfy this check`
    });
  }
  // runtime-observed is a separate honesty facet, never a wiring defect: a freshly
  // connected surface whose runtime simply has not run yet is wired, not broken.
  //
  // hooks_wired_untrusted is the same kind of facet, for a different reason. `hub connect` writes
  // the hooks correctly and completely; only Codex can write the trust records, and it does that
  // when the operator runs /hooks. So an untrusted hook is not a WIRING defect and must not make a
  // correctly-wired surface report unwired — that would newly fail every gate and script asserting
  // allWired, including fleet lanes, which spawn with hook trust bypassed and whose hooks DO fire.
  // It is surfaced as a warning instead: visible in `checks`, carried on `hooksUntrusted` so the
  // connect state can still route the operator to /hooks, and out of `missing`/`wired`.
  const missing = checks
    .filter((check) => !check.ok && !WARNING_ONLY_CHECK_NAMES.has(check.name) && !HOOK_TRUST_WARNING_ONLY_NAMES.has(check.name))
    .map((check) => check.name);
  const hooksUntrusted = checks.some((check) => !check.ok && HOOK_TRUST_CHECK_NAMES.has(check.name));
  const wired = surface === "hermes"
    ? contractInstalled === true
    : missing.length === 0;
  const hermesOperatorAction = surface === "hermes" && hermesHostCapabilities?.remediation
    ? `Cannot auto-clear Hermes host state ${hermesHostCapabilities.state}; operator action: ${hermesHostCapabilities.remediation.operatorAction}`
    : undefined;
  const fix = wired
    ? undefined
    : hermesOperatorAction
      ? hermesOperatorAction
      : surface === "hermes" && contractInstalled
        ? "hub doctor --probe --surfaces hermes"
        : structuralMissing.includes("project-binding") || structuralMissing.includes("agent-token-present")
          ? `hub connect --surfaces ${surface}`
          : harnessUpdateCommand(surface);
  const restartRequired = surface === "hermes" ? contractInstalled !== true : !wired;
  return {
    surface,
    wired,
    ...(surface === "codex"
      ? {
          shellSurfaceDeclared:
            tomlValue(
              parseMinimalToml(readTextIfExists(join(homeDir, ".codex", "config.toml")) ?? "").tables.get("shell_environment_policy.set"),
              "SERAI_INVOKING_SURFACE"
            ) === "codex"
        }
      : {}),
    ...(surface === "hermes"
      ? {
          contractInstalled: contractInstalled === true,
          runtimeObserved: runtimeObserved === true,
          ...(hermesHostCapabilities ? { hostCapabilities: hermesHostCapabilities } : {}),
          ...(runtimeReceipt ? { runtimeReceiptId: runtimeReceipt.id } : {})
        }
      : {}),
    checks,
    missing,
    ...(hooksUntrusted ? { hooksUntrusted } : {}),
    restartRequired,
    fix,
    restartHint: restartRequired ? restartHint(surface) : undefined
  };
}

/**
 * Read-only inspection of how completely each surface is wired into Serai. This
 * is the brain behind `hub doctor` and the self-wiring decision in the bootstrap
 * skill: if a surface is not wired, the agent runs the `fix` command and then
 * asks the user to perform `restartHint`.
 */
export function inspectWiring(homeDir: string, surfaces: OnboardSurface[], options: InspectWiringOptions = {}): WiringReport {
  const surfaceReports = surfaces.map((surface) => inspectSurfaceWiring(homeDir, surface, options));
  return {
    homeDir,
    surfaces: surfaceReports,
    allWired: surfaceReports.every((report) => report.wired),
    restartRequired: surfaceReports.some((report) => report.restartRequired)
  };
}

/**
 * Refresh only the receipt-backed Hermes runtime facet after doctor hydrates its store.
 * This seam keeps filesystem inspection synchronous while preventing callers from
 * treating the pre-hydration `runtimeObserved:false` placeholder as final truth.
 */
export function applyHermesRuntimeObservation(
  report: WiringReport,
  receipts: readonly ToolCallReceipt[],
  options: Pick<InspectWiringOptions, "workspaceId" | "projectId" | "actorId" | "nowMs" | "runtimeObservationWindowMs" | "hermesHome"> = {}
): WiringReport {
  const runtimeReceipt = findRecentHermesHookReceipt(receipts, {
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    attestationKey: readHermesRuntimeAttestationKey(report.homeDir, options),
    nowMs: options.nowMs,
    windowMs: options.runtimeObservationWindowMs
  });
  const runtimeObserved = Boolean(runtimeReceipt);
  const surfaces = report.surfaces.map((surface) => {
    if (surface.surface !== "hermes") return surface;
    const checks = surface.checks.map((check) => check.name === "runtime-observed"
      ? {
          ...check,
          ok: runtimeObserved,
          detail: runtimeReceipt
            ? `recent native serai-hermes SessionStart receipt ${runtimeReceipt.id} carried a valid adapter HMAC attestation`
            : `no recent serai-hermes SessionStart receipt with a valid adapter HMAC attestation in the last ${options.runtimeObservationWindowMs ?? HERMES_RUNTIME_OBSERVATION_WINDOW_MS}ms; caller-provided labels never satisfy this check`
        }
      : check);
    // runtime-observed stays out of missing/wired: it is the separate honesty facet.
    const otherMissing = surface.missing.filter((name) => name !== "runtime-observed");
    const missing = otherMissing;
    const wired = surface.contractInstalled === true && otherMissing.length === 0;
    return {
      ...surface,
      wired,
      runtimeObserved,
      ...(runtimeReceipt ? { runtimeReceiptId: runtimeReceipt.id } : { runtimeReceiptId: undefined }),
      checks,
      missing,
      restartRequired: otherMissing.length > 0 ? surface.restartRequired : false,
      fix: wired
        ? undefined
        : otherMissing.length === 0
          ? "hub doctor --probe --surfaces hermes"
          : surface.fix,
      restartHint: otherMissing.length > 0 ? surface.restartHint : undefined
    } satisfies SurfaceWiring;
  });
  return {
    ...report,
    surfaces,
    allWired: surfaces.every((surface) => surface.wired),
    restartRequired: surfaces.some((surface) => surface.restartRequired)
  };
}
